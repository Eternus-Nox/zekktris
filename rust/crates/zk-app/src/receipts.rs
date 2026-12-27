//! Who has read what in a DM, and who gets to know it
//! (apps/api/src/services/dms.ts).

use crate::app::App;
use crate::lists::grouped;
use serde::Serialize;
use std::sync::Arc;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    /// How far someone has read a channel.
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ReadState { pub channel_id: Id, last_message_id: Option<Id>, mention_count: i32 }
}

impl ReadState {
    /// To all of their devices.
    pub fn tell(&self, app: &App, me: Id) {
        app.publish("CHANNEL_ACK", &Audience::User { user_id: me }, self);
    }
}

const BEHIND: Query = Query {
    name: "mark behind a notice",
    sql: "
SELECT $2::bigint AS channel_id, mark.last_message_id, coalesce(mark.mention_count, 0) AS mention_count
FROM (SELECT 1) one LEFT JOIN read_states mark ON mark.user_id = $1 AND mark.channel_id = $2
WHERE EXISTS (
  SELECT 1 FROM messages
  WHERE channel_id = $2 AND id < $3 AND id > coalesce(mark.last_message_id, 0) AND deleted_at IS NULL AND type <> 'system_pet'
    AND author_id IS DISTINCT FROM $1
)",
};

/// An app takes whatever its user writes for a sign that they have read all
/// before it. But a notice is in the name of someone who may not have: if
/// something waits for them, their apps are told where they really are.
pub async fn still_behind(app: &App, db: &Connection, dm: Id, notice: Id, author: Id) -> Result<(), Failed> {
    let mark: Option<ReadState> = db.one(&BEHIND, [(&author, Type::INT8), (&dm, Type::INT8), (&notice, Type::INT8)]).await?;
    if let Some(mark) = mark {
        mark.tell(app, author);
    }
    Ok(())
}

const MARK: Query = Query {
    name: "my read mark",
    sql: "
SELECT $2::bigint AS channel_id, mark.last_message_id, coalesce(mark.mention_count, 0) AS mention_count
FROM (SELECT 1) one LEFT JOIN read_states mark ON mark.user_id = $1 AND mark.channel_id = $2",
};

/// The mark is looked up before: with it in a sub-select, or a LIMIT, Postgres
/// may go through the messages of every channel.
const WAITS: Query = Query {
    name: "a timer waits",
    sql: "
SELECT count(*) AS waiting FROM messages
WHERE channel_id = $1 AND id > $2 AND id < $3 AND expire_after_seconds IS NOT NULL AND expires_at IS NULL AND deleted_at IS NULL
  AND author_id IS DISTINCT FROM $4
HAVING count(*) > 0",
};

/// How far somebody has read a DM, if one is waiting for them there, before
/// `message`, that is to disappear after a time. That begins when it is read.
pub async fn waits(db: &Connection, dm: Id, message: Id, me: Id) -> Result<Option<ReadState>, Failed> {
    let mark: Option<ReadState> = db.one(&MARK, [(&me, Type::INT8), (&dm, Type::INT8)]).await?;
    let read = mark.as_ref().and_then(|mark| mark.last_message_id).unwrap_or(Id(0));
    let is_waiting = db.any(&WAITS, [(&dm, Type::INT8), (&read, Type::INT8), (&message, Type::INT8), (&me, Type::INT8)]).await?;
    Ok(mark.filter(|_| is_waiting))
}

/// The same as [`still_behind`], but only if one of those is to disappear: an
/// app that takes it for read never says so.
pub async fn still_waits(app: &App, db: &Connection, dm: Id, notice: Id, author: Id) -> Result<(), Failed> {
    if let Some(mark) = waits(db, dm, notice, author).await? {
        mark.tell(app, author);
    }
    Ok(())
}

row! {
    struct Viewed { author_id: Id, message_ids: Vec<Id> }
}

/// By author, if the reader lets them know.
macro_rules! mark_viewed {
    ($which:literal) => {
        concat!(
            "
WITH viewed AS (
  UPDATE messages SET viewed_at = $4
  WHERE channel_id = $1 AND ",
            $which,
            " AND viewed_at IS NULL AND author_id IS DISTINCT FROM $3
  RETURNING id, author_id
)
SELECT author_id, array_agg(id ORDER BY id) AS message_ids FROM viewed
WHERE author_id IS NOT NULL AND coalesce((SELECT dm_read_receipts_enabled FROM users WHERE id = $3), true)
GROUP BY author_id ORDER BY min(id)"
        )
    };
}
const THESE: Query = Query { name: "mark as viewed", sql: mark_viewed!("id = ANY($2)") };
const UP_TO: Query = Query { name: "mark as viewed up to one", sql: mark_viewed!("id <= $2") };

