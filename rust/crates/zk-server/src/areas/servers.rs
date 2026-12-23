//! Servers, who is in them and what they have (apps/api/src/routes/guilds.ts,
//! emojis.ts, stickers.ts, discovery.ts).

use crate::people::{PublicUser, people};
use crate::refusal::{Refusal, not_found, too_often};
use crate::request::{Answer, Cx, ok, ok_with};
use crate::rights::{MANAGE_GUILD, in_server, must_belong};
use crate::routes::{Route, routes};
use crate::signin::person;
use serde::Serialize;
use std::sync::Arc;
use std::time::Duration;
use tokio::try_join;
use zk_core::db::{Connection, Millis, Query, Type, literal};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::{js, row};

pub const ROUTES: &[Route] = routes![
    GET "/api/v1/guilds" => person(mine),
    GET "/api/v1/guilds/:guildId" => person(show),
    GET "/api/v1/guilds/:guildId/members" => person(members),
    GET "/api/v1/guilds/:guildId/members/:userId" => person(member),
    GET "/api/v1/guilds/:guildId/roles" => person(roles),
    GET "/api/v1/guilds/:guildId/self-assignable-roles" => person(self_assignable_roles),
    GET "/api/v1/guilds/:guildId/emojis" => person(emojis),
    GET "/api/v1/guilds/:guildId/stickers" => person(stickers),
    GET "/api/v1/guilds/:guildId/commands" => person(commands),
    GET "/api/v1/guilds/:guildId/onboarding/stats" => person(newcomers),
    GET "/api/v1/discovery" => person(discovery),
];

// ── Servers ─────────────────────────────────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Server {
        id: Id,
        name: String,
        description: Option<String>,
        icon_url: Option<String>,
        banner_url: Option<String>,
        owner_id: Id,
        system_channel_id: Option<Id>,
        vanity_url_code: Option<String>,
        discoverable: bool,
        discovery_description: Option<String>,
        discovery_category: Option<String>,
        afk_channel_id: Option<Id>,
        afk_timeout_seconds: i32,
        welcome_channel_id: Option<Id>,
        welcome_message_enabled: bool,
        welcome_message_template: Option<String>,
        rules_content: Option<String>,
        rules_updated_at: Option<Millis>,
        min_account_age_minutes: i32,
        require_verified_email: bool,
        raid_mode_enabled: bool,
        join_rate_limit_count: Option<i32>,
        join_rate_limit_seconds: Option<i32>,
        created_at: Millis,
        updated_at: Millis,
    }
}

