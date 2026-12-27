//! Servers, who is in them and what they have (apps/api/src/routes/guilds.ts,
//! emojis.ts, stickers.ts, discovery.ts).

mod backup;
mod changes;
mod commands;
mod discovery;
mod emojis;
pub mod joining;
pub mod members;
mod newcomers;
mod removing;
mod roles;
mod stickers;

use crate::refusal::{Refusal, not_found};
use crate::request::{Answer, Cx, ok_with};
use crate::rights::must_belong;
use crate::routes::{Route, routes};
use crate::servers::{self, Server, members_of, of_server, with_people};
use crate::signin::person;
use zk_core::db::{Query, Type};
use zk_core::id::Id;

pub const ROUTES: &[Route] = routes![
    GET "/api/v1/guilds" => person(mine),
    POST "/api/v1/guilds" => person(changes::create),
    POST "/api/v1/guilds/import" => person(backup::restore),
    GET "/api/v1/guilds/:guildId/export" => person(backup::export),
    GET "/api/v1/guilds/:guildId" => person(show),
    PATCH "/api/v1/guilds/:guildId" => person(changes::change),
    DELETE "/api/v1/guilds/:guildId" => person(removing::remove),
    POST "/api/v1/guilds/:guildId/icon" => person(changes::icon),
    POST "/api/v1/guilds/:guildId/banner" => person(changes::banner),
    POST "/api/v1/guilds/:guildId/transfer" => person(changes::hand_over),
    POST "/api/v1/guilds/:guildId/leave" => person(joining::leave),
    POST "/api/v1/guilds/:guildId/bots" => person(joining::bring_a_bot),
    GET "/api/v1/guilds/:guildId/members" => person(list),
    GET "/api/v1/guilds/:guildId/members/:userId" => person(member),
    PATCH "/api/v1/guilds/:guildId/members/:userId" => person(members::change),
    DELETE "/api/v1/guilds/:guildId/members/:userId" => person(members::kick),
    PUT "/api/v1/guilds/:guildId/members/@me/roles/:roleId" => person(members::take_for_oneself),
    DELETE "/api/v1/guilds/:guildId/members/@me/roles/:roleId" => person(members::give_back),
    GET "/api/v1/guilds/:guildId/roles" => person(roles::all),
    POST "/api/v1/guilds/:guildId/roles" => person(roles::create),
    PATCH "/api/v1/guilds/:guildId/roles" => person(roles::reorder),
    PATCH "/api/v1/guilds/:guildId/roles/:roleId" => person(roles::change),
    DELETE "/api/v1/guilds/:guildId/roles/:roleId" => person(roles::remove),
    GET "/api/v1/guilds/:guildId/self-assignable-roles" => person(roles::self_assignable),
    GET "/api/v1/guilds/:guildId/commands" => person(commands::all),
    POST "/api/v1/guilds/:guildId/commands/invoke" => person(commands::give),
    GET "/api/v1/guilds/:guildId/emojis" => person(emojis::all),
    POST "/api/v1/guilds/:guildId/emojis" => person(emojis::add),
    PATCH "/api/v1/guilds/:guildId/emojis/:emojiId" => person(emojis::rename),
    DELETE "/api/v1/guilds/:guildId/emojis/:emojiId" => person(emojis::remove),
    GET "/api/v1/guilds/:guildId/stickers" => person(stickers::all),
    POST "/api/v1/guilds/:guildId/stickers" => person(stickers::add),
    PATCH "/api/v1/guilds/:guildId/stickers/:stickerId" => person(stickers::change),
    DELETE "/api/v1/guilds/:guildId/stickers/:stickerId" => person(stickers::remove),
    GET "/api/v1/guilds/:guildId/onboarding/stats" => person(newcomers::how_many),
    POST "/api/v1/guilds/:guildId/onboarding/acknowledge" => person(newcomers::agree),
    GET "/api/v1/discovery" => person(discovery::find),
    PATCH "/api/v1/guilds/:guildId/discovery" => person(discovery::open),
    POST "/api/v1/guilds/:guildId/discovery/join" => person(joining::without_invite),
];

// ── Servers ─────────────────────────────────────────────────────────────────

macro_rules! servers_of {
    ($rest:literal) => {
        concat!(
            "SELECT ",
            of_server!(),
            " FROM guild_members member JOIN guilds g ON g.id = member.guild_id WHERE member.user_id = $1 AND g.deleted_at IS NULL ",
            $rest
        )
    };
}

const MINE: Query = Query { name: "servers of a person", sql: servers_of!("ORDER BY member.joined_at, g.id") };

async fn mine(cx: &Cx, me: Id) -> Answer {
    let servers: Vec<Server> = cx.db.all(&MINE, [(&me, Type::INT8)]).await?;
    ok_with("guilds", &servers)
}

const SERVER: Query = Query { name: "server", sql: servers_of!("AND g.id = $2") };

async fn show(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let servers: Vec<Server> = cx.db.all(&SERVER, [(&me, Type::INT8), (&guild, Type::INT8)]).await?;
    ok_with("guild", servers.first().ok_or_else(|| not_found("Guild"))?)
}

// ── Members ─────────────────────────────────────────────────────────────────

/// Without those who were banned from the whole site: they are still in it, but
/// not to be seen.
const MEMBERS: Query = Query {
    name: "members",
    sql: members_of!("member.user_id > $2 AND u.banned_at IS NULL AND u.deleted_at IS NULL ORDER BY member.user_id LIMIT $3"),
};

async fn list(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let mut query = cx.query();
    let limit = query.maybe_number("limit", 1..=1000).unwrap_or(50);
    let after = query.maybe_id("after").unwrap_or(Id(0));
    query.done()?;

    let db = cx.db.connection().await?;
    must_belong(&db, guild, me).await?;
    let stored = db.all(&MEMBERS, [(&guild, Type::INT8), (&after, Type::INT8), (&limit, Type::INT8)]).await?;
    ok_with("members", &with_people(&db, stored).await?)
}

async fn member(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (guild, user) = (path.id("guildId"), path.id("userId"));
    path.done()?;

    let db = cx.db.connection().await?;
    must_belong(&db, guild, me).await?;
    ok_with("member", &servers::member(&db, guild, user).await?.ok_or_else(|| not_found("Member"))?)
}

// ── What a server has ───────────────────────────────────────────────────────

/// What everyone in the server in the path may see.
async fn for_members<R: zk_core::db::FromRow>(cx: &Cx, me: Id, query: &Query) -> Result<Vec<R>, Refusal> {
    let guild = cx.path_id("guildId")?;
    let db = cx.db.connection().await?;
    must_belong(&db, guild, me).await?;
    Ok(db.all(query, [(&guild, Type::INT8)]).await?)
}
