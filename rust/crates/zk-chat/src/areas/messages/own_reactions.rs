//! One's own reactions to a message: what comes of them for whoever wrote it,
//! and a role that may come with them (apps/api/src/services/reactionRoles.ts).

use super::reactions::{Change, decoded_again, must_fit};
use crate::app::App;
use crate::badges::look_over_once_a_minute;
use crate::dms::{mine, must_be_let_write};
use crate::mutes::must_not_be_muted;
use crate::push::{Notification, notify};
use crate::refusal::{Refusal, not_found};
use crate::request::{Answer, Cx, just_ok};
use crate::rights::{ADD_REACTIONS, Place, must_be_free_to_talk, role_for_a_reaction, seen};
use crate::roles::{OwnRole, hold_member};
use crate::there;
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::row;

struct Reaction {
    channel: Id,
    message: Id,
    by: Id,
    emoji: String,
}

impl Reaction {
    fn in_the_path(cx: &Cx, by: Id) -> Result<Reaction, Refusal> {
        let mut path = cx.path();
        let (channel, message, emoji) = (path.id("channelId"), path.id("messageId"), path.text("emoji", 1..=64));
        path.done()?;
        Ok(Reaction { channel, message, by, emoji: decoded_again(emoji) })
    }

    fn change(&self, place: &Place) -> Change {
        Change { message_id: self.message, channel_id: self.channel, guild_id: place.guild_id, user_id: Some(self.by), emoji: Some(self.emoji.clone()) }
    }
}

row! {
    /// `their_words`: neither a notice nor a webhook's.
    struct Message { author_id: Option<Id>, their_words: bool }
}

const MESSAGE: Query = Query {
    name: "message to react to",
    sql: concat!(
        "
SELECT author_id, type IN ('default', 'reply') AND webhook_id IS NULL AND coalesce(metadata ->> 'kind', '') NOT IN ('streak_warning', 'poke') AS their_words
FROM messages WHERE channel_id = $1 AND id = $2 AND ",
        there!("messages")
    ),
};

async fn message(db: &Connection, reaction: &Reaction) -> Result<Message, Refusal> {
    let found: Option<Message> = db.one(&MESSAGE, [(&reaction.channel, Type::INT8), (&reaction.message, Type::INT8)]).await?;
    let found = found.ok_or_else(|| not_found("Message"))?;
    must_fit(&reaction.emoji)?;
    Ok(found)
}

const REACT: Query = Query {
    name: "react",
    sql: concat!(
        "INSERT INTO reactions (message_id, user_id, emoji) SELECT id, $2, $3 FROM messages WHERE id = $1 AND ",
        there!("messages"),
        " ON CONFLICT DO NOTHING RETURNING 1"
    ),
};
const TAKE_BACK: Query =
    Query { name: "take a reaction back", sql: "DELETE FROM reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3 RETURNING 1" };

/// Once more is fine, and nobody hears of it.
pub async fn react(cx: &Cx, me: Id) -> Answer {
    let reaction = Reaction::in_the_path(cx, me)?;
    let db = cx.db.connection().await?;
    must_not_be_muted(&db, me).await?;
    let place = seen(&db, reaction.channel, me).await?;
    if let Some(guild) = place.guild_id {
        place.rights.must(ADD_REACTIONS)?;
        must_be_free_to_talk(&db, guild, me).await?;
    } else if let Some(other) = mine(&db, reaction.channel, me).await?.other {
        must_be_let_write(&db, me, other).await?;
    }
    let message = message(&db, &reaction).await?;
    if !db.any(&REACT, [(&reaction.message, Type::INT8), (&me, Type::INT8), (&reaction.emoji, Type::TEXT)]).await? {
        return just_ok();
    }
    cx.publish("MESSAGE_REACTION_ADD", &place.audience(), &reaction.change(&place));
    if let Some(guild) = place.guild_id {
        role_follows(cx, &db, guild, &reaction, true).await;
    }
    if let Some(author) = message.author_id.filter(|author| *author != me) {
        if message.their_words {
            look_over_once_a_minute(cx.app(), author);
        }
        cx.tasks.run(tell(cx.app(), author, reaction, place.guild_id));
    }
    just_ok()
}

