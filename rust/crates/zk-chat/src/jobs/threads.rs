//! Threads and posts nobody has written in for as long as they stay open.

use crate::app::App;
use crate::channels;
use crate::channels::Channel;
use crate::refusal::Refusal;
use std::sync::Arc;
use zk_core::bus::Audience;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;

const PUT_AWAY: Query = Query {
    name: "put threads away",
    sql: "
UPDATE channels SET thread_archived_at = $1, updated_at = $1
WHERE type = 'public_thread' AND deleted_at IS NULL AND thread_archived_at IS NULL
  AND thread_last_activity_at + make_interval(mins => thread_auto_archive_minutes) < $1
RETURNING id",
};

const THEM: Query = Query { name: "threads put away", sql: channels!("false", "WHERE c.id = ANY($1) ORDER BY c.id") };

/// The apps are told: one turns grey, or can't be written in any more, while it
/// is looked at.
pub async fn put_away(app: &Arc<App>) -> Result<(), Refusal> {
    let which: Vec<Id> = app.db.all(&PUT_AWAY, [(&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    if which.is_empty() {
        return Ok(());
    }
    log!(Info, "threads put away", count = which.len());
    let threads: Vec<Channel> = app.db.connection().await?.all(&THEM, [(&which, Type::INT8_ARRAY)]).await?;
    for thread in &threads {
        let whoever_sees_it = Audience::Channel { channel_id: thread.id, guild_id: thread.guild_id, but_not: None };
        app.publish("CHANNEL_UPDATE", &whoever_sees_it, thread);
    }
    Ok(())
}
