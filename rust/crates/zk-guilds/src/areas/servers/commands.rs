//! What the bots of a server can be told to do: `/play something`
//! (apps/api/src/services/bots.ts).

use super::for_members;
use crate::active;
use crate::bots::Door;
use crate::gates::{Sending, must_be_let_send};
use crate::mutes::must_not_be_muted;
use crate::refusal::{bad_request, forbidden, not_found};
use crate::request::{Answer, Cx, ok, ok_with};
use crate::rights::{self, VIEW_CHANNEL, must_belong};
use crate::rules::trimmed;
use serde::Serialize;
use zk_core::db::{Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Command { id: Id, bot_id: Id, bot_name: String, name: String, description: String }
}

/// Of the bots in it that may act: neither they nor whoever they belong to is
/// banned or gone (apps/api/src/services/botOwner.ts).
macro_rules! commands {
    ($what:literal, $rest:literal) => {
        concat!(
            "SELECT ",
            $what,
            "
FROM bot_commands command
JOIN guild_members member ON member.user_id = command.bot_id AND member.guild_id = $1
JOIN users bot ON bot.id = command.bot_id
JOIN users owner ON owner.id = bot.bot_owner_id
WHERE (command.guild_id = $1 OR command.guild_id IS NULL) AND NOT owner.is_bot AND ",
            active!("bot"),
            " AND ",
            active!("owner"),
            $rest
        )
    };
}

const COMMANDS: Query =
    Query { name: "commands", sql: commands!("command.id, command.bot_id, bot.display_name AS bot_name, command.name, command.description", " ORDER BY command.id") };

pub async fn all(cx: &Cx, me: Id) -> Answer {
    let commands: Vec<Command> = for_members(cx, me, &COMMANDS).await?;
    ok_with("commands", &commands)
}

row! {
    struct Named { bot: Id, bot_name: String, name: String, address: Option<String>, secret: Option<String> }
}

/// One that is for this server alone goes first.
const NAMED: Query = Query {
    name: "a command by its name",
    sql: commands!(
        "bot.id AS bot, bot.display_name AS bot_name, command.name, bot.bot_event_url AS address, bot.bot_event_secret AS secret",
        " AND command.name = $2 ORDER BY command.guild_id IS NULL, bot.id LIMIT 1"
    ),
};

#[derive(Serialize)]
struct Event<'a> {
    r#type: &'static str,
    interaction: Interaction<'a>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Interaction<'a> {
    command: &'a str,
    arg_text: &'a str,
    channel_id: Id,
    guild_id: Id,
    invoker_id: Id,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Told<'a> {
    bot_name: &'a str,
    command_name: &'a str,
}

/// What a bot does then it says in the channel, often with their words in it.
pub async fn give(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let mut body = cx.body().await?;
    let (channel, name) = (body.id("channelId"), body.must("name", trimmed(1..=32)));
    let words = body.maybe_text("argText", 0..=2000).unwrap_or_default();
    body.done()?;

    let db = cx.db.connection().await?;
    must_belong(&db, guild, me).await?;
    must_not_be_muted(&db, me).await?;
    let place = rights::place(&db, channel, me).await?.filter(|place| place.guild_id == Some(guild)).ok_or_else(|| not_found("Channel"))?;
    place.rights.must(VIEW_CHANNEL)?;
    must_be_let_send(&cx.app(), &db, &place, me, &Sending { besides: Some(&words), ..Sending::default() }).await?;

    let found: Option<Named> = db.one(&NAMED, [(&guild as _, Type::INT8), (&name.to_lowercase() as _, Type::TEXT)]).await?;
    let command = found.ok_or_else(|| not_found("Command"))?;
    if !rights::place(&db, channel, command.bot).await?.is_some_and(|its| its.rights.may(VIEW_CHANNEL)) {
        return Err(forbidden("The bot cannot see this channel."));
    }
    let secret = command.secret.and_then(|secret| cx.sealed.open(&secret));
    let Some((address, secret)) = command.address.zip(secret) else {
        return Err(bad_request("This bot has no event callback configured, so it cannot receive commands."));
    };
    let kind = "interaction.create";
    let interaction = Interaction { command: &command.name, arg_text: &words, channel_id: channel, guild_id: guild, invoker_id: me };
    let event = serde_json::to_string(&Event { r#type: kind, interaction }).expect("it has only texts");
    Door { address, secret }.tell(cx, kind, event).await;
    ok(&Told { bot_name: &command.bot_name, command_name: &command.name })
}
