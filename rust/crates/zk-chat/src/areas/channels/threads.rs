//! Threads: which there are, and that one is put away or settled
//! (handleArchiveTransition and handleResolveTransition in
//! apps/api/src/routes/channels.ts).

use super::order::tell;
use crate::channels;
use crate::channels::{Channel, channel};
use crate::refusal::{forbidden, missing_permission, not_found, too_often};
use crate::request::{Answer, Cx, ok_with};
use crate::rights::{MANAGE_THREADS, VIEW_CHANNEL, place, seen};
use std::time::Duration;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;

const THREADS: Query = Query {
    name: "threads",
    sql: channels!(
        "false",
        "WHERE c.parent_id = $1 AND c.type = 'public_thread' AND c.deleted_at IS NULL ORDER BY c.thread_archived_at IS NOT NULL, c.id DESC LIMIT 50"
    ),
};

pub async fn all(cx: &Cx, me: Id) -> Answer {
    let id = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    if seen(&db, id, me).await?.is_dm() {
        return Err(forbidden("Threads only exist in guild channels"));
    }
    let threads: Vec<Channel> = db.all(&THREADS, [(&id, Type::INT8)]).await?;
    ok_with("threads", &threads)
}

/// Who wrote what it is about, or in a forum what it begins with.
const MINE: Query = Query {
    name: "my thread",
    sql: "
SELECT 1 FROM channels c WHERE c.id = $1 AND $2 = CASE WHEN c.parent_message_id IS NULL
  THEN (SELECT author_id FROM messages WHERE channel_id = c.id ORDER BY id LIMIT 1)
  ELSE (SELECT author_id FROM messages WHERE id = c.parent_message_id)
END",
};

/// Taken out again it counts as used, or it would be put away again at once.
const PUT_AWAY: Query = Query {
    name: "put a thread away",
    sql: "
UPDATE channels SET thread_archived_at = CASE WHEN $2 THEN $3 END, updated_at = $3,
  thread_last_activity_at = CASE WHEN $2 THEN thread_last_activity_at ELSE $3 END
WHERE id = $1 AND type = 'public_thread' AND deleted_at IS NULL RETURNING 1",
};
const SETTLE: Query = Query {
    name: "settle a thread",
    sql: "
UPDATE channels SET thread_resolved_at = CASE WHEN $2 THEN $3 END, updated_at = $3
WHERE id = $1 AND type = 'public_thread' AND deleted_at IS NULL RETURNING 1",
};

pub async fn archive(cx: &Cx, me: Id) -> Answer {
    turn(cx, me, &PUT_AWAY, |thread| thread.thread_archived_at.is_some(), true).await
}

pub async fn unarchive(cx: &Cx, me: Id) -> Answer {
    turn(cx, me, &PUT_AWAY, |thread| thread.thread_archived_at.is_some(), false).await
}

pub async fn resolve(cx: &Cx, me: Id) -> Answer {
    turn(cx, me, &SETTLE, |thread| thread.thread_resolved_at.is_some(), true).await
}

pub async fn unresolve(cx: &Cx, me: Id) -> Answer {
    turn(cx, me, &SETTLE, |thread| thread.thread_resolved_at.is_some(), false).await
}

/// Everyone who sees the thread is told of each of them.
const TURNS: Limit = Limit { name: "thread-state", most: 60, within: Duration::from_secs(60) };

/// `is`: whether it is already.
async fn turn(cx: &Cx, me: Id, how: &'static Query, is: fn(&Channel) -> bool, to: bool) -> Answer {
    let id = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    let place = place(&db, id, me).await?.filter(|p| p.kind == "public_thread").ok_or_else(|| not_found("Channel"))?;
    let guild = place.guild_id.ok_or_else(|| forbidden("Threads only exist in guild channels"))?;
    place.rights.may(VIEW_CHANNEL).then_some(()).ok_or_else(|| not_found("Channel"))?;
    if !place.rights.may(MANAGE_THREADS) && !db.any(&MINE, [(&id, Type::INT8), (&me, Type::INT8)]).await? {
        return Err(missing_permission(&["MANAGE_THREADS"]));
    }
    let thread = channel(&db, id).await?.ok_or_else(|| not_found("Channel"))?;
    // Nobody is told again for every press of the button.
    if is(&thread) == to {
        return ok_with("channel", &thread);
    }
    TURNS.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    if !db.any(how, [(&id, Type::INT8), (&to, Type::BOOL), (&Millis::now(), Type::TIMESTAMPTZ)]).await? {
        return Err(not_found("Channel"));
    }
    let thread = channel(&db, id).await?.ok_or_else(|| not_found("Channel"))?;
    tell(cx, guild, &thread);
    ok_with("channel", &thread)
}