/// Whoever may say nothing any more can still do this.
pub async fn take_back(cx: &Cx, me: Id) -> Answer {
    let reaction = Reaction::in_the_path(cx, me)?;
    let db = cx.db.connection().await?;
    let place = seen(&db, reaction.channel, me).await?;
    message(&db, &reaction).await?;
    if db.any(&TAKE_BACK, [(&reaction.message, Type::INT8), (&me, Type::INT8), (&reaction.emoji, Type::TEXT)]).await? {
        cx.publish("MESSAGE_REACTION_REMOVE", &place.audience(), &reaction.change(&place));
        if let Some(guild) = place.guild_id {
            role_follows(cx, &db, guild, &reaction, false).await;
        }
    }
    just_ok()
}

// ── The role that comes with it ─────────────────────────────────────────────

/// The reaction stands, whatever becomes of the role.
async fn role_follows(cx: &Cx, db: &Connection, guild: Id, reaction: &Reaction, reacted: bool) {
    if let Err(why) = change_role(cx, db, guild, reaction, reacted).await {
        log!(Warn, "the role for a reaction failed", guildId = guild, err = why.to_string());
    }
}

/// Nobody gives it power until they have it, or deletes it.
const HOLD: Query = Query { name: "hold the role for a reaction", sql: "SELECT 1 FROM roles WHERE guild_id = $1 AND id = $2 FOR SHARE" };

async fn change_role(cx: &Cx, db: &Connection, guild: Id, Reaction { message, by, emoji, .. }: &Reaction, reacted: bool) -> Result<(), Failed> {
    // Everyone has the one of the server itself, and keeps it.
    let Some(role) = role_for_a_reaction(db, *message, emoji).await?.filter(|role| *role != guild) else { return Ok(()) };
    let own = OwnRole { guild, who: *by, role };
    let tx = cx.db.begin().await?;
    let changed = if reacted {
        // It may have power by now, or the reaction may lead to another one.
        tx.any(&HOLD, [(&guild, Type::INT8), (&role, Type::INT8)]).await?
            && role_for_a_reaction(&tx, *message, emoji).await? == Some(role)
            && hold_member(&tx, guild, *by).await?
            && own.take(cx, &tx, "member.role_add").await?
    } else {
        own.give_back(cx, &tx, "member.role_remove").await?
    };
    if changed {
        tx.commit().await?;
        own.tell(&cx.app(), db).await?;
    }
    Ok(())
}

// ── Whoever wrote the message ───────────────────────────────────────────────

/// Of many who react to the same message at once they hear once. Counted before
/// anything is looked up.
const TELLS: Limit = Limit { name: "reaction-notify", most: 1, within: Duration::from_secs(15) };

row! {
    struct Reactor { name: String }
}

/// Whoever reacted, if the author wants to hear of it. What they want for the
/// channel counts before what they want for the server.
const WANTS: Query = Query {
    name: "does an author want to hear of a reaction",
    sql: "
SELECT reactor.display_name AS name FROM users author, users reactor
WHERE author.id = $1 AND reactor.id = $2 AND author.notify_reactions AND coalesce(
  (SELECT level FROM notification_overrides WHERE user_id = $1 AND target_type = 'channel' AND target_id = $3),
  (SELECT level FROM notification_overrides WHERE user_id = $1 AND target_type = 'guild' AND target_id = $4),
  'all'
) <> 'nothing'",
};

async fn tell(app: Arc<App>, author: Id, reaction: Reaction, guild: Option<Id>) {
    let Reaction { channel, message, by, .. } = reaction;
    if TELLS.count(&app.redis, &format!("{author}:{message}")).await.is_err() {
        return;
    }
    let asked = [(&author as _, Type::INT8), (&by as _, Type::INT8), (&channel as _, Type::INT8), (&guild as _, Type::INT8)];
    match app.db.one(&WANTS, asked).await {
        Ok(Some(Reactor { name })) => notify(app, author, notification(name, &reaction, guild)).await,
        Ok(None) => {}
        Err(why) => log!(Warn, "cannot look up who wants to hear of a reaction", err = why.to_string()),
    }
}

