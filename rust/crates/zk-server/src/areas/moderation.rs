//! For those who keep order in a server (apps/api/src/routes/guilds.ts).

mod automod;
mod reports;

use crate::lists::distinct;
use crate::people::{PublicUser, people};
use crate::refusal::Refusal;
use crate::request::{Answer, Cx, ok, ok_with};
use crate::rights::{ADMINISTRATOR, BAN_MEMBERS, MANAGE_ROLES, Permission, READ_MESSAGE_HISTORY, VIEW_AUDIT_LOG, in_server, view};
use crate::routes::{Route, routes};
use crate::signin::person;
use serde::Serialize;
use std::sync::Arc;
use zk_core::db::{Connection, Json, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

pub const ROUTES: &[Route] = routes![
    GET "/api/v1/guilds/:guildId/bans" => person(bans),
    GET "/api/v1/guilds/:guildId/audit-log" => person(audit_log),
    GET "/api/v1/guilds/:guildId/audit-log/export" => person(whole_audit_log),
    GET "/api/v1/guilds/:guildId/automod-rules" => person(automod::all),
    POST "/api/v1/guilds/:guildId/automod-rules" => person(automod::add),
    PATCH "/api/v1/guilds/:guildId/automod-rules/:ruleId" => person(automod::change),
    DELETE "/api/v1/guilds/:guildId/automod-rules/:ruleId" => person(automod::remove),
    GET "/api/v1/guilds/:guildId/reaction-roles" => person(reaction_roles),
    GET "/api/v1/guilds/:guildId/reports" => person(reports::all),
    POST "/api/v1/guilds/:guildId/reports" => person(reports::file),
];

/// What a message said is only for those who can read it where it was written,
/// also where it is quoted. Whether someone can, by the channel.
async fn reader(db: &Connection, guild: Id, me: Id) -> Result<impl Fn(Option<Id>) -> bool, Refusal> {
    let view = view(db, guild, me, Some(READ_MESSAGE_HISTORY)).await?;
    Ok(move |channel: Option<Id>| view.as_ref().is_some_and(|v| v.rights.may(ADMINISTRATOR) || channel.is_some_and(|c| v.channels.contains(&c))))
}

/// The server in the path, for someone who may do one of these things in it.
async fn server_for(cx: &Cx, me: Id, permissions: &[Permission]) -> Result<(Connection, Id), Refusal> {
    let guild = cx.path_id("guildId")?;
    let db = cx.db.connection().await?;
    in_server(&db, guild, me).await?.unwrap_or_default().must_any(permissions)?;
    Ok((db, guild))
}

// ── Bans ────────────────────────────────────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct StoredBan {
        guild_id: Id,
        #[serde(skip)]
        user_id: Id,
        moderator_id: Option<Id>,
        reason: Option<String>,
        created_at: Millis,
    }
}

#[derive(Serialize)]
struct Ban {
    #[serde(flatten)]
    stored: StoredBan,
    user: Arc<PublicUser>,
}

const BANS: Query = Query {
    name: "bans",
    sql: "SELECT guild_id, user_id, moderator_id, reason, created_at FROM bans WHERE guild_id = $1 ORDER BY user_id LIMIT 1000",
};

async fn bans(cx: &Cx, me: Id) -> Answer {
    let (db, guild) = server_for(cx, me, &[BAN_MEMBERS]).await?;
    let stored: Vec<StoredBan> = db.all(&BANS, [(&guild, Type::INT8)]).await?;
    let people = people(&db, &distinct(stored.iter().map(|b| Some(b.user_id)))).await?;
    let bans: Vec<Ban> = stored.into_iter().filter_map(|stored| Some(Ban { user: people.get(&stored.user_id)?.clone(), stored })).collect();
    ok_with("bans", &bans)
}

// ── The audit log ───────────────────────────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct StoredEntry {
        id: Id,
        guild_id: Id,
        #[serde(skip)]
        actor_id: Option<Id>,
        action: String,
        target_type: String,
        target_id: Option<Id>,
        changes: Option<Json>,
        reason: Option<String>,
        created_at: Millis,
        /// The changes without the message that AutoMod quotes in them, and
        /// where that was written.
        #[serde(skip)]
        unquoted: Option<Json>,
        #[serde(skip)]
        quoted_from: Option<Id>,
    }
}

