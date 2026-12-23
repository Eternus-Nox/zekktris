//! What those see who keep order in a server (apps/api/src/routes/guilds.ts).

use crate::lists::distinct;
use crate::people::{PublicUser, people};
use crate::refusal::Refusal;
use crate::request::{Answer, Cx, ok, ok_with};
use crate::rights::{
    ADMINISTRATOR, BAN_MEMBERS, KICK_MEMBERS, MANAGE_GUILD, MANAGE_MESSAGES, MANAGE_ROLES, MODERATE_MEMBERS, Permission, READ_MESSAGE_HISTORY,
    VIEW_AUDIT_LOG, in_server, view,
};
use crate::routes::{Route, routes};
use crate::signin::person;
use serde::Serialize;
use std::sync::Arc;
use tokio::try_join;
use zk_core::db::{Connection, Json, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

pub const ROUTES: &[Route] = routes![
    GET "/api/v1/guilds/:guildId/bans" => person(bans),
    GET "/api/v1/guilds/:guildId/audit-log" => person(audit_log),
    GET "/api/v1/guilds/:guildId/audit-log/export" => person(whole_audit_log),
    GET "/api/v1/guilds/:guildId/automod-rules" => person(automod_rules),
    GET "/api/v1/guilds/:guildId/reaction-roles" => person(reaction_roles),
    GET "/api/v1/guilds/:guildId/reports" => person(reports),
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
/// Of changes. One entry can hold all the patterns of an AutoMod rule, and
/// 10,000 of those would fill the memory.
const MOST_BYTES: i64 = 32 << 20;
/// Or the newest of them, as many as that allows.
const ALL_ENTRIES: Query = Query {
    name: "whole audit log",
    sql: entries_of!(
        "AND id >= (
  SELECT min(id) FROM (
    SELECT id, sum(octet_length(changes::text)) OVER (ORDER BY id DESC) AS size
    FROM audit_log_entries WHERE guild_id = $1 ORDER BY id DESC LIMIT $2
  ) log WHERE coalesce(size, 0) <= $3
) ORDER BY id"
    ),
};
const EARLIER: Query =
    Query { name: "earlier entries", sql: "SELECT 1 FROM audit_log_entries WHERE guild_id = $1 AND id < $2 ORDER BY id DESC LIMIT 1" };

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
    let (_, guild_id) = server_for(cx, me, &[VIEW_AUDIT_LOG]).await?;
    let db = cx.searches.connection().await?;
    let stored: Vec<StoredEntry> = db.all(&ALL_ENTRIES, [(&guild_id, Type::INT8), (&MOST_ENTRIES, Type::INT8), (&MOST_BYTES, Type::INT8)]).await?;
    let first = stored.first().map_or(Id(i64::MAX), |e| e.id);
    let truncated = !db.rows(&EARLIER, &[(&guild_id, Type::INT8), (&first, Type::INT8)]).await?.is_empty();
    ok(&WholeLog { exported_at: Millis::now(), guild_id, truncated, entries: entries(&db, guild_id, me, stored).await? })
}

// ── Rules, and roles for a reaction ─────────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct AutomodRule {
        id: Id,
        guild_id: Id,
        name: String,
        rule_type: String,
        enabled: bool,
        patterns: Json,
        threshold: Option<i32>,
        window_seconds: Option<i32>,
        action: String,
        timeout_seconds: Option<i32>,
        exempt_role_ids: Json,
        exempt_channel_ids: Json,
        created_at: Millis,
        updated_at: Millis,
    }
}

const AUTOMOD_RULES: Query = Query {
    name: "automod rules",
    sql: "
SELECT id, guild_id, name, rule_type, enabled, patterns, threshold, window_seconds, action, timeout_seconds, exempt_role_ids, exempt_channel_ids,
  created_at, updated_at
FROM automod_rules WHERE guild_id = $1 ORDER BY id",
};

async fn automod_rules(cx: &Cx, me: Id) -> Answer {
    let (db, guild) = server_for(cx, me, &[MANAGE_GUILD]).await?;
    let rules: Vec<AutomodRule> = db.all(&AUTOMOD_RULES, [(&guild, Type::INT8)]).await?;
    ok_with("rules", &rules)
}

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

// ── Reports ─────────────────────────────────────────────────────────────────