/// What of a DM was just loaded has been seen: that is noted, and those who
/// wrote it are told. The next page tries again what fails. The timers of
/// disappearing messages don't start here: a page is also loaded to sync or
/// to scroll back.
pub async fn viewed(app: Arc<App>, channel: Id, between_two: bool, unseen: Vec<Id>, me: Id) {
    let at = Millis::now();
    let viewed = app.db.all(&THESE, [(&channel, Type::INT8), (&unseen, Type::INT8_ARRAY), (&me, Type::INT8), (&at, Type::TIMESTAMPTZ)]).await;
    tell(&app, channel, viewed, at, between_two);
}

/// The same for all there is up to one message, in a DM of two.
pub async fn viewed_up_to(app: Arc<App>, channel: Id, message: Id, me: Id) {
    let at = Millis::now();
    let viewed = app.db.all(&UP_TO, [(&channel, Type::INT8), (&message, Type::INT8), (&me, Type::INT8), (&at, Type::TIMESTAMPTZ)]).await;
    tell(&app, channel, viewed, at, true);
}

fn tell(app: &App, channel: Id, viewed: Result<Vec<Viewed>, Failed>, at: Millis, between_two: bool) {
    #[derive(Serialize)]
    struct MessageViewed {
        channel_id: Id,
        message_ids: Vec<Id>,
        viewed_at: Millis,
    }
    match viewed {
        // Who has read it is clear only between two.
        Ok(viewed) if between_two => {
            for v in viewed {
                let event = MessageViewed { channel_id: channel, message_ids: v.message_ids, viewed_at: at };
                app.publish("MESSAGE_VIEWED", &Audience::User { user_id: v.author_id }, &event);
            }
        }
        Ok(_) => {}
        Err(why) => log!(Warn, "messages: marking as viewed failed", channelId = channel, err = why.to_string()),
    }
}

row! {
    #[derive(Serialize)]
    struct Started {
        id: Id,
        expires_at: Millis,
        #[serde(skip)]
        author_id: Option<Id>,
        #[serde(skip)]
        now: Millis,
        #[serde(skip)]
        tells: bool,
    }
}

/// A DM that never had a timer costs no look at its messages.
const START_TIMERS: Query = Query {
    name: "start the timers",
    sql: "
WITH started AS (
  UPDATE messages SET expires_at = now() + make_interval(secs => expire_after_seconds)
  WHERE channel_id = $1 AND id <= $2 AND expire_after_seconds IS NOT NULL AND expires_at IS NULL AND deleted_at IS NULL
    AND author_id IS DISTINCT FROM $3 AND EXISTS (SELECT 1 FROM dm_settings WHERE channel_id = $1)
  RETURNING id, expires_at, author_id
)
SELECT id, expires_at, author_id, now() AS now, coalesce((SELECT dm_read_receipts_enabled FROM users WHERE id = $3), true) AS tells
FROM started ORDER BY id",
};

/// Someone has read a DM up to a message, by whatever they did that says so:
/// the messages before it that disappear after a time begin to count down.
/// Their own devices are told. The author, too, if the reader lets them know:
/// from when it disappears follows when it was read. In a group nobody else is.
///
/// What fails is logged, and doesn't stop what it belongs to.
pub async fn start_timers(app: &App, db: &Connection, dm: Id, between_two: bool, up_to: Id, me: Id) {
    #[derive(Serialize)]
    struct MessageExpiry<'a> {
        channel_id: Id,
        expiries: &'a [Started],
        server_now: Millis,
    }
    let started: Vec<Started> = match db.all(&START_TIMERS, [(&dm, Type::INT8), (&up_to, Type::INT8), (&me, Type::INT8)]).await {
        Ok(started) => started,
        Err(why) => return log!(Warn, "disappearing timer start failed", channelId = dm, err = why.to_string()),
    };
    let Some(&Started { now, tells, .. }) = started.first() else { return };
    let tell = |whom: Id, expiries: &[Started]| {
        app.publish("MESSAGE_EXPIRY", &Audience::User { user_id: whom }, &MessageExpiry { channel_id: dm, expiries, server_now: now });
    };
    tell(me, &started);
    if between_two && tells {
        for (author, theirs) in grouped(started, |s| s.author_id) {
            if let Some(author) = author {
                tell(author, &theirs);
            }
        }
    }
}