#[derive(Serialize)]
struct Entry {
    #[serde(flatten)]
    stored: StoredEntry,
    actor: Option<Arc<PublicUser>>,
}

/// The entries as this reader may see them.
async fn entries(db: &Connection, guild: Id, me: Id, mut stored: Vec<StoredEntry>) -> Result<Vec<Entry>, Refusal> {
    if stored.iter().any(|e| e.unquoted.is_some()) {
        let reads = reader(db, guild, me).await?;
        for entry in stored.iter_mut().filter(|e| e.unquoted.is_some() && !reads(e.quoted_from)) {
            entry.changes = entry.unquoted.take();
        }
    }
    let people = people(db, &distinct(stored.iter().map(|e| e.actor_id))).await?;
    Ok(stored.into_iter().map(|stored| Entry { actor: stored.actor_id.and_then(|id| people.get(&id).cloned()), stored }).collect())
}

macro_rules! entries_of {
    ($rest:literal) => {
        concat!(
            "SELECT id, guild_id, actor_id, action, target_type::text AS target_type, target_id, changes, reason, created_at,
  CASE WHEN changes ? 'snippet' THEN changes - 'snippet' END AS unquoted,
  CASE WHEN changes ? 'snippet' THEN (changes ->> 'channelId')::int8 END AS quoted_from
FROM audit_log_entries WHERE guild_id = $1 ",
            $rest
        )
    };
}

const ENTRIES: Query = Query {
    name: "audit log",
    sql: entries_of!("AND id < $2 AND action LIKE $3 AND ($4::int8 IS NULL OR actor_id = $4) ORDER BY id DESC LIMIT $5"),
};

async fn audit_log(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let mut query = cx.query();
    let before = query.maybe_id("before").unwrap_or(Id(i64::MAX));
    let limit = query.maybe_number("limit", 1..=100).unwrap_or(50);
    let actions = format!("{}%", query.maybe_text("actionPrefix", 0..=50).unwrap_or_default());
    let actor = query.maybe_id("actorId");
    query.done()?;

    let (db, _) = server_for(cx, me, &[VIEW_AUDIT_LOG]).await?;
    let which = [(&guild as _, Type::INT8), (&before as _, Type::INT8), (&actions as _, Type::TEXT), (&actor as _, Type::INT8), (&limit as _, Type::INT8)];
    let stored = db.all(&ENTRIES, which).await?;
    ok_with("entries", &entries(&db, guild, me, stored).await?)
}

const MOST_ENTRIES: i64 = 10_000;
const ALL_ENTRIES: Query = Query { name: "whole audit log", sql: entries_of!("ORDER BY id LIMIT $2") };

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WholeLog {
    exported_at: Millis,
    guild_id: Id,
    truncated: bool,
    entries: Vec<Entry>,
}

/// To keep as a file: the oldest first.
async fn whole_audit_log(cx: &Cx, me: Id) -> Answer {
    let (db, guild_id) = server_for(cx, me, &[VIEW_AUDIT_LOG]).await?;
    let stored: Vec<StoredEntry> = db.all(&ALL_ENTRIES, [(&guild_id, Type::INT8), (&MOST_ENTRIES, Type::INT8)]).await?;
    let truncated = stored.len() as i64 >= MOST_ENTRIES;
    ok(&WholeLog { exported_at: Millis::now(), guild_id, truncated, entries: entries(&db, guild_id, me, stored).await? })
}

// ── Roles for a reaction ────────────────────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct ReactionRole { message_id: Id, emoji: String, channel_id: Id, role_id: Id }
}

const REACTION_ROLES: Query = Query {
    name: "reaction roles",
    sql: "SELECT message_id, emoji, channel_id, role_id FROM reaction_roles WHERE guild_id = $1 ORDER BY created_at, message_id, emoji",
};

async fn reaction_roles(cx: &Cx, me: Id) -> Answer {
    let (db, guild) = server_for(cx, me, &[MANAGE_ROLES]).await?;
    let items: Vec<ReactionRole> = db.all(&REACTION_ROLES, [(&guild, Type::INT8)]).await?;
    ok_with("items", &items)
}
