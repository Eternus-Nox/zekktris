//! Reading a channel (apps/api/src/routes/messages.ts).

use crate::app::App;
use crate::messages::{Attachment, Stored, messages};
use crate::people::people;
use crate::refusal::{bad_request, not_found};
use crate::request::{Answer, Cx, ok_with};
use crate::rights::{READ_MESSAGE_HISTORY, readable, seen};
use crate::routes::{Route, routes};
use crate::signin::person;
use crate::{attachments, stored_messages, there};
use serde::Serialize;
use std::sync::Arc;
use tokio::try_join;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::{js, row};

pub const ROUTES: &[Route] = routes![
    GET "/api/v1/channels/:channelId/messages" => person(list),
    GET "/api/v1/channels/:channelId/messages/:messageId" => person(show),
    GET "/api/v1/channels/:channelId/messages/:messageId/reactions/*emoji" => person(who_reacted),
    GET "/api/v1/channels/:channelId/pins" => person(pins),
    GET "/api/v1/channels/:channelId/attachments" => person(gallery),
];

async fn list(cx: &Cx, me: Id) -> Answer {
    let channel = cx.path_id("channelId")?;
    let mut query = cx.query();
    let [before, after, around] = ["before", "after", "around"].map(|name| query.maybe_id(name));
    let limit = query.maybe_number("limit", 1..=100).unwrap_or(50);
    if around.is_some() && (before.is_some() || after.is_some()) {
        query.refuse("around is mutually exclusive with before/after");
    }
    query.done()?;

    let db = cx.db.connection().await?;
    let place = readable(&db, channel, me).await?;
    let rows = match (around, after, before) {
        (Some(around), ..) => page_around(&db, channel, around, limit).await?,
        (None, Some(after), None) => page(&db, &OLDEST, channel, after.0, i64::MAX, limit).await?,
        _ => page(&db, &NEWEST, channel, after.map_or(-1, |id| id.0), before.map_or(i64::MAX, |id| id.0), limit).await?,
    };
    if place.is_dm() {
        let unseen: Vec<Id> = rows.iter().filter(|m| m.unseen && m.author_id != Some(me)).map(|m| m.id).collect();
        if !unseen.is_empty() {
            cx.tasks.run(mark_viewed(cx.app(), channel, place.kind == "dm", unseen, me));
        }
    }
    let messages: Vec<_> = messages(cx, &db, rows, me).await?.into_iter().map(|m| m.with_expiry(me)).collect();
    ok_with("messages", &messages)
}

/// Between two ids, the newest first.
const NEWEST: Query = Query {
    name: "newest messages",
    sql: stored_messages!(
        concat!("SELECT * FROM messages WHERE channel_id = $1 AND id > $2 AND id < $3 AND ", there!("messages"), " ORDER BY id DESC LIMIT $4"),
        "m.id DESC"
    ),
};
const OLDEST: Query = Query {
    name: "oldest messages",
    sql: stored_messages!(
        concat!("SELECT * FROM messages WHERE channel_id = $1 AND id > $2 AND id < $3 AND ", there!("messages"), " ORDER BY id LIMIT $4"),
        "m.id"
    ),
};

async fn page(db: &Connection, query: &Query, channel: Id, after: i64, before: i64, limit: i64) -> Result<Vec<Stored>, Failed> {
    db.all(query, [(&channel, Type::INT8), (&after, Type::INT8), (&before, Type::INT8), (&limit, Type::INT8)]).await
}

/// Half of them older, then the message itself if it is still there, then
/// newer ones. Of both kinds at least one.
async fn page_around(db: &Connection, channel: Id, around: Id, limit: i64) -> Result<Vec<Stored>, Failed> {
    let half = (limit / 2).max(1);
    let (mut rows, mut from_there) = try_join!(
        page(db, &NEWEST, channel, -1, around.0, half),
        page(db, &OLDEST, channel, around.0 - 1, i64::MAX, (limit - half).max(2)),
    )?;
    if from_there.first().is_some_and(|m| m.id != around) {
        from_there.truncate((limit - half).max(1) as usize);
    }
    rows.reverse();
    rows.append(&mut from_there);
    Ok(rows)
}

row! {
    struct Viewed { author_id: Id, message_ids: Vec<Id> }
}

/// By author, if the reader lets them know.
const MARK_VIEWED: Query = Query {
    name: "mark as viewed",
    sql: "
WITH viewed AS (
  UPDATE messages SET viewed_at = $4
  WHERE channel_id = $1 AND id = ANY($2) AND viewed_at IS NULL AND author_id IS DISTINCT FROM $3
  RETURNING id, author_id
)
SELECT author_id, array_agg(id ORDER BY id) AS message_ids FROM viewed
WHERE author_id IS NOT NULL AND coalesce((SELECT dm_read_receipts_enabled FROM users WHERE id = $3), true)
GROUP BY author_id ORDER BY min(id)",
};

#[derive(Serialize)]
struct MessageViewed {
    channel_id: Id,
    message_ids: Vec<Id>,
    viewed_at: Millis,
}

