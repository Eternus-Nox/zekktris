//! Bots, for whoever made them (apps/api/src/routes/users.ts, services/
//! bots.ts).

use crate::changes::Changes;
use crate::locks::lock;
use crate::names::{about, display_name, username};
use crate::people::{PublicUser, people};
use crate::refusal::{Refusal, bad_request, forbidden, not_found};
use crate::request::{Answer, Cx, With, created, just_ok, ok, ok_with};
use crate::routes::{Route, routes};
use crate::rules::{or_null, trimmed, uploaded};
use crate::signin::person;
use crate::words::must_be_decent;
use serde::Serialize;
use sha2::{Digest as _, Sha256};
use std::sync::Arc;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::{js, random, row};

/// Where a bot is told what happens (`PUT …/event-config`) is Node's until its
/// secret can be read here.
pub const ROUTES: &[Route] = routes![
    GET "/api/v1/users/@me/bots" => person(mine),
    POST "/api/v1/users/@me/bots" => person(make),
    PATCH "/api/v1/users/@me/bots/:id" => person(change),
    DELETE "/api/v1/users/@me/bots/:id" => person(remove),
    POST "/api/v1/users/@me/bots/:id/token" => person(renew_token),
    GET "/api/v1/users/@me/bots/:id/commands" => person(commands),
    POST "/api/v1/users/@me/bots/:id/commands" => person(add_command),
    DELETE "/api/v1/users/@me/bots/:id/commands/:commandId" => person(remove_command),
];

// ── Bots ────────────────────────────────────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct OwnBot {
        #[serde(skip)]
        id: Id,
        bot_owner_id: Id,
        bot_event_url: Option<String>,
    }
}

#[derive(Serialize)]
struct Bot {
    #[serde(flatten)]
    user: Arc<PublicUser>,
    #[serde(flatten)]
    own: OwnBot,
}

async fn as_people(db: &Connection, own: Vec<OwnBot>) -> Result<Vec<Bot>, Refusal> {
    let people = people(db, &own.iter().map(|b| b.id).collect::<Vec<_>>()).await?;
    Ok(own.into_iter().filter_map(|own| Some(Bot { user: people.get(&own.id)?.clone(), own })).collect())
}

const BOTS: Query = Query { name: "bots", sql: "SELECT id, bot_owner_id, bot_event_url FROM users WHERE bot_owner_id = $1 AND is_bot ORDER BY id" };

async fn mine(cx: &Cx, me: Id) -> Answer {
    let db = cx.db.connection().await?;
    let own = db.all(&BOTS, [(&me, Type::INT8)]).await?;
    ok_with("bots", &as_people(&db, own).await?)
}

/// For one person.
const MOST_BOTS: usize = 25;

const NOT_THAT_NAME: &str = "That display name contains a word that isn’t allowed.";

/// Nobody signs in as a bot with a password: no password has that for its hash.
const MAKE: Query = Query {
    name: "make a bot",
    sql: "
INSERT INTO users (id, email, email_verified, username, display_name, password_hash, is_bot, bot_owner_id, bot_token_hash, status)
VALUES ($1, 'bot-' || $1::int8 || '@bots.zekktris.local', true, $2, $3, 'bot-account-no-password-login', true, $4, $5, 'online')
ON CONFLICT DO NOTHING RETURNING id, bot_owner_id, bot_event_url",
};

async fn make(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    struct Made {
        bot: Option<Bot>,
        token: String,
    }
    let mut body = cx.body().await?;
    let (username, display_name) = (body.must("username", username), body.must("displayName", display_name));
    body.done()?;
    let db = cx.db.connection().await?;
    must_be_decent(&db, &username, "That username contains a word that isn’t allowed.").await?;
    must_be_decent(&db, &display_name, NOT_THAT_NAME).await?;

    let tx = cx.db.begin().await?;
    // One at a time: two at once would both count 24.
    lock(&tx, "bots", me).await?;
    let own: Vec<OwnBot> = tx.all(&BOTS, [(&me, Type::INT8)]).await?;
    if own.len() >= MOST_BOTS {
        return Err(bad_request("You can own at most 25 bots."));
    }
    let (token, hash) = new_token();
    let bot = [
        (&cx.ids.next() as _, Type::INT8),
        (&username as _, Type::TEXT),
        (&display_name as _, Type::TEXT),
        (&me as _, Type::INT8),
        (&hash as _, Type::TEXT),
    ];
    let bot = tx.one(&MAKE, bot).await?.ok_or_else(|| bad_request("That bot username is taken."))?;
    let bot = as_people(&tx, vec![bot]).await?.pop();
    tx.commit().await?;
    ok(&Made { bot, token })
}