macro_rules! servers_of {
    ($rest:literal) => {
        concat!(
            "
SELECT g.id, g.name, g.description, g.icon_url, g.banner_url, g.owner_id, g.system_channel_id, g.vanity_url_code, g.discoverable,
  g.discovery_description, g.discovery_category, g.afk_channel_id, g.afk_timeout_seconds, g.welcome_channel_id, g.welcome_message_enabled,
  g.welcome_message_template, g.rules_content, g.rules_updated_at, g.min_account_age_minutes, g.require_verified_email, g.raid_mode_enabled,
  g.join_rate_limit_count, g.join_rate_limit_seconds, g.created_at, g.updated_at
FROM guild_members member JOIN guilds g ON g.id = member.guild_id
WHERE member.user_id = $1 AND g.deleted_at IS NULL ",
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

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct StoredMember {
        guild_id: Id,
        user_id: Id,
        avatar_url: Option<String>,
        joined_at: Millis,
        role_ids: Vec<Id>,
        communication_disabled_until: Option<Millis>,
        membership_state: String,
        rules_acknowledged_at: Option<Millis>,
    }
}

#[derive(Serialize)]
struct Member {
    #[serde(flatten)]
    stored: StoredMember,
    user: Arc<PublicUser>,
}

async fn with_people(db: &Connection, stored: Vec<StoredMember>) -> Result<Vec<Member>, Refusal> {
    let ids: Vec<Id> = stored.iter().map(|m| m.user_id).collect();
    let people = people(db, &ids).await?;
    Ok(stored.into_iter().filter_map(|stored| Some(Member { user: people.get(&stored.user_id)?.clone(), stored })).collect())
}

macro_rules! members_of {
    ($rest:literal) => {
        concat!(
            "
SELECT member.guild_id, member.user_id, member.avatar_url, member.joined_at,
  ARRAY(SELECT role_id FROM member_roles WHERE guild_id = member.guild_id AND user_id = member.user_id ORDER BY role_id) AS role_ids,
  member.communication_disabled_until, member.membership_state, member.rules_acknowledged_at
FROM guild_members member JOIN users u ON u.id = member.user_id
WHERE member.guild_id = $1 AND ",
            $rest
        )
    };
}

/// Without those who were banned from the whole site: they are still in it, but
/// not to be seen.
const MEMBERS: Query = Query {
    name: "members",
    sql: members_of!("member.user_id > $2 AND u.banned_at IS NULL AND u.deleted_at IS NULL ORDER BY member.user_id LIMIT $3"),
};

async fn members(cx: &Cx, me: Id) -> Answer {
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

const ONE_MEMBER: Query = Query { name: "one member", sql: members_of!("member.user_id = $2") };

async fn member(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (guild, user) = (path.id("guildId"), path.id("userId"));
    path.done()?;

    let db = cx.db.connection().await?;
    must_belong(&db, guild, me).await?;
    let stored = db.all(&ONE_MEMBER, [(&guild, Type::INT8), (&user, Type::INT8)]).await?;
    ok_with("member", with_people(&db, stored).await?.first().ok_or_else(|| not_found("Member"))?)
}

row! {
    struct Newcomers { pending: i64, active: i64 }
}

const NEWCOMERS: Query = Query {
    name: "newcomers",
    sql: "
SELECT count(*) FILTER (WHERE membership_state = 'pending') AS pending, count(*) FILTER (WHERE membership_state = 'active') AS active
FROM guild_members WHERE guild_id = $1",
};

/// How many still have to agree to the rules, and how many have.
async fn newcomers(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let db = cx.db.connection().await?;
    in_server(&db, guild, me).await?.unwrap_or_default().must(MANAGE_GUILD)?;
    let counts: Option<Newcomers> = db.one(&NEWCOMERS, [(&guild, Type::INT8)]).await?;
    let (pending, active) = counts.map_or((0, 0), |c| (c.pending, c.active));
    ok(&serde_json::json!({ "pending": pending, "active": active }))
}

// ── What a server has ───────────────────────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Role {
        id: Id,
        guild_id: Id,
        name: String,
        color: i32,
        position: i32,
        permissions: String,
        hoist: bool,
        mentionable: bool,
        managed: bool,
        self_assignable: bool,
        description: Option<String>,
    }
}

macro_rules! roles_of {
    ($rest:literal) => {
        concat!(
            "SELECT id, guild_id, name, color, position, permissions::text AS permissions, hoist, mentionable, managed, self_assignable, description
FROM roles WHERE guild_id = $1 ",
            $rest
        )
    };
}

const ROLES: Query = Query { name: "roles", sql: roles_of!("ORDER BY position, id") };
const SELF_ASSIGNABLE: Query = Query { name: "self-assignable roles", sql: roles_of!("AND self_assignable ORDER BY position DESC, id") };

async fn roles(cx: &Cx, me: Id) -> Answer {
    let roles: Vec<Role> = for_members(cx, me, &ROLES).await?;
    ok_with("roles", &roles)
}

async fn self_assignable_roles(cx: &Cx, me: Id) -> Answer {
    let roles: Vec<Role> = for_members(cx, me, &SELF_ASSIGNABLE).await?;
    ok_with("roles", &roles)
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Emoji { id: Id, guild_id: Id, name: String, url: String, animated: bool, uploaded_by: Option<Id>, created_at: Millis }
}

const EMOJIS: Query = Query {
    name: "emojis",
    sql: "SELECT id, guild_id, name, url, animated, uploaded_by, created_at FROM guild_emojis WHERE guild_id = $1 ORDER BY id",
};

async fn emojis(cx: &Cx, me: Id) -> Answer {
    let emojis: Vec<Emoji> = for_members(cx, me, &EMOJIS).await?;
    ok_with("emojis", &emojis)
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Sticker {
        id: Id,
        guild_id: Id,
        name: String,
        description: Option<String>,
        url: String,
        animated: bool,
        uploaded_by: Option<Id>,
        created_at: Millis,
    }
}

const STICKERS: Query = Query {
    name: "stickers",
    sql: "SELECT id, guild_id, name, description, url, animated, uploaded_by, created_at FROM stickers WHERE guild_id = $1 ORDER BY id",
};

async fn stickers(cx: &Cx, me: Id) -> Answer {
    let stickers: Vec<Sticker> = for_members(cx, me, &STICKERS).await?;
    ok_with("stickers", &stickers)
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Command { id: Id, bot_id: Id, bot_name: String, name: String, description: String }
}

/// Of the bots in it that may act: neither they nor whoever they belong to is
/// banned or gone (apps/api/src/services/botOwner.ts).
const COMMANDS: Query = Query {
    name: "commands",
    sql: "
SELECT command.id, command.bot_id, bot.display_name AS bot_name, command.name, command.description
FROM bot_commands command
JOIN guild_members member ON member.user_id = command.bot_id AND member.guild_id = $1
JOIN users bot ON bot.id = command.bot_id
JOIN users owner ON owner.id = bot.bot_owner_id
WHERE (command.guild_id = $1 OR command.guild_id IS NULL) AND NOT owner.is_bot
  AND bot.deleted_at IS NULL AND (bot.banned_at IS NULL OR bot.banned_until <= now())
  AND owner.deleted_at IS NULL AND (owner.banned_at IS NULL OR owner.banned_until <= now())
ORDER BY command.id",
};

async fn commands(cx: &Cx, me: Id) -> Answer {
    let commands: Vec<Command> = for_members(cx, me, &COMMANDS).await?;
    ok_with("commands", &commands)
}

/// What everyone in the server in the path may see.
async fn for_members<R: zk_core::db::FromRow>(cx: &Cx, me: Id, query: &Query) -> Result<Vec<R>, Refusal> {
    let guild = cx.path_id("guildId")?;
    let db = cx.db.connection().await?;
    must_belong(&db, guild, me).await?;
    Ok(db.all(query, [(&guild, Type::INT8)]).await?)
}

// ── Servers to join ─────────────────────────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct OpenServer {
        id: Id,
        name: String,
        description: Option<String>,
        discovery_description: Option<String>,
        discovery_category: Option<String>,
        icon_url: Option<String>,
        banner_url: Option<String>,
        member_count: i32,
        vanity_url_code: Option<String>,
    }
}

