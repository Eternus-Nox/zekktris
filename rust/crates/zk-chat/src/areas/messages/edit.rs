//! Changing what one has written.

use crate::dms::mine;
use crate::gates::{Said, must_be_allowed};
use crate::mentions::Mentions;
use crate::messages::{Stored, message, previews, stored};
use crate::mutes::must_not_be_muted;
use crate::refusal::{forbidden, not_found, too_often};
use crate::request::{Answer, Cx, ok_with};
use crate::rights::{MANAGE_MESSAGES, must_be_free_to_talk, seen};
use crate::rules::{Given, Notes, Size, string};
use crate::watch_words::{Written, look_for};
use crate::{stored_messages, there};
use std::time::Duration;
use tokio::try_join;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;

/// What a message can say. It may be nothing: there are files in it, too.
pub fn content(value: Given, notes: &mut Notes) -> String {
    let size = Size::of(&value);
    let text = string(value, notes);
    size.within(&(0..=4000), None, Some("Message content must be at most 4000 characters"), notes);
    text.unwrap_or_default()
}

const EDITS: Limit = Limit { name: "message-edit", most: 30, within: Duration::from_secs(10) };
/// For so long people can mend what they wrote. In ms.
const MEND: i64 = 60_000;

const EDIT: Query = Query {
    name: "edit a message",
    sql: stored_messages!(
        concat!("UPDATE messages SET content = $2, mentions_everyone = $3, edited_at = $4 WHERE id = $1 AND ", there!("messages"), " RETURNING *"),
        "m.id"
    ),
};

pub async fn edit(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (channel, id) = (path.id("channelId"), path.id("messageId"));
    path.done()?;
    let mut body = cx.body().await?;
    let text = body.must("content", content);
    body.done()?;
    EDITS.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;

    let db = cx.db.connection().await?;
    must_not_be_muted(&db, me).await?;
    let place = seen(&db, channel, me).await?;
    let old = stored(&db, channel, id).await?.ok_or_else(|| not_found("Message"))?;
    if old.author_id != Some(me) {
        return Err(forbidden("You can only edit your own messages"));
    }
    if old.kind.starts_with("system_") {
        return Err(forbidden("System messages can't be edited"));
    }
    if Millis::now().0 - old.created_at.0 > MEND && !place.rights.may(MANAGE_MESSAGES) {
        return Err(forbidden("Messages can only be edited within a minute of posting"));
    }
    let mut to = None;
    if let Some(guild) = place.guild_id {
        must_be_free_to_talk(&db, guild, me).await?;
        must_be_allowed(&cx.app(), &db, &Said { guild, channel, by: me, text: &text, is_a_message: true, nonce: None, through: None }).await?;
    } else {
        let mine = mine(&db, channel, me).await?;
        mine.must_take(&db, me, &text).await?;
        to = mine.other;
    }
    let mentions = Mentions::of(&db, &text, channel, place.guild_id, place.rights).await?;

    let tx = cx.db.begin().await?;
    let new = [(&id as _, Type::INT8), (&text as _, Type::TEXT), (&mentions.everyone as _, Type::BOOL), (&Millis::now() as _, Type::TIMESTAMPTZ)];
    let edited: Stored = tx.one(&EDIT, new).await?.ok_or_else(|| not_found("Message"))?;
    mentions.write(&tx, id).await?;
    tx.commit().await?;

    // Which reactions and votes are theirs is only for them.
    let edited = edited.mentioning(mentions);
    let (for_me, for_all) = try_join!(message(cx, &db, edited.clone(), me), message(cx, &db, edited, Id(0)))?;
    cx.publish("MESSAGE_UPDATE", &place.audience(), &for_all);
    let app = cx.app();
    cx.tasks.run(async move {
        if let Err(why) = look_for(&app, &Written { text: &text, before: &old.content, by: me, to, channel, message: id }).await {
            log!(Error, "looking for watched words failed", err = why.to_string());
        }
        if let Err(why) = previews::show(app, place, id, text).await {
            log!(Warn, "no previews under a message", err = why.to_string());
        }
    });
    ok_with("message", &for_me)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use zk_app::scene::Scene;

    const GONE: [&str; 2] = ["DELETE FROM channels WHERE id = 7311", "DELETE FROM users WHERE id IN (7301, 7302)"];
    const THERE: [&str; 4] = [
        "INSERT INTO users (id, email, username, display_name, password_hash) SELECT n, n || '@x', 'u' || n, 'u', 'x' FROM unnest('{7301,7302}'::int8[]) n",
        "INSERT INTO channels (id, type) VALUES (7311, 'dm')",
        "INSERT INTO dm_recipients (channel_id, user_id) VALUES (7311, 7301), (7311, 7302)",
        "INSERT INTO messages (id, channel_id, author_id, content) VALUES (7321, 7311, 7301, 'hello')",
    ];

    #[tokio::test]
    async fn one_that_is_deleted_at_that_moment_stays_deleted() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let to = |text: &str| scene.asked(&[("channelId", Id(7311)), ("messageId", Id(7321))], &json!({ "content": text }));
        assert!(edit(&to("<@7302>"), Id(7301)).await.is_ok());
        let edited = scene.meanwhile(&["UPDATE messages SET deleted_at = now() WHERE id = 7321"], edit(&to("still here"), Id(7301))).await;
        assert_eq!(edited.map(drop), Err(not_found("Message")));
        // Nothing of it is left: what it mentions is of the last one that went through.
        let mentions = scene.other.rows(&Query { name: "test", sql: "SELECT 1 FROM message_user_mentions WHERE message_id = 7321" }, &[]).await.unwrap();
        assert_eq!(mentions.len(), 1);
        scene.ends().await;
    }
}
