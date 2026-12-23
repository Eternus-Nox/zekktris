//! Taking a message back, or away.

use crate::audit::Deed;
use crate::refusal::{forbidden, not_found};
use crate::request::{Answer, Cx, just_ok};
use crate::rights::{MANAGE_MESSAGES, seen};
use crate::there;
use serde::Serialize;
use serde_json::json;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

/// For so long people can take back what they wrote. In ms.
const TAKE_BACK: i64 = 60_000;

row! {
    struct Found { author_id: Option<Id>, kind: String, created_at: Millis }
}

const FIND: Query = Query {
    name: "message to delete",
    sql: concat!("SELECT author_id, type::text AS kind, created_at FROM messages WHERE channel_id = $1 AND id = $2 AND ", there!("messages")),
};

pub async fn delete(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    struct MessageDelete {
        id: Id,
        channel_id: Id,
        guild_id: Option<Id>,
    }
    let mut path = cx.path();
    let (channel, message) = (path.id("channelId"), path.id("messageId"));
    path.done()?;

    let db = cx.db.connection().await?;
    let place = seen(&db, channel, me).await?;
    let found: Option<Found> = db.one(&FIND, [(&channel, Type::INT8), (&message, Type::INT8)]).await?;
    let found = found.ok_or_else(|| not_found("Message"))?;
    match found.kind.as_str() {
        // For older apps the only sign that the other one has changed the timer.
        "system_disappearing" => return Err(forbidden("The disappearing-messages notice can't be deleted")),
        // About the pet of both, whoever stands there as the author.
        "system_pet" => return Err(forbidden("Zekk Pet notices can't be deleted")),
        _ => {}
    }
    let mut deed = None;
    if found.author_id == Some(me) {
        if Millis::now().0 - found.created_at.0 > TAKE_BACK {
            return Err(forbidden("Messages can only be deleted within a minute of posting"));
        }
    } else if place.is_dm() {
        return Err(forbidden("You can only delete your own messages in a DM"));
    } else {
        place.rights.must(MANAGE_MESSAGES)?;
        let changes = json!({ "channelId": channel, "authorId": found.author_id });
        deed = place.guild_id.map(|guild| Deed { guild, by: me, what: "message.delete", to: ("message", Some(message)), changes });
    }
    if !delete_one(cx, channel, message, deed).await? {
        return Err(not_found("Message"));
    }
    cx.publish("MESSAGE_DELETE", &place.audience(), &MessageDelete { id: message, channel_id: channel, guild_id: place.guild_id });
    just_ok()
}

row! {
    struct Channel { last_message_id: Option<Id> }
}

/// It is the lock that sending takes to move the mark on. `FOR UPDATE` would
/// wait for everyone who is about to send, too.
const LOCK: Query = Query { name: "lock a channel", sql: "SELECT last_message_id FROM channels WHERE id = $1 FOR NO KEY UPDATE" };
const DELETE: Query = Query { name: "delete a message", sql: "UPDATE messages SET deleted_at = $2 WHERE id = $1 AND deleted_at IS NULL RETURNING id" };
/// A notice about a pet never makes a DM unread.
const STEP_BACK: Query = Query {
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
async fn delete_one(cx: &Cx, channel: Id, message: Id, deed: Option<Deed>) -> Result<bool, zk_core::db::Failed> {
    let tx = cx.db.begin().await?;
    let last: Option<Channel> = tx.one(&LOCK, [(&channel, Type::INT8)]).await?;
    if !tx.any(&DELETE, [(&message, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ)]).await? {
        return Ok(false);
    }
    if last.is_some_and(|c| c.last_message_id == Some(message)) {
        tx.run(&STEP_BACK, [(&channel, Type::INT8)]).await?;
    }
    if let Some(deed) = deed {
        deed.note(cx, &tx).await?;
    }
    tx.commit().await?;
    Ok(true)
}