/// It is shown once. Only its hash is kept.
fn new_token() -> (String, String) {
    let token = format!("zkbot_{}", random::text(43));
    let hash = Sha256::digest(&token).iter().map(|b| format!("{b:02x}")).collect();
    (token, hash)
}

row! {
    struct Owned { mine: bool }
}

const OWNED: Query = Query { name: "whose bot", sql: "SELECT coalesce(bot_owner_id = $2, false) AS mine FROM users WHERE id = $1 AND is_bot" };

/// `None`: there is no such bot.
pub async fn belongs_to(db: &Connection, bot: Id, who: Id) -> Result<Option<bool>, Failed> {
    let owned: Option<Owned> = db.one(&OWNED, [(&bot, Type::INT8), (&who, Type::INT8)]).await?;
    Ok(owned.map(|o| o.mine))
}

async fn must_be_mine(db: &Connection, bot: Id, me: Id) -> Result<(), Refusal> {
    if belongs_to(db, bot, me).await?.ok_or_else(|| not_found("Bot"))? { Ok(()) } else { Err(forbidden("You do not own this bot.")) }
}

const CHANGE: Query = Query {
    name: "change a bot",
    sql: "
UPDATE users u SET (display_name, avatar_url, bio, updated_at) = (SELECT display_name, avatar_url, bio, $3::timestamptz FROM jsonb_populate_record(u, $2))
WHERE id = $1 RETURNING id, bot_owner_id, bot_event_url",
};

