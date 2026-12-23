//! Bots, for whoever made them (apps/api/src/routes/users.ts).

use crate::people::{PublicUser, people};
use crate::refusal::{forbidden, not_found};
use crate::request::{Answer, Cx, ok_with};
use crate::routes::{Route, routes};
use crate::signin::person;
use serde::Serialize;
use std::sync::Arc;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

pub const ROUTES: &[Route] = routes![
    GET "/api/v1/users/@me/bots" => person(mine),
    GET "/api/v1/users/@me/bots/:id/commands" => person(commands),
];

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

const BOTS: Query = Query { name: "bots", sql: "SELECT id, bot_owner_id, bot_event_url FROM users WHERE bot_owner_id = $1 AND is_bot ORDER BY id" };

async fn mine(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    struct Bot {
        #[serde(flatten)]
        user: Arc<PublicUser>,
        #[serde(flatten)]
        own: OwnBot,
    }
    let db = cx.db.connection().await?;
    let own: Vec<OwnBot> = db.all(&BOTS, [(&me, Type::INT8)]).await?;
    let people = people(&db, &own.iter().map(|b| b.id).collect::<Vec<_>>()).await?;
    ok_with("bots", &own.into_iter().filter_map(|own| Some(Bot { user: people.get(&own.id)?.clone(), own })).collect::<Vec<_>>())
}

row! {
    struct Owned { mine: bool }
}

const OWNED: Query = Query { name: "whose bot", sql: "SELECT coalesce(bot_owner_id = $2, false) AS mine FROM users WHERE id = $1 AND is_bot" };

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
    let owned: Option<Owned> = db.one(&OWNED, [(&bot, Type::INT8), (&me, Type::INT8)]).await?;
    if !owned.ok_or_else(|| not_found("Bot"))?.mine {
        return Err(forbidden("You do not own this bot."));
    }
    let commands: Vec<Command> = db.all(&COMMANDS, [(&bot, Type::INT8)]).await?;
    ok_with("commands", &commands)
}
