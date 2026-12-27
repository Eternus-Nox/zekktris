//! Taking a message back, or away.

use crate::audit::Deed;
use crate::channels::channel;
use crate::files;
use crate::messages::delete::{LOCK, STEP_BACK, delete_one};
use crate::refusal::{forbidden, not_found};
use crate::request::{Answer, Cx, just_ok, ok};
use crate::rights::{MANAGE_MESSAGES, seen};
use crate::there;
use serde_json::json;
use zk_core::bus::Audience;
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
        deed = place.guild_id.map(|guild| Deed { guild, by: Some(me), what: "message.delete", to: ("message", Some(message)), changes });
    }
    if delete_one(cx, place.guild_id, channel, message, deed).await? { just_ok() } else { Err(not_found("Message")) }
}

/// At once. The apps go on asking until all are gone.
const MANY: i64 = 1000;

row! {
    struct Gone { id: Id }
}

const EMPTY: Query = Query {
    name: "empty a channel",
    sql: "
UPDATE messages SET deleted_at = $2
WHERE id = ANY(ARRAY(SELECT id FROM messages WHERE channel_id = $1 AND deleted_at IS NULL ORDER BY id LIMIT $3)) RETURNING id",
};
const DROP_FILES: Query =
    Query { name: "files of deleted messages", sql: "DELETE FROM attachments WHERE message_id = ANY($1) RETURNING id" };

/// Deletes the oldest messages of a channel, whoever wrote them.
pub async fn empty(cx: &Cx, me: Id) -> Answer {
    let channel_id = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    let place = seen(&db, channel_id, me).await?;
    let Some(guild) = place.guild_id else { return Err(forbidden("Purge is unavailable in this channel")) };
    place.rights.must(MANAGE_MESSAGES)?;

    let tx = cx.db.begin().await?;
    tx.run(&LOCK, [(&channel_id, Type::INT8)]).await?;
    let gone: Vec<Gone> = tx.all(&EMPTY, [(&channel_id, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ), (&MANY, Type::INT8)]).await?;
    let mut ids: Vec<Id> = gone.into_iter().map(|m| m.id).collect();
    ids.sort_unstable();
    let many = ids.len();
    if many > 0 {
        let files: Vec<Gone> = tx.all(&DROP_FILES, [(&ids, Type::INT8_ARRAY)]).await?;
        tx.run(&STEP_BACK, [(&channel_id, Type::INT8)]).await?;
        Deed { guild, by: Some(me), what: "channel.purge", to: ("channel", Some(channel_id)), changes: json!({ "count": many }) }.note(cx, &tx).await?;
        tx.commit().await?;
        files::remove(&cx.app(), files.into_iter().map(|f| f.id).collect(), Vec::new());

        let whoever_sees_it = Audience::Channel { channel_id, guild_id: Some(guild), but_not: None };
        cx.publish("MESSAGE_DELETE_BULK", &whoever_sees_it, &json!({ "ids": ids, "channel_id": channel_id, "guild_id": guild }));
        // What was the last one there may be gone, and nobody could read it.
        if let Some(channel) = channel(&db, channel_id).await? {
            cx.publish("CHANNEL_UPDATE", &whoever_sees_it, &channel);
        }
    }
    ok(&json!({ "deleted": many, "done": many < MANY as usize }))
}
