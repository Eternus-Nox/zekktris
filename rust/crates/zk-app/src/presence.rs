//! Somebody has picked another status: what the others see from now on
//! (apps/api/src/gateway/presence.ts).
//!
//! The rules are in zk-core's status.rs, and the gateway goes by the same
//! (zk-gateway/src/presence.rs). It holds the connections and says in Redis who
//! is connected; we only read that. So when Redis is away we know nothing about
//! anybody's devices, and leave it to the gateway, which sees the new pick.

use crate::app::App;
use serde_json::json;
use std::time::Duration;
use zk_core::bus::{Audience, OwnStatus};
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;
use zk_core::status::{Decision, Occasion, Row, Status, Tally, decide, sum};
use zk_core::time::ticks_ms;

/// After a start old apps are still on their way back for so long.
const ALL_ARE_BACK: u64 = 60_000;

row! {
    struct Kept { status: String, chosen_status: String, chosen_status_auto: bool }
}

const KEPT: Query =
    Query { name: "a status", sql: "SELECT status::text AS status, chosen_status::text AS chosen_status, chosen_status_auto FROM users WHERE id = $1" };

/// Only over what the decision was made from. The time they were last seen goes
/// with it: written on its own, it could land after they have turned invisible,
/// and give them away.
const WRITE: Query = Query {
    name: "write a status",
    sql: "
UPDATE users SET status = $2::text::user_status, chosen_status = $3::text::user_status, chosen_status_auto = $4, last_seen_at = coalesce($5, last_seen_at)
WHERE id = $1 AND status = $6::text::user_status AND chosen_status = $7::text::user_status AND chosen_status_auto = $8 RETURNING 1",
};

/// Works it out, writes it and tells everyone who may see it, even if it is
/// what it was. `None` if there is no such person, or it couldn't be done.
pub async fn picked(app: &App, who: Id) -> Option<Status> {
    // Or others could hear of the one before it last.
    let _theirs = app.picks.next(who).await;
    settle(app, who).await.unwrap_or_else(|why| {
        log!(Warn, "presence: recompute failed", userId = who, err = why.to_string());
        None
    })
}

async fn settle(app: &App, who: Id) -> Result<Option<Status>, Failed> {
    let db = app.db.connection().await?;
    let mut told = None;
    // Whoever writes looks at everything once more: of several who write at the
    // same time, the last has seen what the others had.
    for _ in 0..4 {
        let connected = connected(app, who).await;
        let Some(before) = kept(&db, who).await? else { return Ok(None) };
        let Some(devices) = connected.or((before.picked == Status::Invisible).then(Tally::default)) else {
            return Ok(Some(before.status));
        };
        let decision = decide(before, devices, Occasion { partial: connected.is_none(), settled_in: ticks_ms() >= ALL_ARE_BACK, ..Occasion::default() });
        let now = decision.row.status;
        if decision.write && !write(&db, who, before, &decision).await? {
            continue;
        }
        if decision.write || told.is_none() {
            tell(app, &db, who, before.status, decision.row).await?;
        }
        if !decision.write {
            return Ok(Some(now));
        }
        told = Some(now);
    }
    log!(Warn, "presence: recompute did not settle", userId = who);
    Ok(told)
}

async fn kept(db: &Connection, who: Id) -> Result<Option<Row>, Failed> {
    let kept: Option<Kept> = db.one(&KEPT, [(&who, Type::INT8)]).await?;
    Ok(kept.and_then(|kept| Some(Row { status: Status::parse(&kept.status)?, picked: Status::parse(&kept.chosen_status)?, automatic: kept.chosen_status_auto })))
}

/// By what every program that holds connections says of theirs. `None` if we
/// couldn't ask.
async fn connected(app: &App, who: Id) -> Option<Tally> {
    let entries = entries(app, who).await?;
    let entries = entries.iter().map(|(program, entry)| (program.as_str(), entry.as_str()));
    Some(sum(Tally::default(), "", entries, Millis::now().0))
}

/// What each program that holds connections says of somebody's, as it is
/// written. `None` if we couldn't ask.
pub async fn entries(app: &App, who: Id) -> Option<Vec<(String, String)>> {
    app.redis.hash(&format!("zekktris:presence:u:{who}"), Duration::from_secs(2)).await.ok()
}

async fn write(db: &Connection, who: Id, before: Row, decision: &Decision) -> Result<bool, Failed> {
    let Decision { row: now, stamp, .. } = decision;
    let seen = stamp.then(Millis::now);
    let written = [
        (&who as _, Type::INT8),
        (&now.status.name() as _, Type::TEXT),
        (&now.picked.name() as _, Type::TEXT),
        (&now.automatic as _, Type::BOOL),
        (&seen as _, Type::TIMESTAMPTZ),
        (&before.status.name() as _, Type::TEXT),
        (&before.picked.name() as _, Type::TEXT),
        (&before.automatic as _, Type::BOOL),
    ];
    db.any(&WRITE, written).await
}

row! {
    struct Around { guild_ids: Vec<Id>, dm_channel_ids: Vec<Id>, friends: Vec<Id> }
}

const AROUND: Query = Query {
    name: "who sees a status",
    sql: "
SELECT ARRAY(SELECT guild_id FROM guild_members WHERE user_id = $1 ORDER BY 1) AS guild_ids,
  ARRAY(SELECT channel_id FROM dm_recipients WHERE user_id = $1 ORDER BY 1) AS dm_channel_ids,
  ARRAY(SELECT target_id FROM relationships WHERE user_id = $1 AND type = 'friend' ORDER BY 1) AS friends",
};

/// Their own devices also hear what was picked. Nobody else hears once more
/// that somebody isn't there who wasn't before: it would give away that an
/// invisible person has just done something.
async fn tell(app: &App, db: &Connection, who: Id, before: Status, now: Row) -> Result<(), Failed> {
    let nothing_new = [before, now.status].iter().all(|status| status.to_others() == Status::Offline);
    let around = if nothing_new { None } else { db.one(&AROUND, [(&who, Type::INT8)]).await? };
    let Around { guild_ids, dm_channel_ids, friends } = around.unwrap_or(Around { guild_ids: vec![], dm_channel_ids: vec![], friends: vec![] });
    let own = Some(OwnStatus { user_id: who, chosen_status: now.shown_pick().name().to_owned() });
    let to = Audience::Presence { guild_ids, dm_channel_ids, user_ids: [&*friends, &[who]].concat(), own };
    app.publish("PRESENCE_UPDATE", &to, &json!({ "user_id": who, "status": now.status.to_others().name() }));
    Ok(())
}
