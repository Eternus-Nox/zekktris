//! Taking one message away.

use crate::audit::Deed;
use crate::request::Cx;
use serde::Serialize;
use zk_core::bus::Audience;
use zk_core::db::{Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    struct Channel { last_message_id: Option<Id> }
}

/// It is the lock that sending takes to move the mark on. `FOR UPDATE` would
/// wait for everyone who is about to send, too.
pub const LOCK: Query = Query { name: "lock a channel", sql: "SELECT last_message_id FROM channels WHERE id = $1 FOR NO KEY UPDATE" };
const DELETE: Query = Query { name: "delete a message", sql: "UPDATE messages SET deleted_at = $2 WHERE id = $1 AND deleted_at IS NULL RETURNING id" };
/// A notice about a pet never makes a DM unread.
pub const STEP_BACK: Query = Query {
    name: "last message of a channel",
    sql: "
UPDATE channels SET last_message_id = (SELECT max(id) FROM messages WHERE channel_id = $1 AND deleted_at IS NULL AND type <> 'system_pet')
WHERE id = $1",
};

/// The row stays, for the replies to it and the reports. If it was the last
/// one of its channel, the one before is that now: otherwise the channel would
/// stay unread for good, as nobody can load the last one and read it.
///
/// The lock comes first. A message sent before this one may still be on its
/// way into the database, and has to be seen by the search for the last one.
///
/// `deed`: of a moderator, for the audit log. `false`: somebody else was
/// faster.
pub async fn delete_one(cx: &Cx, guild_id: Option<Id>, channel_id: Id, message: Id, deed: Option<Deed>) -> Result<bool, Failed> {
    #[derive(Serialize)]
    struct MessageDelete {
        id: Id,
        channel_id: Id,
        guild_id: Option<Id>,
    }
    let tx = cx.db.begin().await?;
    let last: Option<Channel> = tx.one(&LOCK, [(&channel_id, Type::INT8)]).await?;
    if !tx.any(&DELETE, [(&message, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ)]).await? {
        return Ok(false);
    }
    if last.is_some_and(|c| c.last_message_id == Some(message)) {
        tx.run(&STEP_BACK, [(&channel_id, Type::INT8)]).await?;
    }
    if let Some(deed) = deed {
        deed.note(cx, &tx).await?;
    }
    tx.commit().await?;
    let whoever_sees_it = Audience::Channel { channel_id, guild_id, but_not: None };
    cx.publish("MESSAGE_DELETE", &whoever_sees_it, &MessageDelete { id: message, channel_id, guild_id });
    Ok(true)
}
