//! What is done to members: the roles they get, time-outs, and that they are
//! thrown out (apps/api/src/services/members.ts).

use crate::audit::Deed;
use crate::refusal::{Refusal, bad_request, forbidden, not_found, too_often};
use crate::request::{Answer, Cx, just_ok, ok_with};
use crate::rights::{
    KICK_MEMBERS, MANAGE_ROLES, MODERATE_MEMBERS, PARTICIPATION, in_server, must_belong, must_have_agreed, must_outrank, rank,
};
use crate::rules::{bounded, id, or_null, zoned_date};
use crate::servers::{MOST_ROLES, left, member, remove, rights_changed};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::time::Duration;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::row;

/// The server and the member in the path.
pub fn whom(cx: &Cx) -> Result<(Id, Id), Refusal> {
    let mut path = cx.path();
    let both = (path.id("guildId"), path.id("userId"));
    path.done().map(|()| both)
}

pub async fn change(cx: &Cx, me: Id) -> Answer {
    let (guild, who) = whom(cx)?;
    let mut body = cx.body().await?;
    let roles = body.maybe("roleIds", bounded(0..=MOST_ROLES, id));
    let until = body.maybe("communicationDisabledUntil", or_null(zoned_date));
    if body.nothing_given() {
        body.refuse("At least one field is required");
    }
    body.done()?;

    let db = cx.db.connection().await?;
    if let Some(roles) = roles {
        give_roles(cx, &db, me, guild, who, roles).await?;
    }
    if let Some(until) = until {
        time_out(cx, &db, me, guild, who, until).await?;
    }
    let member = member(&db, guild, who).await?.ok_or_else(|| not_found("Member"))?;
    cx.publish("GUILD_MEMBER_UPDATE", &Audience::Guild { guild_id: guild }, &member);
    ok_with("member", &member)
}

// ── Roles ───────────────────────────────────────────────────────────────────

const ROLE_CHANGES: Limit = Limit { name: "member-roles", most: 60, within: Duration::from_secs(10) };

const HOLD: Query = Query { name: "hold a member", sql: "SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2 FOR NO KEY UPDATE" };

/// Nobody takes them out of the server until the transaction ends, or roles
/// would be left behind that they have again if they come back. `false`: they
/// aren't in it.
async fn hold(tx: &Connection, guild: Id, who: Id) -> Result<bool, Failed> {
    tx.any(&HOLD, [(&guild, Type::INT8), (&who, Type::INT8)]).await
}

row! {
    struct Role { id: Id, position: i32, held: bool, self_assignable: bool, permissions: i64 }
}

/// Those someone has and those asked for, as far as the server has them. They
/// can't be deleted until the transaction ends.
const ROLES: Query = Query {
    name: "roles of a member and others",
    sql: "
SELECT id, position, EXISTS (SELECT FROM member_roles WHERE guild_id = $1 AND user_id = $2 AND role_id = id) AS held, self_assignable, permissions
FROM roles WHERE guild_id = $1
  AND (id = ANY($3) OR id IN (SELECT role_id FROM member_roles WHERE guild_id = $1 AND user_id = $2)) ORDER BY id FOR KEY SHARE",
};

async fn roles(tx: &Connection, guild: Id, who: Id, wanted: &[Id]) -> Result<HashMap<Id, Role>, Failed> {
    let roles: Vec<Role> = tx.all(&ROLES, [(&guild, Type::INT8), (&who, Type::INT8), (&wanted, Type::INT8_ARRAY)]).await?;
    Ok(roles.into_iter().map(|r| (r.id, r)).collect())
}

row! {
    struct Changed { role_id: Id, given: bool }
}

const GIVE_AND_TAKE: Query = Query {
    name: "give and take roles",
    sql: "
WITH given AS (
  INSERT INTO member_roles (guild_id, user_id, role_id) SELECT $1, $2, unnest($3::bigint[]) ON CONFLICT DO NOTHING RETURNING role_id
), taken AS (
  DELETE FROM member_roles WHERE guild_id = $1 AND user_id = $2 AND role_id = ANY($4) RETURNING role_id
)
SELECT role_id, true AS given FROM given UNION ALL SELECT role_id, false FROM taken ORDER BY given DESC, role_id",
};

