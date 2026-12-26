//! Rules by which the server itself stops messages (apps/api/src/services/
//! automod.ts).

use super::server_for;
use crate::audit::Deed;
use crate::changes::Changes;
use crate::locks::lock;
use crate::refusal::{Refusal, bad_request, not_found, too_often};
use crate::request::{Answer, Cx, With, created, just_ok, ok_with};
use crate::rights::{MANAGE_GUILD, in_server};
use crate::rules::{Fields, above_0, above_0_int, flag, id, list, one_of, or_null, text};
use serde::Serialize;
use serde_json::{Value, json};
use std::time::Duration;
use zk_core::db::{Json, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::row;

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Rule {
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

macro_rules! rules_from {
    ($before:literal, $after:literal) => {
        concat!(
            $before,
            " r.id, r.guild_id, r.name, r.rule_type, r.enabled, r.patterns, r.threshold, r.window_seconds, r.action, r.timeout_seconds,
  r.exempt_role_ids, r.exempt_channel_ids, r.created_at, r.updated_at ",
            $after
        )
    };
}

const ALL: Query = Query { name: "automod rules", sql: rules_from!("SELECT", "FROM automod_rules r WHERE guild_id = $1 ORDER BY id") };

pub async fn all(cx: &Cx, me: Id) -> Answer {
    let (db, guild) = server_for(cx, me, &[MANAGE_GUILD]).await?;
    let rules: Vec<Rule> = db.all(&ALL, [(&guild, Type::INT8)]).await?;
    ok_with("rules", &rules)
}

const KINDS: &[&str] = &["word_blocklist", "regex_pattern", "link_filter", "repeat_message", "mention_spam"];
const ACTIONS: &[&str] = &["block", "block_and_timeout", "log_only"];
const FOUR_WEEKS: i64 = 28 * 86_400;
/// In one server. Each message is held against all of them.
const MOST_RULES: i64 = 25;

const WRITES: Limit = Limit { name: "automod-rule-write", most: 20, within: Duration::from_secs(60) };

/// What rules have in common, new or not, as far as it was sent. Null takes a
/// number away.
fn sent(body: &mut Fields, changes: &mut Changes, is_new: bool) {
    let mut numbers = |body: &mut Fields, name| match is_new {
        true => changes.set(name, body.maybe(name, above_0_int)),
        false => changes.set(name, body.maybe(name, or_null(above_0_int))),
    };
    numbers(body, "threshold");
    numbers(body, "windowSeconds");
    changes.set("action", body.maybe("action", one_of(ACTIONS)));
    let seconds = above_0(FOUR_WEEKS);
    match is_new {
        true => changes.set("timeoutSeconds", body.maybe("timeoutSeconds", seconds)),
        false => changes.set("timeoutSeconds", body.maybe("timeoutSeconds", or_null(seconds))),
    }
    changes.set("exemptRoleIds", body.maybe("exemptRoleIds", list(50, id)));
    changes.set("exemptChannelIds", body.maybe("exemptChannelIds", list(50, id)));
}

row! {
    struct Room { rules: i64 }
}

const ROOM: Query = Query { name: "room for a rule", sql: "SELECT count(*) AS rules FROM automod_rules WHERE guild_id = $1" };
/// What wasn't sent is as the table has it for a new one.
const ADD: Query = Query {
    name: "add an automod rule",
    sql: rules_from!(
        "
INSERT INTO automod_rules AS r (id, guild_id, name, rule_type, patterns, threshold, window_seconds, action, timeout_seconds, exempt_role_ids, exempt_channel_ids)
SELECT $1, $2, name, rule_type, coalesce(patterns, '[]'), threshold, window_seconds, coalesce(action, 'block'), timeout_seconds,
  coalesce(exempt_role_ids, '[]'), coalesce(exempt_channel_ids, '[]')
FROM jsonb_populate_record(NULL::automod_rules, $3)
RETURNING",
        ""
    ),
};

pub async fn add(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let mut body = cx.body().await?;
    let mut rule = Changes::default();
    let name = body.text("name", 1..=100);
    let kind = body.must("ruleType", one_of(KINDS));
    rule.set("name", Some(&name));
    rule.set("ruleType", Some(kind));
    rule.set("patterns", body.maybe("patterns", list(100, text(1..=200))));
    sent(&mut body, &mut rule, true);
    body.done()?;

    WRITES.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    let db = cx.db.connection().await?;
    in_server(&db, guild, me).await?.unwrap_or_default().must(MANAGE_GUILD)?;
    if rule.get("action") == Some(&json!("block_and_timeout")) && !rule.has("timeoutSeconds") {
        return Err(bad_request("timeoutSeconds is required when action is block_and_timeout"));
    }
    if kind == "regex_pattern" {
        return Err(bad_request("Regex rules aren't available yet. Use a word blocklist or a link filter instead."));
    }

    let id = cx.ids.next();
    let tx = cx.db.begin().await?;
    // One after the other, or there would be more than there may be.
    lock(&tx, "automod-rules", guild).await?;
    let room: Option<Room> = tx.one(&ROOM, [(&guild, Type::INT8)]).await?;
    if room.is_some_and(|r| r.rules >= MOST_RULES) {
        return Err(bad_request("A server can have up to 25 automod rules. Delete one to add another."));
    }
    let added: Option<Rule> = tx.one(&ADD, [(&id, Type::INT8), (&guild, Type::INT8), (&rule.columns(), Type::JSONB)]).await?;
    let changes = json!({ "name": name, "ruleType": kind });
    Deed { guild, by: Some(me), what: "automod.rule_create", to: ("automod_rule", Some(id)), changes }.note(cx, &tx).await?;
    tx.commit().await?;
    created(&With("rule", &added))
}

const CHANGE: Query = Query {
    name: "change an automod rule",
    sql: rules_from!(
        "
UPDATE automod_rules r
SET (name, enabled, patterns, threshold, window_seconds, action, timeout_seconds, exempt_role_ids, exempt_channel_ids, updated_at) = (
  SELECT name, enabled, patterns, threshold, window_seconds, action, timeout_seconds, exempt_role_ids, exempt_channel_ids, $4::timestamptz
  FROM jsonb_populate_record(r, $3)
) WHERE id = $1 AND guild_id = $2 RETURNING",
        ""
    ),
};

pub async fn change(cx: &Cx, me: Id) -> Answer {
    let (guild, id) = rule_in_path(cx)?;
    let mut body = cx.body().await?;
    let mut changes = Changes::default();
    changes.set("name", body.maybe_text("name", 1..=100));
    changes.set("enabled", body.maybe("enabled", flag));
    changes.set("patterns", body.maybe("patterns", list(100, text(1..=200))));
    sent(&mut body, &mut changes, false);
    if body.nothing_given() {
        body.refuse("At least one field is required");
    }
    body.done()?;

    WRITES.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    let db = cx.db.connection().await?;
    in_server(&db, guild, me).await?.unwrap_or_default().must(MANAGE_GUILD)?;
    let tx = cx.db.begin().await?;
    let changed = [(&id as _, Type::INT8), (&guild as _, Type::INT8), (&changes.columns() as _, Type::JSONB), (&Millis::now() as _, Type::TIMESTAMPTZ)];
    let changed: Rule = tx.one(&CHANGE, changed).await?.ok_or_else(|| not_found("Automod rule"))?;
    changes.set("actorId", Some(me));
    Deed { guild, by: Some(me), what: "automod.rule_update", to: ("automod_rule", Some(id)), changes: changes.noted() }.note(cx, &tx).await?;
    tx.commit().await?;
    ok_with("rule", &changed)
}

const REMOVE: Query = Query { name: "remove an automod rule", sql: "DELETE FROM automod_rules WHERE id = $1 AND guild_id = $2 RETURNING 1" };

pub async fn remove(cx: &Cx, me: Id) -> Answer {
    let (guild, id) = rule_in_path(cx)?;
    let db = cx.db.connection().await?;
    in_server(&db, guild, me).await?.unwrap_or_default().must(MANAGE_GUILD)?;
    let tx = cx.db.begin().await?;
    if !tx.any(&REMOVE, [(&id, Type::INT8), (&guild, Type::INT8)]).await? {
        return Err(not_found("Automod rule"));
    }
    Deed { guild, by: Some(me), what: "automod.rule_delete", to: ("automod_rule", Some(id)), changes: Value::Null }.note(cx, &tx).await?;
    tx.commit().await?;
    just_ok()
}

fn rule_in_path(cx: &Cx) -> Result<(Id, Id), Refusal> {
    let mut path = cx.path();
    let ids = (path.id("guildId"), path.id("ruleId"));
    path.done().map(|()| ids)
}