row! {
    struct Count { n: i64 }
}

macro_rules! open_servers {
    ($select:literal, $rest:literal) => {
        concat!(
            "SELECT ",
            $select,
            " FROM guilds WHERE discoverable AND deleted_at IS NULL
  AND ($1::text IS NULL OR discovery_category = $1 OR $1 = 'Other' AND discovery_category IS NULL)
  AND ($2::text IS NULL OR name ILIKE $2 OR description ILIKE $2 OR discovery_description ILIKE $2) ",
            $rest
        )
    };
}

const OPEN_SERVERS: Query = Query {
    name: "discovery",
    sql: open_servers!(
        "id, name, description, discovery_description, discovery_category, icon_url, banner_url, member_count, vanity_url_code",
        "ORDER BY member_count DESC, id DESC LIMIT 24 OFFSET $3"
    ),
};
const HOW_MANY: Query = Query { name: "size of discovery", sql: open_servers!("count(*) AS n", "") };

const CATEGORIES: &[&str] =
    &["Gaming", "Music", "Entertainment", "Education", "Science & Technology", "Content Creator", "Anime & Manga", "Movies & TV", "Other"];

const LOOKS: Limit = Limit { name: "discovery-list", most: 120, within: Duration::from_secs(60) };

async fn discovery(cx: &Cx, me: Id) -> Answer {
    let mut query = cx.query();
    let words = query.maybe_text("q", 0..=usize::MAX);
    let category = query.maybe_text("category", 0..=usize::MAX);
    let offset = query.maybe_number("offset", 0..=i64::MAX).unwrap_or(0);
    query.done()?;
    LOOKS.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;

    // One that doesn't exist is no category at all.
    let category = category.as_deref().map(js::trim).filter(|c| CATEGORIES.contains(c));
    let words = words.as_deref().map(js::trim).map(|w| format!("%{}%", literal(w)));
    let db = cx.db.connection().await?;
    let (servers, total) = try_join!(
        db.all(&OPEN_SERVERS, [(&category, Type::TEXT), (&words, Type::TEXT), (&offset, Type::INT8)]),
        db.one(&HOW_MANY, [(&category, Type::TEXT), (&words, Type::TEXT)]),
    )?;
    let (servers, total): (Vec<OpenServer>, Option<Count>) = (servers, total);

    #[derive(Serialize)]
    struct Found {
        guilds: Vec<OpenServer>,
        total: i64,
    }
    ok(&Found { guilds: servers, total: total.map_or(0, |t| t.n) })
}
