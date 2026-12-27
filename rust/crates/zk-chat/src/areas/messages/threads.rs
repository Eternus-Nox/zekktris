//! What begins a thread: a message that is talked about, or in a forum a post
//! (apps/api/src/services/threads.ts).

use crate::channels;
use crate::channels::{Channel, channel};
use crate::gates::{LAST_POST, Sending, must_be_let_send};
use crate::mentions::Mentions;
use crate::messages::create::{New, create};
use crate::messages::{Message, message, stored};
use crate::mutes::must_not_be_muted;
use crate::refusal::{bad_request, forbidden, not_found};
use crate::request::{Answer, Cx, With, created};
use crate::rights::seen;
use crate::rules::one_number_of;
use crate::servers::rights_changed;
use serde::Serialize;
use serde_json::json;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Json, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::js;

/// About one message there is one. Whoever is second gets that.
const BEGIN: Query = Query {
    name: "begin a thread",
    sql: "
INSERT INTO channels (id, type, guild_id, parent_id, parent_message_id, name, thread_last_activity_at, thread_auto_archive_minutes)
VALUES ($1, 'public_thread', $2, $3, $4, $5, $6, $7)
ON CONFLICT (parent_message_id) WHERE type = 'public_thread' AND deleted_at IS NULL DO NOTHING",
};

struct Thread<'a> {
    guild: Id,
    under: Id,
    about: Option<Id>,
    name: &'a str,
    /// After so many minutes in which nobody writes it is put away.
    kept: i32,
}

impl Thread<'_> {
    async fn begin(&self, db: &Connection, id: Id) -> Result<(), Failed> {
        let new = [
            (&id as _, Type::INT8),
            (&self.guild as _, Type::INT8),
            (&self.under as _, Type::INT8),
            (&self.about as _, Type::INT8),
            (&js::cut16(self.name, 100) as _, Type::TEXT),
            (&Millis::now() as _, Type::TIMESTAMPTZ),
            (&self.kept as _, Type::INT4),
        ];
        db.run(&BEGIN, new).await
    }
}

const THREE_DAYS: i32 = 4320;

const ABOUT: Query = Query {
    name: "thread about a message",
    sql: channels!("false", "WHERE c.parent_message_id = $1 AND c.type = 'public_thread' AND c.deleted_at IS NULL"),
};

pub async fn start(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (under, about) = (path.id("channelId"), path.id("messageId"));
    path.done()?;
    let mut body = cx.body().await?;
    let name = body.maybe_text("name", 1..=100);
    body.done()?;

    let db = cx.db.connection().await?;
    must_not_be_muted(&db, me).await?;
    let place = seen(&db, under, me).await?;
    let guild = place.guild_id.ok_or_else(|| forbidden("Threads can only be started in guild channels"))?;
    if place.kind != "guild_text" {
        return Err(bad_request("Threads can only be started under text channels"));
    }
    must_be_let_send(&cx.app(), &db, &place, me, &Sending { besides: name.as_deref(), ..Sending::default() }).await?;
    let message = stored(&db, under, about).await?.ok_or_else(|| not_found("Message"))?;
    let name = name.unwrap_or_else(|| name_from(&message.content));

    let mut thread: Option<Channel> = db.one(&ABOUT, [(&about, Type::INT8)]).await?;
    if thread.is_none() {
        Thread { guild, under, about: Some(about), name: &name, kept: THREE_DAYS }.begin(&db, cx.ids.next()).await?;
        thread = db.one(&ABOUT, [(&about, Type::INT8)]).await?;
    }
    let thread = thread.ok_or_else(|| not_found("Channel"))?;
    rights_changed(&cx.app(), guild, None).await;
    created(&With("channel", &thread))
}

/// How the message begins.
fn name_from(text: &str) -> String {
    let words: Vec<&str> = text.split(js::is_space).filter(|word| !word.is_empty()).collect();
    let words = words.join(" ");
    let start = js::cut16(&words, 50);
    if start.is_empty() { "New thread" } else { start }.to_owned()
}

/// What stands first in it is a message like the others.
pub async fn post(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    struct Posted {
        post: Channel,
        message: Message,
    }
    let forum = cx.path_id("channelId")?;
    let mut body = cx.body().await?;
    let title = body.text("title", 1..=100);
    let text = body.text("content", 1..=4000);
    let kept = body.maybe("autoArchiveMinutes", one_number_of(&[60, 1440, THREE_DAYS, 10_080])).unwrap_or(THREE_DAYS);
    body.done()?;

    let db = cx.db.connection().await?;
    must_not_be_muted(&db, me).await?;
    let place = seen(&db, forum, me).await?;
    let guild = place.guild_id.ok_or_else(|| forbidden("Forum posts can only be created in guild channels"))?;
    if place.kind != "guild_forum" {
        return Err(bad_request("Channel is not a forum"));
    }
    must_be_let_send(&cx.app(), &db, &place, me, &Sending { text: &text, besides: Some(&title), after: Some(&LAST_POST), ..Sending::default() }).await?;
    if js::trim(&text).is_empty() {
        return Err(bad_request("Message must have content or attachments"));
    }
    // Whoever sees the forum sees its posts.
    let mentions = Mentions::of(&db, &text, forum, Some(guild), place.rights).await?;

    let id = cx.ids.next();
    let tx = cx.db.begin().await?;
    Thread { guild, under: forum, about: None, name: &title, kept }.begin(&tx, id).await?;
    let post = channel(&tx, id).await?.ok_or_else(|| not_found("Channel"))?;
    let first = create(&tx, New { id: cx.ids.next(), channel: id, by: me, text: &text, mentions, more: Json::of(&json!({})), is_a_read: true }).await?;
    tx.commit().await?;

    rights_changed(&cx.app(), guild, None).await;
    let message = message(cx, &db, first, me).await?;
    cx.publish("MESSAGE_CREATE", &Audience::Channel { channel_id: id, guild_id: Some(guild), but_not: None }, &message);
    created(&Posted { post, message })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use zk_app::scene::Scene;

    const GONE: [&str; 2] = ["DELETE FROM guilds WHERE id = 7200", "DELETE FROM users WHERE id = 7201"];
    const THERE: [&str; 5] = [
        "INSERT INTO users (id, email, username, display_name, password_hash) VALUES (7201, '7201@x', 'u7201', 'u', 'x')",
        "INSERT INTO guilds (id, name, owner_id) VALUES (7200, 'g', 7201)",
        "INSERT INTO guild_members (guild_id, user_id) VALUES (7200, 7201)",
        "INSERT INTO channels (id, guild_id, type) VALUES (7211, 7200, 'guild_text')",
        "INSERT INTO messages (id, channel_id, author_id, content) VALUES (7221, 7211, 7201, 'hello')",
    ];

    #[tokio::test]
    async fn two_who_begin_one_about_the_same_get_the_same() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let cx = scene.asked(&[("channelId", Id(7211)), ("messageId", Id(7221))], &json!({}));
        let theirs = "INSERT INTO channels (id, guild_id, type, parent_id, parent_message_id, name) VALUES (7212, 7200, 'public_thread', 7211, 7221, 'theirs')";
        let answer = scene.meanwhile(&[theirs], start(&cx, Id(7201))).await.unwrap();
        let answer: Value = serde_json::from_str(&answer.body).unwrap();
        assert_eq!((&answer["channel"]["id"], &answer["channel"]["name"]), (&json!("7212"), &json!("theirs")));
        scene.ends().await;
    }
}
