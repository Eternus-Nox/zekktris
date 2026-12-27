//! Pokes: a nudge for the other one of two. It is no message, and doesn't make
//! the DM unread.

use crate::app::App;
use crate::dms::{audience, mine, must_be_let_write};
use crate::locks::lock;
use crate::mutes::must_not_be_muted;
use crate::people::name_of;
use crate::pets::{self, Care};
use crate::pokes::{KINDS, Kind, answer, tell};
use crate::push::{Notification, notify};
use crate::refusal::{Refusal, bad_request, too_often};
use crate::request::{Answer, Cx, just_ok, ok};
use crate::rights::seen;
use crate::rules::one_of;
use serde::Serialize;
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::row;

async fn must_be_between_two(db: &Connection, channel: Id, me: Id) -> Result<(), Refusal> {
    let place = seen(db, channel, me).await?;
    if place.kind == "dm" { Ok(()) } else { Err(bad_request("Pokes are only available in direct messages")) }
}

const OF_ONE: Limit = Limit { name: "poke-user", most: 10, within: Duration::from_secs(60) };
const TO_ANOTHER: Limit = Limit { name: "poke-target", most: 1, within: Duration::from_secs(10) };

/// They want to hear nothing from there.
const IS_SILENT: Query = Query {
    name: "is a channel silent for them",
    sql: "SELECT 1 FROM notification_overrides WHERE user_id = $1 AND target_type = 'channel' AND target_id = $2 AND level = 'nothing'",
};

/// One that was sent just now.
struct Sent {
    id: Id,
    dm: Id,
    from: Id,
    to: Id,
    kind: &'static Kind,
    at: Millis,
}

pub async fn poke(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    struct Event<'a> {
        channel_id: Id,
        poke_type: &'a str,
        emoji: &'a str,
        initiator_id: Id,
        initiator_name: &'a str,
        id: Id,
        created_at: Millis,
    }
    let dm = cx.path_id("channelId")?;
    let mut body = cx.body().await?;
    let kind = Kind::of(body.must("pokeType", one_of(&KINDS.each_ref().map(|k| k.name))));
    body.done()?;
    let db = cx.db.connection().await?;
    must_not_be_muted(&db, me).await?;
    must_be_between_two(&db, dm, me).await?;
    let other = mine(&db, dm, me).await?.other;
    if let Some(other) = other {
        must_be_let_write(&db, me, other).await?;
    }
    OF_ONE.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    let other = other.ok_or_else(|| bad_request("You can't poke yourself"))?;
    TO_ANOTHER.count(&cx.redis, &format!("{me}:{other}")).await.map_err(too_often)?;

    let name = name_of(&db, me).await?;
    let sent = Sent { id: cx.ids.next(), dm, from: me, to: other, kind, at: Millis::now() };
    let event = Event {
        channel_id: dm,
        poke_type: kind.name,
        emoji: kind.emoji,
        initiator_id: me,
        initiator_name: &name,
        id: sent.id,
        created_at: sent.at,
    };
    cx.publish("POKE", &audience(dm), &event);
    // It has arrived. If it can't be kept, it is only missing from the list.
    let has_answered = keep(cx, &sent).await.unwrap_or_else(|why| {
        log!(Warn, "poke history failed", channelId = dm, err = why.to_string());
        false
    });
    if !db.any(&IS_SILENT, [(&other, Type::INT8), (&dm, Type::INT8)]).await? {
        cx.tasks.run(notify(cx.app(), other, notification(&sent, name)));
    }
    cx.tasks.run(afterwards(cx.app(), sent, has_answered));
    just_ok()
}

/// Several can share a place in the line of notifications: a new one from the
/// same DM takes the place of the last one.
fn notification(sent: &Sent, name: String) -> Notification {
    let Sent { dm, kind, .. } = sent;
    let data = json!({ "pokeEmoji": kind.emoji, "pokeType": kind.name, "channelId": dm });
    Notification {
        title: name,
        body: format!("{} {}", kind.emoji, kind.done),
        url: format!("/channels/@me/{dm}"),
        tag: format!("poke-{dm}"),
        collapse_id: Some(format!("poke-{dm}")),
        // The app shows the emoji as a picture.
        mutable_content: true,
        // With a button to poke back.
        category: Some("poke"),
        data: data.as_object().cloned().unwrap_or_default(),
        ..Notification::default()
    }
}

