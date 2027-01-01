//! Leaving a call, and what a DM says about one that is over
//! (apps/api/src/services/voice.ts).

use crate::app::App;
use crate::badges::look_over_once_a_minute;
use crate::calls::{Seat, has_left};
use crate::dms::audience;
use crate::messages::{Notice, Stored, posted, write};
use crate::old_passes::look_after;
use crate::receipts::still_waits;
use serde_json::json;
use std::sync::Arc;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Json, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    /// When somebody came in.
    pub struct Since { pub joined_at: Millis }
}

/// Also by the name of the channel they were moved out of: an app that didn't
/// follow still means the call that they are in.
const LEAVE: Query = Query {
    name: "leave a call",
    sql: "
DELETE FROM voice_states WHERE user_id = $1 AND (channel_id = $2 OR $3 AND moved_from_channel_id = $2)
RETURNING user_id, channel_id, guild_id, joined_at",
};

/// Out of the call in this channel, if they are in it. Nobody knows yet.
pub async fn leave(app: &Arc<App>, db: &Connection, who: Id, channel: Id, or_moved: bool) -> Result<Option<Seat>, Failed> {
    let left = db.one(&LEAVE, [(&who as _, Type::INT8), (&channel as _, Type::INT8), (&or_moved as _, Type::BOOL)]).await?;
    Ok(left.map(|left| has_left_it(app, left)))
}

const LEAVE_ANY: Query =
    Query { name: "leave whichever call", sql: "DELETE FROM voice_states WHERE user_id = $1 RETURNING user_id, channel_id, guild_id, joined_at" };

/// The same, whichever call they are in.
pub async fn leave_any(app: &Arc<App>, db: &Connection, who: Id) -> Result<Option<Seat>, Failed> {
    let left = db.one(&LEAVE_ANY, [(&who, Type::INT8)]).await?;
    Ok(left.map(|left| has_left_it(app, left)))
}

fn has_left_it(app: &Arc<App>, (seat, Since { joined_at }): (Seat, Since)) -> Seat {
    count_time(app, seat.user_id, joined_at);
    look_after(app, &[seat]);
    seat
}

/// Tells everyone who sees the call, and `other` straight away: their phone may
/// still be ringing. In a DM it may be over with that.
pub async fn has_hung_up(app: &App, seat: Seat, other: Option<Id>) {
    let left = has_left(seat);
    let Seat { user_id: who, channel_id, guild_id } = seat;
    app.publish("VOICE_STATE_UPDATE", &Audience::Channel { channel_id, guild_id, but_not: None }, &left);
    if let Some(other) = other {
        app.publish("VOICE_STATE_UPDATE", &Audience::User { user_id: other }, &left);
    }
    // They have left all the same if that fails.
    if guild_id.is_none()
        && let Err(why) = write_down(app, channel_id, who).await
    {
        log!(Error, "voice leave: DM call-record bookkeeping failed; the leave still stands", userId = who, channelId = channel_id, err = why.to_string());
    }
}

// ── The record of a call ────────────────────────────────────────────────────

row! {
    struct Call { started_at: Option<Millis>, answered_at: Option<Millis>, initiator_id: Option<Id> }
}

/// Only a DM of two has one. Whoever leaves or comes in meanwhile waits, so it
/// ends once.
const CALL: Query = Query {
    name: "the call of a dm",
    sql: "
SELECT dm_active_call_started_at AS started_at, dm_active_call_answered_at AS answered_at, dm_active_call_initiator_id AS initiator_id
FROM channels WHERE id = $1 AND type = 'dm' FOR NO KEY UPDATE",
};
const IS_ANYBODY_IN: Query = Query { name: "is anybody in the call", sql: "SELECT 1 FROM voice_states WHERE channel_id = $1 LIMIT 1" };
const NO_CALL: Query = Query {
    name: "no call any more",
    sql: "
UPDATE channels SET dm_active_call_started_at = NULL, dm_active_call_answered_at = NULL, dm_active_call_initiator_id = NULL WHERE id = $1",
};

/// No call takes longer, whatever is left over in the database.
const LONGEST: i64 = 12 * 60 * 60 * 1000;

/// If they were the last one in the call of a DM.
async fn write_down(app: &App, dm: Id, who: Id) -> Result<(), Failed> {
    let Some((record, by)) = end(app, dm, who).await? else { return Ok(()) };
    let (db, id) = (app.db.connection().await?, record.id);
    posted(app, &db, &audience(dm), record).await?;
    still_waits(app, &db, dm, id, by).await
}

/// What there is to tell about it, and in whose name.
async fn end(app: &App, dm: Id, who: Id) -> Result<Option<(Stored, Id)>, Failed> {
    let tx = app.db.begin().await?;
    let Some(call): Option<Call> = tx.one(&CALL, [(&dm, Type::INT8)]).await? else { return Ok(None) };
    if call.started_at.is_some() && tx.any(&IS_ANYBODY_IN, [(&dm, Type::INT8)]).await? {
        return Ok(None);
    }
    tx.run(&NO_CALL, [(&dm, Type::INT8)]).await?;
    let now = Millis::now();
    // One that nobody has ended for a day is left over from a restart.
    let Some(started) = call.started_at.filter(|at| now.0 - at.0 <= 2 * LONGEST) else {
        tx.commit().await?;
        return Ok(None);
    };
    // An answer from before it began belongs to the call before.
    let talked = call.answered_at.map(|at| (now.0 - at.max(started).0).clamp(0, LONGEST));
    let by = call.initiator_id.unwrap_or(who);
    let about = json!({ "kind": "call", "missed": talked.is_none(), "durationMs": talked.unwrap_or(0), "initiatorId": by });
    let record = write(app, &tx, &Notice { channel: dm, author: by, kind: "system_call", text: "", about: Some(Json::of(&about)) }).await?;
    tx.commit().await?;
    Ok(Some((record, by)))
}

// ── Time in calls ───────────────────────────────────────────────────────────

const COUNT: Query = Query {
    name: "count calls and the time in them",
    sql: "
INSERT INTO user_voice_stats AS stats (user_id, joins, total_seconds) VALUES ($1, $2, $3)
ON CONFLICT (user_id) DO UPDATE SET
  joins = stats.joins + excluded.joins, total_seconds = stats.total_seconds + excluded.total_seconds, updated_at = $4",
};

/// How long they were in it. There are badges for that, and nobody waits for it.
pub fn count_time(app: &Arc<App>, who: Id, since: Millis) {
    let seconds = (Millis::now().0 - since.0).div_euclid(1000);
    // More than a day in one go is left over from a restart.
    let counts = (1..=24 * 60 * 60).contains(&seconds);
    count(app, who, 0, if counts { seconds } else { 0 });
}

pub fn count(app: &Arc<App>, who: Id, calls: i32, seconds: i64) {
    let app = app.clone();
    app.clone().tasks.run(async move {
        if calls > 0 || seconds > 0 {
            let counted = [(&who as _, Type::INT8), (&calls as _, Type::INT4), (&seconds as _, Type::INT8), (&Millis::now() as _, Type::TIMESTAMPTZ)];
            if let Err(why) = app.db.run(&COUNT, counted).await {
                log!(Warn, "cannot count the time in calls", userId = who, err = why.to_string());
            }
        }
        look_over_once_a_minute(app, who);
    });
}
