//! Reactions to a message.

use crate::people::people;
use crate::refusal::{Refusal, bad_request, forbidden, not_found};
use crate::request::{Answer, Cx, just_ok, ok_with};
use crate::rights::{MANAGE_MESSAGES, readable, seen};
use crate::there;
use serde::Serialize;
use zk_core::db::{Query, Type};
use zk_core::id::Id;
use zk_core::{js, row};

/// An app may have encoded it twice.
pub fn decoded_again(emoji: String) -> String {
    js::decode_component(&emoji).unwrap_or(emoji)
}

/// In bytes.
pub fn must_fit(emoji: &str) -> Result<(), Refusal> {
    if emoji.len() > 64 { Err(bad_request("emoji must be 1..64 bytes")) } else { Ok(()) }
}

row! {
    struct Reacted { by: Option<Id> }
}

/// No rows if the message isn't there, and one without a person if nobody has.
const REACTED: Query = Query {
    name: "who reacted",
    sql: concat!(
        "
SELECT r.user_id AS by FROM messages LEFT JOIN reactions r ON r.message_id = messages.id AND r.emoji = $3 AND r.user_id > $4
WHERE messages.channel_id = $1 AND messages.id = $2 AND ",
        there!("messages"),
        " ORDER BY r.user_id LIMIT $5"
    ),
};

pub async fn who(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (channel, message, emoji) = (path.id("channelId"), path.id("messageId"), path.text("emoji", 1..=64));
    path.done()?;
    let emoji = decoded_again(emoji);
    let mut query = cx.query();
    let limit = query.maybe_number("limit", 1..=100).unwrap_or(25);
    let after = query.maybe_id("after").unwrap_or(Id(0));
    query.done()?;

    let db = cx.db.connection().await?;
    readable(&db, channel, me).await?;
    let asked = [(&channel as _, Type::INT8), (&message as _, Type::INT8), (&emoji as _, Type::TEXT), (&after as _, Type::INT8), (&limit as _, Type::INT8)];
    let reacted: Vec<Reacted> = db.all(&REACTED, asked).await?;
    if reacted.is_empty() {
        return Err(not_found("Message"));
    }
    must_fit(&emoji)?;
    let ids: Vec<Id> = reacted.iter().filter_map(|r| r.by).collect();
    let people = people(&db, &ids).await?;
    ok_with("users", &ids.iter().filter_map(|id| people.get(id)).collect::<Vec<_>>())
}

/// All of them.
pub async fn clear(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (channel, message) = (path.id("channelId"), path.id("messageId"));
    path.done()?;
    take_away(cx, me, channel, message, None, None).await
}

/// Everybody's with one emoji.
pub async fn clear_emoji(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (channel, message, emoji) = (path.id("channelId"), path.id("messageId"), path.text("emoji", 1..=64));
    path.done()?;
    take_away(cx, me, channel, message, Some(emoji), None).await
}

/// One of somebody else.
pub async fn remove(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (channel, message, emoji, whose) = (path.id("channelId"), path.id("messageId"), path.text("emoji", 1..=64), path.id("userId"));
    path.done()?;
    take_away(cx, me, channel, message, Some(emoji), Some(whose)).await
}

/// What everybody hears of reactions that came or went. The apps tell by what is
/// in it which ones.
#[derive(Serialize)]
pub struct Change {
    pub message_id: Id,
    pub channel_id: Id,
    pub guild_id: Option<Id>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<Id>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub emoji: Option<String>,
}

const THERE: Query = Query { name: "message there", sql: concat!("SELECT 1 FROM messages WHERE channel_id = $1 AND id = $2 AND ", there!("messages")) };

const TAKE_AWAY: Query = Query {
    name: "take away reactions",
    sql: "DELETE FROM reactions WHERE message_id = $1 AND ($2::text IS NULL OR emoji = $2) AND ($3::int8 IS NULL OR user_id = $3)",
};

async fn take_away(cx: &Cx, me: Id, channel: Id, message: Id, emoji: Option<String>, whose: Option<Id>) -> Answer {
    let emoji = emoji.map(decoded_again);
    let db = cx.db.connection().await?;
    let place = seen(&db, channel, me).await?;
    if place.is_dm() {
        return Err(forbidden("Cannot moderate reactions in a DM"));
    }
    place.rights.must(MANAGE_MESSAGES)?;
    if !db.any(&THERE, [(&channel, Type::INT8), (&message, Type::INT8)]).await? {
        return Err(not_found("Message"));
    }
    emoji.as_deref().map_or(Ok(()), must_fit)?;
    db.run(&TAKE_AWAY, [(&message, Type::INT8), (&emoji, Type::TEXT), (&whose, Type::INT8)]).await?;
    let event = if whose.is_some() { "MESSAGE_REACTION_REMOVE" } else { "MESSAGE_REACTION_REMOVE_ALL" };
    cx.publish(event, &place.audience(), &Change { message_id: message, channel_id: channel, guild_id: place.guild_id, user_id: whose, emoji });
    just_ok()
}