const KEEP: Query = Query {
    name: "keep a poke",
    sql: "INSERT INTO pokes (id, channel_id, initiator_id, recipient_id, poke_type, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
};

const FORGET: Query = Query {
    name: "forget older pokes",
    sql: "
DELETE FROM pokes WHERE channel_id = $1 AND recipient_id = $2
  AND id NOT IN (SELECT id FROM pokes WHERE channel_id = $1 AND recipient_id = $2 ORDER BY id DESC LIMIT 6)",
};

/// For the badges, for which it matters how many people it were.
const COUNT: Query = Query {
    name: "count a poke",
    sql: "
INSERT INTO poke_tallies AS so_far (initiator_id, recipient_id, poke_count) VALUES ($1, $2, 1)
ON CONFLICT (initiator_id, recipient_id) DO UPDATE SET poke_count = so_far.poke_count + 1, last_at = $3",
};

/// To poke back is an answer to those that waited for one. Whether any did.
async fn keep(cx: &Cx, sent: &Sent) -> Result<bool, Failed> {
    let Sent { id, dm, from, to, kind, at } = sent;
    let tx = cx.db.begin().await?;
    // Two who poke each other at once would each wait for the other.
    lock(&tx, "pokes", *dm).await?;
    let has_answered = answer(&tx, *dm, *from).await?;
    let new = [
        (id as _, Type::INT8),
        (dm as _, Type::INT8),
        (from as _, Type::INT8),
        (to as _, Type::INT8),
        (&kind.name as _, Type::TEXT),
        (at as _, Type::TIMESTAMPTZ),
    ];
    tx.run(&KEEP, new).await?;
    tx.run(&FORGET, [(dm, Type::INT8), (to, Type::INT8)]).await?;
    tx.run(&COUNT, [(from as _, Type::INT8), (to as _, Type::INT8), (at as _, Type::TIMESTAMPTZ)]).await?;
    tx.commit().await?;
    Ok(has_answered)
}

/// Nobody waits for this.
async fn afterwards(app: Arc<App>, sent: Sent, has_answered: bool) {
    let Sent { dm, from, at, .. } = sent;
    if has_answered {
        tell_of(&app, from, dm).await;
    }
    if let Err(why) = pets::care(&app, dm, from, Care::Poked, at).await {
        log!(Warn, "pet activity failed", channelId = dm, err = why.to_string());
    }
}

/// On all of their devices.
async fn tell_of(app: &App, me: Id, dm: Id) {
    let told = async { tell(app, &app.db.connection().await?, me, dm).await };
    if let Err(why) = told.await {
        log!(Warn, "cannot tell of a poke", channelId = dm, err = why.to_string());
    }
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Received {
        id: Id,
        poke_type: String,
        initiator_id: Id,
        recipient_id: Id,
        created_at: Millis,
        seen: bool,
        initiator_name: String,
    }
}

const RECEIVED: Query = Query {
    name: "pokes received",
    sql: "
SELECT p.id, p.poke_type, p.initiator_id, p.recipient_id, p.created_at, p.seen, u.display_name AS initiator_name
FROM pokes p JOIN users u ON u.id = p.initiator_id WHERE p.channel_id = $1 AND p.recipient_id = $2 ORDER BY p.id DESC LIMIT 6",
};

const SEE: Query =
    Query { name: "see pokes", sql: "UPDATE pokes SET seen = true WHERE channel_id = $1 AND recipient_id = $2 AND NOT seen RETURNING 1" };

/// Whoever looks at them has seen them. They still wait for an answer.
pub async fn received(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    struct List {
        /// Before.
        unread: usize,
        pokes: Vec<Received>,
    }
    let dm = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    must_be_between_two(&db, dm, me).await?;
    let pokes: Vec<Received> = db.all(&RECEIVED, [(&dm, Type::INT8), (&me, Type::INT8)]).await?;
    let unread = pokes.iter().filter(|p| !p.seen).count();
    if unread > 0 && db.any(&SEE, [(&dm, Type::INT8), (&me, Type::INT8)]).await? {
        tell_of(cx, me, dm).await;
    }
    ok(&List { unread, pokes })
}

/// They have seen it, and won't poke back.
pub async fn dismiss(cx: &Cx, me: Id) -> Answer {
    let dm = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    must_be_between_two(&db, dm, me).await?;
    if answer(&db, dm, me).await? {
        tell_of(cx, me, dm).await;
    }
    just_ok()
}
