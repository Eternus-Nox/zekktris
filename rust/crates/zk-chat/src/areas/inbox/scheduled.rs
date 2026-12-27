//! Messages that someone has written, to be sent later.

use crate::dms::{is_encrypted, mine};
use crate::locks::lock;
use crate::mutes::must_not_be_muted;
use crate::refusal::bad_request;
use crate::request::{Answer, Cx, just_ok, ok_with};
use crate::rights::{SEND_MESSAGES, must_hold_messages, seen};
use crate::rules::{date, id};
use serde::Serialize;
use zk_core::db::{Json, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Scheduled {
        id: Id,
        channel_id: Id,
        content: String,
        reply_to_message_id: Option<Id>,
        scheduled_for: Millis,
        attempts: i32,
        last_error: Option<String>,
        created_at: Millis,
    }
}

row! {
    #[derive(Serialize)]
    struct Files { attachments: Json }
}

/// Those that failed, too.
const SCHEDULED: Query = Query {
    name: "scheduled messages",
    sql: "
SELECT id, channel_id, content, reply_to_message_id, scheduled_for, attempts, last_error, created_at, attachments_json AS attachments
FROM scheduled_messages WHERE author_id = $1 ORDER BY scheduled_for, id LIMIT 50",
};

pub async fn scheduled(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    struct Item {
        #[serde(flatten)]
        scheduled: Scheduled,
        #[serde(flatten)]
        files: Files,
    }
    let scheduled: Vec<(Scheduled, Files)> = cx.db.all(&SCHEDULED, [(&me, Type::INT8)]).await?;
    ok_with("items", &scheduled.into_iter().map(|(scheduled, files)| Item { scheduled, files }).collect::<Vec<_>>())
}

/// In ms.
const SOONEST: i64 = 60_000;
const LATEST: i64 = 365 * 24 * 3_600_000;
/// So many can wait for one person.
const MOST: i32 = 100;

/// After three tries nobody tries again.
const SCHEDULE: Query = Query {
    name: "schedule a message",
    sql: "
INSERT INTO scheduled_messages (id, author_id, channel_id, content, attachments_json, reply_to_message_id, scheduled_for)
SELECT $1, $2, $3, $4, '[]', $5, $6 WHERE (SELECT count(*) FROM scheduled_messages WHERE author_id = $2 AND attempts < 3) < $7
RETURNING id, channel_id, content, reply_to_message_id, scheduled_for, attempts, last_error, created_at",
};

/// Whether they may send it is looked at again when its time has come.
pub async fn schedule(cx: &Cx, me: Id) -> Answer {
    let channel = cx.path_id("channelId")?;
    let mut body = cx.body().await?;
    let content = body.text("content", 1..=4000);
    let at = body.must("scheduledFor", date);
    let reply_to = body.unless_null("replyToMessageId", id);
    body.done()?;

    let db = cx.db.connection().await?;
    must_not_be_muted(&db, me).await?;
    let place = seen(&db, channel, me).await?;
    if place.guild_id.is_some() {
        must_hold_messages(&place)?;
        place.rights.must(SEND_MESSAGES)?;
    } else {
        let mine = mine(&db, channel, me).await?;
        if !is_encrypted(&content) {
            mine.must_take_readable(&db, me).await?;
        }
    }
    let wait = at.0 - Millis::now().0;
    if wait < SOONEST {
        return Err(bad_request("Scheduled time must be at least 60 seconds in the future"));
    }
    if wait > LATEST {
        return Err(bad_request("Scheduled time must be within one year"));
    }
    let tx = cx.db.begin().await?;
    // One at a time: two at once would both count 99.
    lock(&tx, "scheduled-messages", me).await?;
    let asked = [
        (&cx.ids.next() as _, Type::INT8),
        (&me as _, Type::INT8),
        (&channel as _, Type::INT8),
        (&content as _, Type::TEXT),
        (&reply_to as _, Type::INT8),
        (&at as _, Type::TIMESTAMPTZ),
        (&MOST as _, Type::INT4),
    ];
    let scheduled: Option<Scheduled> = tx.one(&SCHEDULE, asked).await?;
    let scheduled = scheduled.ok_or_else(|| bad_request("You can have up to 100 scheduled messages waiting. Cancel one to add another."))?;
    tx.commit().await?;
    ok_with("scheduled", &scheduled)
}

const CANCEL: Query = Query { name: "cancel a scheduled message", sql: "DELETE FROM scheduled_messages WHERE id = $1 AND author_id = $2" };

/// It may have been sent, or cancelled, a moment ago.
pub async fn cancel(cx: &Cx, me: Id) -> Answer {
    let id = cx.path_id("id")?;
    cx.db.run(&CANCEL, [(&id, Type::INT8), (&me, Type::INT8)]).await?;
    just_ok()
}