const NOTE_ROLES: Query = Query {
    name: "note roles in the audit log",
    sql: "
INSERT INTO audit_log_entries (id, guild_id, actor_id, action, target_type, target_id, changes)
SELECT id, $1, $2, CASE WHEN given THEN 'member.role_add' ELSE 'member.role_remove' END, 'member', $3, jsonb_build_object('roleId', role::text)
FROM unnest($4::bigint[], $5::bigint[], $6::bool[]) entry (id, role, given)",
};

/// These roles, and no others.
async fn give_roles(cx: &Cx, db: &Connection, me: Id, guild: Id, who: Id, wanted: Vec<Id>) -> Result<(), Refusal> {
    let mine = rank(db, guild, me).await?.unwrap_or_default();
    mine.rights.must(MANAGE_ROLES)?;
    must_outrank(db, guild, me, who).await?;
    ROLE_CHANGES.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;

    let tx = cx.db.begin().await?;
    let is_member = hold(&tx, guild, who).await?;
    let roles = roles(&tx, guild, who, &wanted).await?;
    // The one that everyone has isn't given to anybody.
    let wanted: HashSet<Id> = wanted.into_iter().filter(|r| *r != guild).collect();
    let give: Vec<Id> = wanted.iter().copied().filter(|r| !roles.get(r).is_some_and(|r| r.held)).collect();
    let take: Vec<Id> = roles.values().filter(|r| r.held && !wanted.contains(&r.id)).map(|r| r.id).collect();
    if give.iter().any(|r| !roles.contains_key(r)) {
        return Err(not_found("Role"));
    }
    // Everybody may step down, even from their highest role.
    let checked = give.iter().chain(if me == who { &[] } else { &take[..] });
    for role in checked {
        mine.must_manage(roles.get(role).map(|r| r.position))?;
    }
    if give.is_empty() && take.is_empty() {
        return Ok(());
    }
    if !is_member {
        return Err(not_found("Member"));
    }
    let both = [(&guild as _, Type::INT8), (&who as _, Type::INT8), (&give as _, Type::INT8_ARRAY), (&take as _, Type::INT8_ARRAY)];
    let changed: Vec<Changed> = tx.all(&GIVE_AND_TAKE, both).await?;
    let entries: Vec<Id> = changed.iter().map(|_| cx.ids.next()).collect();
    let (roles, given): (Vec<Id>, Vec<bool>) = changed.into_iter().map(|c| (c.role_id, c.given)).unzip();
    let notes = [
        (&guild as _, Type::INT8),
        (&me as _, Type::INT8),
        (&who as _, Type::INT8),
        (&entries as _, Type::INT8_ARRAY),
        (&roles as _, Type::INT8_ARRAY),
        (&given as _, Type::BOOL_ARRAY),
    ];
    tx.run(&NOTE_ROLES, notes).await?;
    tx.commit().await?;
    rights_changed(&cx.app(), guild, Some(who)).await;
    Ok(())
}

const TAKE_ROLE: Query = Query {
    name: "take a role back",
    sql: "DELETE FROM member_roles WHERE guild_id = $1 AND user_id = $2 AND role_id = $3 RETURNING 1",
};
const GIVE_ROLE: Query =
    Query { name: "give a role", sql: "INSERT INTO member_roles (guild_id, user_id, role_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING" };

/// A role that everyone may have who wants it.
pub async fn take_for_oneself(cx: &Cx, me: Id) -> Answer {
    for_oneself(cx, me, true).await
}

pub async fn give_back(cx: &Cx, me: Id) -> Answer {
    for_oneself(cx, me, false).await
}