/// Whoever may do one of these is a moderator.
const MODERATORS: &[Permission] = &[MANAGE_MESSAGES, KICK_MEMBERS, BAN_MEMBERS, MODERATE_MEMBERS, MANAGE_GUILD];

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct StoredReport {
        id: Id,
        guild_id: Id,
        #[serde(skip)]
        reporter_id: Option<Id>,
        target_type: String,
        #[serde(skip)]
        target_user_id: Option<Id>,
        message_id: Option<Id>,
        channel_id: Option<Id>,
        message_content: Option<String>,
        reason: String,
        details: Option<String>,
        status: String,
        handled_by_id: Option<Id>,
        handled_at: Option<Millis>,
        resolution_note: Option<String>,
        created_at: Millis,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    #[serde(flatten)]
    stored: StoredReport,
    reporter: Option<Arc<PublicUser>>,
    target_user: Option<Arc<PublicUser>>,
}

/// Nobody is shown those about themselves, or who filed them.
const REPORTS: Query = Query {
    name: "reports",
    sql: "
SELECT id, guild_id, reporter_id, target_type, target_user_id, message_id, channel_id, message_content, reason, details, status, handled_by_id,
  handled_at, resolution_note, created_at
FROM reports
WHERE guild_id = $1 AND ($2 = 'all' OR status = $2) AND ($3::text IS NULL OR target_type = $3) AND id < $4
  AND target_user_id IS DISTINCT FROM $6
ORDER BY id DESC LIMIT $5",
};

row! {
    struct Open { reports: i64 }
}

const OPEN: Query = Query {
    name: "open reports",
    sql: "SELECT count(*) AS reports FROM reports WHERE guild_id = $1 AND status = 'open' AND target_user_id IS DISTINCT FROM $2",
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Reports {
    reports: Vec<Report>,
    open_count: i64,
}

async fn reports(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let mut query = cx.query();
    let status = query.maybe_one_of("status", &["open", "resolved", "dismissed", "all"]).unwrap_or("open");
    let about = query.maybe_one_of("targetType", &["message", "user"]);
    let before = query.maybe_id("before").unwrap_or(Id(i64::MAX));
    let limit = query.maybe_number("limit", 1..=100).unwrap_or(50);
    query.done()?;

    let (db, _) = server_for(cx, me, MODERATORS).await?;
    let which = [(&guild as _, Type::INT8), (&status as _, Type::TEXT), (&about as _, Type::TEXT), (&before as _, Type::INT8), (&limit as _, Type::INT8), (&me as _, Type::INT8)];
    let (stored, open) = try_join!(db.all(&REPORTS, which), db.one(&OPEN, [(&guild, Type::INT8), (&me, Type::INT8)]))?;
    let (mut stored, open): (Vec<StoredReport>, Option<Open>) = (stored, open);
    if stored.iter().any(|r| r.message_content.is_some()) {
        let reads = reader(&db, guild, me).await?;
        for report in &mut stored {
            report.message_content.take_if(|_| !reads(report.channel_id));
        }
    }
    let people = people(&db, &distinct(stored.iter().flat_map(|r| [r.reporter_id, r.target_user_id]))).await?;
    let person = |id: Option<Id>| id.and_then(|id| people.get(&id).cloned());
    let reports = stored.into_iter().map(|stored| Report { reporter: person(stored.reporter_id), target_user: person(stored.target_user_id), stored }).collect();
    ok(&Reports { reports, open_count: open.map_or(0, |o| o.reports) })
}

#[cfg(test)]
mod tests {
    use super::*;
    use zk_core::db::{Db, for_tests};

    #[tokio::test]
    async fn of_a_log_that_would_fill_the_memory_there_are_the_newest() {
        let Some(config) = for_tests() else { return };
        let db = Db::start(&config, 1).connection().await.unwrap();
        let run = async |sql| db.rows(&Query { name: "test", sql }, &[]).await.unwrap();
        run("CREATE TEMP TABLE audit_log_entries (LIKE public.audit_log_entries INCLUDING DEFAULTS INCLUDING INDEXES)").await;
        run(r#"INSERT INTO audit_log_entries (id, guild_id, action, target_type, changes)
SELECT n, 1, 'a', 'guild', CASE WHEN n < 4 THEN jsonb_build_object('text', repeat('x', 88)) END FROM generate_series(1, 4) n"#).await;
        // {"text": "xxx"} is 100 letters, and the last has none.
        for (entries, bytes, first) in [(4i64, 300i64, 1), (3, 300, 2), (4, 299, 2), (4, 99, 4)] {
            let found: Vec<StoredEntry> = db.all(&ALL_ENTRIES, [(&1i64, Type::INT8), (&entries, Type::INT8), (&bytes, Type::INT8)]).await.unwrap();
            assert_eq!(found.iter().map(|e| e.id.0).collect::<Vec<_>>(), (first..=4).collect::<Vec<_>>(), "{entries} {bytes}");
            let earlier = db.rows(&EARLIER, &[(&1i64, Type::INT8), (&first, Type::INT8)]).await.unwrap();
            assert_eq!(earlier.is_empty(), first == 1);
        }
    }
}
