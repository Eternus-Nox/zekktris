//! Bots, for whoever made them (apps/api/src/routes/users.ts, services/
//! bots.ts).

use crate::app::App;
use crate::changes::Changes;
use crate::files;
use crate::locks::lock;
use crate::names::{about, display_name, username};
use crate::people::{PublicUser, people, profile_changed};
use crate::refusal::{Refusal, bad_request, forbidden, internal, not_found};
use crate::request::{Answer, Cx, With, created, just_ok, ok, ok_with};
use crate::routes::{Route, routes};
use crate::rules::{is_https, or_null, trimmed, uploaded, url};
use crate::signin::person;
use crate::spots::AVATAR;
use crate::store::Stored;
use crate::words::must_be_decent;
use serde::Serialize;
use sha2::{Digest as _, Sha256};
use std::sync::Arc;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::{hex, js, random, row};

pub static ROUTES: &[Route] = routes![
    GET "/api/v1/users/@me/bots" => person(mine),
    POST "/api/v1/users/@me/bots" => person(make),
    PATCH "/api/v1/users/@me/bots/:id" => person(change),
    DELETE "/api/v1/users/@me/bots/:id" => person(remove),
    POST "/api/v1/users/@me/bots/:id/avatar" => person(show),
    POST "/api/v1/users/@me/bots/:id/token" => person(renew_token),
    PUT "/api/v1/users/@me/bots/:id/event-config" => person(say_where_events_go),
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
    if belongs_to(db, bot, me).await?.ok_or_else(|| not_found("Bot"))? { Ok(()) } else { Err(forbidden(NOT_YOURS)) }
}

const NOT_YOURS: &str = "You do not own this bot.";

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

    must_be_decent(&cx.db.connection().await?, name.as_deref().unwrap_or_default(), NOT_THAT_NAME).await?;
    changes.set("displayName", name);
    save(cx, me, bot, &changes, None).await
}

/// Its picture, as somebody's own.
async fn show(cx: &Cx, me: Id) -> Answer {
    let bot = cx.path_id("id")?;
    // Before any work goes into the picture.
    must_be_mine(&cx.db.connection().await?, bot, me).await?;
    let picture = cx.spot_picture(me, &AVATAR, "Avatar").await?;
    let mut changes = Changes::default();
    changes.set("avatarUrl", Some(&picture.address));
    save(cx, me, bot, &changes, Some(picture)).await
}

row! {
    struct Before { mine: bool, avatar_url: Option<String> }
}

const HOLD: Query = Query {
    name: "hold a bot",
    sql: "SELECT coalesce(bot_owner_id = $2, false) AS mine, avatar_url FROM users WHERE id = $1 AND is_bot FOR NO KEY UPDATE",
};

/// Everyone who may have it on their screen is told. `picture`: the new one.
async fn save(cx: &Cx, me: Id, bot: Id, changes: &Changes, picture: Option<Stored>) -> Answer {
    let tx = cx.db.begin().await?;
    let before: Before = tx.one(&HOLD, [(&bot, Type::INT8), (&me, Type::INT8)]).await?.ok_or_else(|| not_found("Bot"))?;
    if !before.mine {
        return Err(forbidden(NOT_YOURS));
    }
    let changed = tx.all(&CHANGE, [(&bot, Type::INT8), (&changes.columns(), Type::JSONB), (&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    if let Some(picture) = picture {
        picture.stays();
    }
    tx.commit().await?;
    files::replaced(&cx.app(), changes, [("avatarUrl", before.avatar_url)]);

    let db = cx.db.connection().await?;
    profile_changed(cx, &db, bot).await?;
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

// ── Events ──────────────────────────────────────────────────────────────────

/// Where the bot hears what happens. By the secret it sees that this server
/// says it; whoever made the bot is shown that each time.
async fn say_where_events_go(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Events {
        event_url: Option<String>,
        secret: Option<String>,
    }
    let bot = cx.path_id("id")?;
    let mut body = cx.body().await?;
    let event_url = body.must("url", or_null(url));
    body.done()?;
    let secret = send_events_to(cx, me, bot, event_url.as_deref()).await?;
    ok(&Events { event_url, secret })
}

row! {
    struct Kept { secret: Option<String> }
}

/// Held: two at once would each make up a secret, and one of them would be wrong.
const SECRET: Query = Query { name: "secret of a bot", sql: "SELECT bot_event_secret AS secret FROM users WHERE id = $1 FOR NO KEY UPDATE" };

const SEND_EVENTS_TO: Query = Query {
    name: "where the events of a bot go",
    sql: "UPDATE users SET bot_event_url = $2, bot_event_secret = $3, updated_at = $4 WHERE id = $1",
};

/// The secret stays the same for as long as there is an address.
async fn send_events_to(app: &App, me: Id, bot: Id, url: Option<&str>) -> Result<Option<String>, Refusal> {
    let tx = app.db.begin().await?;
    must_be_mine(&tx, bot, me).await?;
    if !url.is_none_or(is_https) {
        return Err(bad_request("Callback URL must be https://"));
    }
    let Kept { secret } = tx.one(&SECRET, [(&bot, Type::INT8)]).await?.ok_or_else(|| not_found("Bot"))?;
    let secret = match secret.filter(|_| url.is_some()) {
        Some(sealed) => Some(app.sealed.open(&sealed).ok_or_else(|| internal("the key of a secret is lost"))?),
        None => url.map(|_| format!("zkbsec_{}", hex::of(&random::bytes::<24>()))),
    };
    let sealed = secret.as_deref().map(|secret| app.sealed.seal(secret));
    let change = [(&bot as _, Type::INT8), (&url as _, Type::TEXT), (&sealed as _, Type::TEXT), (&Millis::now() as _, Type::TIMESTAMPTZ)];
    tx.run(&SEND_EVENTS_TO, change).await?;
    tx.commit().await?;
    Ok(secret)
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

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::join;
    use zk_app::scene::Scene;

    const GONE: [&str; 1] = ["DELETE FROM users WHERE id IN (7501, 7502)"];
    const THERE: [&str; 2] = [
        "INSERT INTO users (id, email, username, display_name, password_hash) SELECT n, n || '@x', 'u' || n, 'u', 'x' FROM unnest('{7501,7502}'::int8[]) n",
        "UPDATE users SET is_bot = true, bot_owner_id = 7501 WHERE id = 7502",
    ];
    const BOT: Id = Id(7502);

    #[tokio::test]
    async fn a_secret_is_made_once_and_never_replaced() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let set = async || send_events_to(&scene.app, Id(7501), BOT, Some("https://example.test/")).await;
        let kept = async || {
            let kept: Kept = scene.other.one(&SECRET, [(&BOT, Type::INT8)]).await.unwrap().unwrap();
            kept.secret
        };
        // Two at once, while the bot itself is being changed.
        let (one, two) = scene.meanwhile(&["UPDATE users SET bio = 'x' WHERE id = 7502"], async { join!(set(), set()) }).await;
        let one = one.unwrap();
        assert!(one.is_some());
        assert_eq!((&one, &one), (&two.unwrap(), &kept().await));
        // The bot knows it: without the key to it, it isn't replaced by another.
        scene.run(&["UPDATE users SET bot_event_secret = 'enc:v1:a:b:c' WHERE id = 7502"]).await;
        assert_eq!(set().await.unwrap_err().status, 500);
        assert_eq!(kept().await.as_deref(), Some("enc:v1:a:b:c"));
        scene.ends().await;
    }
}