async fn for_oneself(cx: &Cx, me: Id, take: bool) -> Answer {
    let mut path = cx.path();
    let (guild, role) = (path.id("guildId"), path.id("roleId"));
    path.done()?;

    let db = cx.db.connection().await?;
    must_belong(&db, guild, me).await?;
    must_have_agreed(&db, guild, me).await?;
    let tx = cx.db.begin().await?;
    let is_member = hold(&tx, guild, me).await?;
    let roles = roles(&tx, guild, me, &[role]).await?;
    let found = roles.get(&role).ok_or_else(|| not_found("Role"))?;
    if !found.self_assignable {
        return Err(forbidden("This role is not self-assignable"));
    }
    // It may have become powerful since.
    if take && found.permissions & !PARTICIPATION != 0 {
        return Err(forbidden("This role can no longer be self-assigned"));
    }
    // A backup may have made it one of these.
    let is_everyones = role == guild;
    if is_everyones && !take {
        return Err(bad_request("Cannot remove the @everyone role"));
    }
    if !is_member {
        return Err(not_found("Member"));
    }
    let theirs = [(&guild as _, Type::INT8), (&me as _, Type::INT8), (&role as _, Type::INT8)];
    let done = if is_everyones {
        None
    } else if take {
        tx.run(&GIVE_ROLE, theirs).await?;
        // Whoever has it already is noted again, as in Node.
        Some("member.role_add_self")
    } else {
        tx.any(&TAKE_ROLE, theirs).await?.then_some("member.role_remove_self")
    };
    if let Some(what) = done {
        Deed { guild, by: Some(me), what, to: ("member", Some(me)), changes: json!({ "roleId": role }) }.note(cx, &tx).await?;
    }
    tx.commit().await?;
    rights_changed(&cx.app(), guild, Some(me)).await;
    if let Some(member) = member(&db, guild, me).await? {
        cx.publish("GUILD_MEMBER_UPDATE", &Audience::Guild { guild_id: guild }, &member);
    }
    just_ok()
}

// ── Time-outs ───────────────────────────────────────────────────────────────

const LONGEST: i64 = 28 * 24 * 60 * 60 * 1000;

row! {
    struct Before { until: Option<Millis> }
}

const TIME_OUT: Query = Query {
    name: "time a member out",
    sql: "
WITH before AS (SELECT communication_disabled_until AS until FROM guild_members WHERE guild_id = $1 AND user_id = $2 FOR NO KEY UPDATE)
UPDATE guild_members m SET communication_disabled_until = $3 FROM before WHERE m.guild_id = $1 AND m.user_id = $2 RETURNING before.until",
};

/// They can read, but say nothing until then. `None`: they may again.
async fn time_out(cx: &Cx, db: &Connection, me: Id, guild: Id, who: Id, until: Option<Millis>) -> Result<(), Refusal> {
    if who == me {
        return Err(bad_request("Cannot time yourself out"));
    }
    in_server(db, guild, me).await?.unwrap_or_default().must(MODERATE_MEMBERS)?;
    must_outrank(db, guild, me, who).await?;
    let now = Millis::now();
    if until.is_some_and(|u| u.0 > now.0 + LONGEST) {
        return Err(bad_request("Timeout cannot be more than 28 days in the future"));
    }
    let until = until.filter(|u| *u > now);

    let tx = cx.db.begin().await?;
    let set = [(&guild as _, Type::INT8), (&who as _, Type::INT8), (&until as _, Type::TIMESTAMPTZ)];
    let before: Before = tx.one(&TIME_OUT, set).await?.ok_or_else(|| not_found("Member"))?;
    let what = if until.is_some() { "member.timeout_set" } else { "member.timeout_clear" };
    Deed { guild, by: Some(me), what, to: ("member", Some(who)), changes: json!({ "from": before.until, "to": until }) }.note(cx, &tx).await?;
    Ok(tx.commit().await?)
}

// ── Out of the server ───────────────────────────────────────────────────────

pub async fn kick(cx: &Cx, me: Id) -> Answer {
    let (guild, who) = whom(cx)?;
    let db = cx.db.connection().await?;
    in_server(&db, guild, me).await?.unwrap_or_default().must(KICK_MEMBERS)?;
    must_outrank(&db, guild, me, who).await?;

    let tx = cx.db.begin().await?;
    if !remove(&tx, guild, who).await? {
        return Err(not_found("Member"));
    }
    Deed { guild, by: Some(me), what: "member.kick", to: ("member", Some(who)), changes: Value::Null }.note(cx, &tx).await?;
    tx.commit().await?;
    left(&cx.app(), &db, guild, who).await?;
    just_ok()
}