fn notification(name: String, Reaction { channel, message, emoji, .. }: &Reaction, guild: Option<Id>) -> Notification {
    let data = json!({ "kind": "reaction", "channelId": channel, "messageId": message, "emoji": emoji });
    Notification {
        title: name,
        body: format!("reacted {emoji} to your message"),
        url: format!("/channels/{}/{channel}", guild.map_or("@me".to_owned(), |id| id.to_string())),
        // The next one to the same message takes its place.
        tag: format!("reaction-{message}"),
        collapse_id: Some(format!("reaction-{message}")),
        data: data.as_object().cloned().unwrap_or_default(),
        ..Notification::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zk_app::scene::Scene;

    const GONE: [&str; 2] = ["DELETE FROM guilds WHERE id = 7700", "DELETE FROM users WHERE id IN (7701, 7702)"];
    /// Whoever reacts to 7720 with a 7 gets 7711.
    const THERE: [&str; 7] = [
        "INSERT INTO users (id, email, username, display_name, password_hash) SELECT n, n || '@x', 'u' || n, 'u', 'x' FROM unnest('{7701,7702}'::int8[]) n",
        "INSERT INTO guilds (id, name, owner_id) VALUES (7700, 'g', 7701)",
        "INSERT INTO guild_members (guild_id, user_id) VALUES (7700, 7701), (7700, 7702)",
        "INSERT INTO roles (id, guild_id, name, permissions) VALUES (7700, 7700, 'everyone', (1 << 7) + 2), (7711, 7700, 'one', 0), (7712, 7700, 'two', 0)",
        "INSERT INTO channels (id, guild_id, type) VALUES (7710, 7700, 'guild_text')",
        "INSERT INTO messages (id, channel_id, author_id, content) VALUES (7720, 7710, 7701, 'c')",
        "INSERT INTO reaction_roles (message_id, emoji, guild_id, channel_id, role_id) VALUES (7720, '7', 7700, 7710, 7711)",
    ];

    row! {
        struct After { reactions: i64, roles: Vec<Id> }
    }
    const AFTER: Query = Query {
        name: "test",
        sql: "SELECT (SELECT count(*) FROM reactions WHERE message_id = 7720) AS reactions, ARRAY(SELECT role_id FROM member_roles WHERE user_id = 7702) AS roles",
    };

    /// 7702 reacts, while somebody else is about to do that.
    async fn after(meanwhile: &[&'static str]) -> Option<(i64, Vec<Id>)> {
        let scene = Scene::with(&GONE, &THERE).await?;
        let cx = scene.asked(&[("channelId", Id(7710)), ("messageId", Id(7720)), ("emoji", Id(7))], &json!({}));
        assert!(scene.meanwhile(meanwhile, react(&cx, Id(7702))).await.is_ok());
        let After { reactions, roles } = scene.other.one(&AFTER, []).await.unwrap().unwrap();
        scene.ends().await;
        Some((reactions, roles))
    }

    #[tokio::test]
    async fn no_role_comes_with_it_that_was_not_to_be_had_any_more() {
        let Some(role) = after(&[]).await else { return };
        assert_eq!(role, (1, vec![Id(7711)]));
        for meanwhile in [
            // It gets power, or somebody is about to delete it.
            &["UPDATE roles SET permissions = 16 WHERE id = 7711"][..],
            &["SELECT FROM roles WHERE id = 7711 FOR NO KEY UPDATE", "INSERT INTO permission_overrides (channel_id, target_type, target_id, allow, deny) VALUES (7710, 'role', 7711, 16, 0)"],
            &["DELETE FROM roles WHERE id = 7711"],
            // The reaction leads to another one.
            &["SELECT FROM roles WHERE id = 7711 FOR NO KEY UPDATE", "UPDATE reaction_roles SET role_id = 7712 WHERE message_id = 7720"],
            // They are thrown out.
            &["DELETE FROM guild_members WHERE user_id = 7702"],
        ] {
            assert_eq!(after(meanwhile).await.unwrap(), (1, vec![]), "{meanwhile:?}");
        }
    }
}