async fn change(cx: &Cx, me: Id) -> Answer {
    let bot = cx.path_id("id")?;
    let mut body = cx.body().await?;
    let mut changes = Changes::default();
    let name = body.maybe("displayName", display_name);
    changes.set("avatarUrl", body.maybe("avatarUrl", or_null(uploaded)));
    changes.set("bio", body.maybe("bio", or_null(about(200))));
    body.done()?;

    let db = cx.db.connection().await?;
    must_be_decent(&db, name.as_deref().unwrap_or_default(), NOT_THAT_NAME).await?;
    must_be_mine(&db, bot, me).await?;
    changes.set("displayName", name);
    let changed = db.all(&CHANGE, [(&bot, Type::INT8), (&changes.columns(), Type::JSONB), (&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    ok_with("bot", as_people(&db, changed).await?.first().ok_or_else(|| not_found("Bot"))?)
}

const OWNS_A_SERVER: Query = Query { name: "does the bot own a server", sql: "SELECT 1 FROM guilds WHERE owner_id = $1 LIMIT 1" };

/// What it wrote stays.
const REMOVE: Query = Query { name: "remove a bot", sql: "DELETE FROM users WHERE id = $1" };

async fn remove(cx: &Cx, me: Id) -> Answer {
    let bot = cx.path_id("id")?;
    let db = cx.db.connection().await?;
    must_be_mine(&db, bot, me).await?;
    if db.any(&OWNS_A_SERVER, [(&bot, Type::INT8)]).await? {
        return Err(bad_request("This bot owns a server. Transfer or delete that server first."));
    }
    // It may have written a million messages, and each is told. On a connection
    // of its own: everybody shares the others.
    let tx = cx.db.begin().await?;
    tx.run_long(&REMOVE, [(&bot, Type::INT8)]).await?;
    tx.commit().await?;
    just_ok()
}

const RENEW_TOKEN: Query = Query { name: "renew the token of a bot", sql: "UPDATE users SET bot_token_hash = $2, updated_at = $3 WHERE id = $1" };

/// The old one is worth nothing from then on.
async fn renew_token(cx: &Cx, me: Id) -> Answer {
    let bot = cx.path_id("id")?;
    let db = cx.db.connection().await?;
    must_be_mine(&db, bot, me).await?;
    let (token, hash) = new_token();
    db.run(&RENEW_TOKEN, [(&bot, Type::INT8), (&hash, Type::TEXT), (&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    ok_with("token", &token)
}

// ── Commands ────────────────────────────────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Command { id: Id, bot_id: Id, guild_id: Option<Id>, name: String, description: String, created_at: Millis }
}

const COMMANDS: Query = Query {
    name: "commands of a bot",
    sql: "SELECT id, bot_id, guild_id, name, description, created_at FROM bot_commands WHERE bot_id = $1 ORDER BY id",
};

async fn commands(cx: &Cx, me: Id) -> Answer {
    let bot = cx.path_id("id")?;
    let db = cx.db.connection().await?;
    must_be_mine(&db, bot, me).await?;
    let commands: Vec<Command> = db.all(&COMMANDS, [(&bot, Type::INT8)]).await?;
    ok_with("commands", &commands)
}

/// Of one bot.
const MOST_COMMANDS: usize = 50;

row! {
    struct Room { server: bool, commands: i64 }
}

const ROOM: Query = Query {
    name: "room for a command",
    sql: "
SELECT $2::int8 IS NULL OR EXISTS (SELECT 1 FROM guilds WHERE id = $2) AS server,
  (SELECT count(*) FROM bot_commands WHERE bot_id = $1) AS commands",
};

const ADD_COMMAND: Query = Query {
    name: "add a command",
    sql: "
INSERT INTO bot_commands (id, bot_id, guild_id, name, description) VALUES ($1, $2, $3, $4, $5)
ON CONFLICT DO NOTHING RETURNING id, bot_id, guild_id, name, description, created_at",
};

/// For one server, or for all in which the bot is.
async fn add_command(cx: &Cx, me: Id) -> Answer {
    let bot = cx.path_id("id")?;
    let mut body = cx.body().await?;
    let name = body.must("name", trimmed(1..=32));
    let description = body.must("description", trimmed(1..=200));
    let guild = body.maybe_id("guildId");
    body.done()?;

    let db = cx.db.connection().await?;
    must_be_mine(&db, bot, me).await?;
    let name = name.to_lowercase();
    if !name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-') {
        return Err(bad_request("Command name must be 1-32 chars: lowercase letters, digits, - or _."));
    }
    if js::len16(&description) > 200 {
        return Err(bad_request("Description must be 1-200 characters."));
    }
    let tx = cx.db.begin().await?;
    lock(&tx, "bot-commands", bot).await?;
    let room: Option<Room> = tx.one(&ROOM, [(&bot, Type::INT8), (&guild, Type::INT8)]).await?;
    match room {
        Some(Room { server: false, .. }) => return Err(not_found("Guild")),
        Some(Room { commands, .. }) if commands as usize >= MOST_COMMANDS => return Err(bad_request("A bot can have at most 50 commands.")),
        _ => {}
    }
    let command = [
        (&cx.ids.next() as _, Type::INT8),
        (&bot as _, Type::INT8),
        (&guild as _, Type::INT8),
        (&name as _, Type::TEXT),
        (&description as _, Type::TEXT),
    ];
    let command: Option<Command> = tx.one(&ADD_COMMAND, command).await?;
    let command = command.ok_or_else(|| bad_request("A command with that name already exists in this scope."))?;
    tx.commit().await?;
    created(&With("command", &command))
}

row! {
    struct Of { bot_id: Id }
}

const BOT_OF: Query = Query { name: "bot of a command", sql: "SELECT bot_id FROM bot_commands WHERE id = $1" };
const REMOVE_COMMAND: Query = Query { name: "remove a command", sql: "DELETE FROM bot_commands WHERE id = $1" };

/// Whatever bot the path names: the command knows whose it is.
async fn remove_command(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (_, command) = (path.id("id"), path.id("commandId"));
    path.done()?;
    let db = cx.db.connection().await?;
    let Of { bot_id } = db.one(&BOT_OF, [(&command, Type::INT8)]).await?.ok_or_else(|| not_found("Command"))?;
    must_be_mine(&db, bot_id, me).await?;
    db.run(&REMOVE_COMMAND, [(&command, Type::INT8)]).await?;
    just_ok()
}