/// What of a DM was just loaded has been seen: that is noted, and those who
/// wrote it are told. The next page tries again what fails. The timers of
/// disappearing messages don't start here: a page is also loaded to sync or
/// to scroll back.
async fn mark_viewed(app: Arc<App>, channel: Id, between_two: bool, unseen: Vec<Id>, me: Id) {
    let viewed_at = Millis::now();
    let viewed = app.db.all(&MARK_VIEWED, [(&channel, Type::INT8), (&unseen, Type::INT8_ARRAY), (&me, Type::INT8), (&viewed_at, Type::TIMESTAMPTZ)]).await;
    match viewed {
        // Who has read it is clear only between two.
        Ok(viewed) if between_two => {
            for v in viewed {
                let v: Viewed = v;
                let event = MessageViewed { channel_id: channel, message_ids: v.message_ids, viewed_at };
                app.publish("MESSAGE_VIEWED", &Audience::User { user_id: v.author_id }, &event);
            }
        }
        Ok(_) => {}
        Err(why) => log!(Warn, "messages: marking as viewed failed", channelId = channel, err = why.to_string()),
    }
}

const ONE: Query = Query {
    name: "one message",
    sql: stored_messages!(concat!("SELECT * FROM messages WHERE channel_id = $1 AND id = $2 AND ", there!("messages")), "m.id"),
};

async fn show(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (channel, message) = (path.id("channelId"), path.id("messageId"));
    path.done()?;

    let db = cx.db.connection().await?;
    readable(&db, channel, me).await?;
    let rows = db.all(&ONE, [(&channel, Type::INT8), (&message, Type::INT8)]).await?;
    let message = messages(cx, &db, rows, me).await?.pop().ok_or_else(|| not_found("Message"))?;
    ok_with("message", &message.with_expiry(me))
}

row! {
    struct Reacted { by: Option<Id> }
}

/// No rows if the message isn't there, and one without a person if nobody has.
const REACTED: Query = Query {
    name: "who reacted",
    sql: concat!(
        "
SELECT r.user_id AS by FROM messages LEFT JOIN reactions r ON r.message_id = messages.id AND r.emoji = $3 AND r.user_id > $4
WHERE messages.channel_id = $1 AND messages.id = $2 AND ",
        there!("messages"),
        " ORDER BY r.user_id LIMIT $5"
    ),
};

async fn who_reacted(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (channel, message, emoji) = (path.id("channelId"), path.id("messageId"), path.text("emoji", 1..=64));
    path.done()?;
    // An app may have encoded it twice.
    let emoji = js::decode_component(&emoji).unwrap_or(emoji);
    let mut query = cx.query();
    let limit = query.maybe_number("limit", 1..=100).unwrap_or(25);
    let after = query.maybe_id("after").unwrap_or(Id(0));
    query.done()?;

    let db = cx.db.connection().await?;
    readable(&db, channel, me).await?;
    let asked = [(&channel as _, Type::INT8), (&message as _, Type::INT8), (&emoji as _, Type::TEXT), (&after as _, Type::INT8), (&limit as _, Type::INT8)];
    let reacted: Vec<Reacted> = db.all(&REACTED, asked).await?;
    if reacted.is_empty() {
        return Err(not_found("Message"));
    }
    if emoji.len() > 64 {
        return Err(bad_request("emoji must be 1..64 bytes"));
    }
    let ids: Vec<Id> = reacted.iter().filter_map(|r| r.by).collect();
    let people = people(&db, &ids).await?;
    ok_with("users", &ids.iter().filter_map(|id| people.get(id)).collect::<Vec<_>>())
}

const PINNED: Query = Query {
    name: "pinned messages",
    sql: stored_messages!(
        concat!("SELECT * FROM messages WHERE channel_id = $1 AND pinned AND ", there!("messages"), " ORDER BY id DESC LIMIT 50"),
        "m.id DESC"
    ),
};

async fn pins(cx: &Cx, me: Id) -> Answer {
    let channel = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    let may_read = seen(&db, channel, me).await?.rights.may(READ_MESSAGE_HISTORY);
    let rows = if may_read { db.all(&PINNED, [(&channel, Type::INT8)]).await? } else { Vec::new() };
    ok_with("messages", &messages(cx, &db, rows, me).await?)
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Sent { message_id: Id, author_id: Option<Id>, created_at: Millis }
}

const GALLERY: Query = Query {
    name: "gallery",
    sql: attachments!(
        concat!(
            "JOIN messages m ON m.id = f.message_id WHERE m.channel_id = $1 AND f.id < $2 AND NOT f.is_thumbnail AND NOT f.is_voice_message AND ",
            there!("m"),
            " AND ($3::text IS NULL OR ($3 = 'media') = (f.content_type LIKE 'image/%' OR f.content_type LIKE 'video/%'))
ORDER BY f.id DESC LIMIT $4"
        ),
        ", m.id AS message_id, m.author_id, m.created_at"
    ),
};

/// All files of a channel, the newest first. Of an encrypted one the app sorts
/// them itself: what they are can't be seen here.
async fn gallery(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    struct Shown {
        #[serde(flatten)]
        file: Attachment,
        #[serde(flatten)]
        sent: Sent,
    }
    let channel = cx.path_id("channelId")?;
    let mut query = cx.query();
    let before = query.maybe_id("before").unwrap_or(Id(i64::MAX));
    let limit = query.maybe_number("limit", 1..=100).unwrap_or(50);
    let kind = query.maybe_one_of("kind", &["media", "files"]);
    query.done()?;

    // Where there are few files it looks through those of all channels.
    let db = cx.searches.connection().await?;
    readable(&db, channel, me).await?;
    let files: Vec<(Attachment, Sent)> =
        db.all_anew(&GALLERY, [(&channel, Type::INT8), (&before, Type::INT8), (&kind, Type::TEXT), (&limit, Type::INT8)]).await?;
    ok_with("attachments", &files.into_iter().map(|(file, sent)| Shown { file, sent }).collect::<Vec<_>>())
}
