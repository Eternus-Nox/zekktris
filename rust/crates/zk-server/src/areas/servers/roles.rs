//! Roles: what they are called, what they allow and where they stand
//! (apps/api/src/services/roles.ts).

use super::for_members;
use crate::audit::Deed;
use crate::changes::Changes;
use crate::names::{harmless, name};
use crate::refusal::{Refusal, bad_request, forbidden, not_found, too_often};
use crate::request::{Answer, Cx, With, created, just_ok, ok_with};
use crate::rights::{MANAGE_ROLES, PARTICIPATION, RIGHT_CHANGES, Rank, positions, rank};
use crate::rules::{bounded, flag, from_1_int, id, object, or_null, permissions, text, whole};
use crate::servers::{MOST_ROLES, Role, of_role, rights_changed};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::ops::RangeInclusive;
use std::time::Duration;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::{js, row};

macro_rules! roles_of {
    ($rest:literal) => {
        concat!("SELECT ", of_role!(), " FROM roles WHERE guild_id = $1 ", $rest)
    };
}

const ROLES: Query = Query { name: "roles", sql: roles_of!("ORDER BY position, id") };
const SELF_ASSIGNABLE: Query = Query { name: "self-assignable roles", sql: roles_of!("AND self_assignable ORDER BY position DESC, id") };

pub async fn all(cx: &Cx, me: Id) -> Answer {
    let roles: Vec<Role> = for_members(cx, me, &ROLES).await?;
    ok_with("roles", &roles)
}

pub async fn self_assignable(cx: &Cx, me: Id) -> Answer {
    let roles: Vec<Role> = for_members(cx, me, &SELF_ASSIGNABLE).await?;
    ok_with("roles", &roles)
}

const NAME: RangeInclusive<usize> = 1..=100;
const COLORS: RangeInclusive<i64> = 0..=0xff_ffff;

/// Nobody can give what they don't have themselves.
fn must_have(mine: &Rank, permissions: Option<i64>) -> Result<(), Refusal> {
    if mine.rights.include(permissions.unwrap_or(0)) { Ok(()) } else { Err(forbidden("You cannot grant permissions you do not have yourself")) }
}

/// Right above the role that everyone has. Further up it would be out of reach
/// for some who may make roles.
const CREATE: Query = Query {
    name: "create a role",
    sql: concat!(
        "
INSERT INTO roles (id, guild_id, name, color, permissions, hoist, mentionable, position)
SELECT $1, $2, $3, $4, $5, $6, $7, 1 WHERE (SELECT count(*) FROM roles WHERE guild_id = $2) < $8 RETURNING ",
        of_role!()
    ),
};

pub async fn create(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let mut body = cx.body().await?;
    let name = body.must("name", name("Role name", NAME));
    let color = body.maybe("color", whole(COLORS)).unwrap_or(0) as i32;
    let permissions = body.maybe("permissions", permissions);
    let hoist = body.maybe("hoist", flag).unwrap_or(false);
    let mentionable = body.maybe("mentionable", flag).unwrap_or(false);
    body.done()?;

    let mine = rank(&cx.db.connection().await?, guild, me).await?.unwrap_or_default();
    mine.rights.must(MANAGE_ROLES)?;
    must_have(&mine, permissions)?;
    let permissions = permissions.unwrap_or(0);

    let tx = cx.db.begin().await?;
    let id = cx.ids.next();
    let new = [
        (&id as _, Type::INT8),
        (&guild as _, Type::INT8),
        (&name as _, Type::TEXT),
        (&color as _, Type::INT4),
        (&permissions as _, Type::INT8),
        (&hoist as _, Type::BOOL),
        (&mentionable as _, Type::BOOL),
        (&(MOST_ROLES as i64) as _, Type::INT8),
    ];
    let role: Role = tx.one(&CREATE, new).await?.ok_or_else(|| bad_request(&format!("A server can have at most {MOST_ROLES} roles")))?;
    let changes = json!({ "name": name, "permissions": permissions.to_string() });
    Deed { guild, by: Some(me), what: "role.create", to: ("role", Some(id)), changes }.note(cx, &tx).await?;
    tx.commit().await?;
    cx.publish("GUILD_ROLE_CREATE", &Audience::Guild { guild_id: guild }, &role);
    created(&With("role", &role))
}

/// The server, a role in it that they may manage, and where they stand there.
async fn mine_to_change(cx: &Cx, db: &Connection, me: Id) -> Result<(Id, Id, Rank), Refusal> {
    let (guild, role) = which(cx)?;
    RIGHT_CHANGES.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    let mine = rank(db, guild, me).await?.ok_or_else(|| not_found("Guild"))?;
    mine.must_manage(positions(db, guild, &[role]).await?.get(&role).copied())?;
    Ok((guild, role, mine))
}

/// The server and the role in the path.
fn which(cx: &Cx) -> Result<(Id, Id), Refusal> {
    let mut path = cx.path();
    let both = (path.id("guildId"), path.id("roleId"));
    path.done().map(|()| both)
}

row! {
    struct Now { managed: bool, self_assignable: bool, permissions: i64 }
}

/// Nobody gives it to anyone until the transaction ends.
const HOLD: Query = Query {
    name: "hold a role",
    sql: "SELECT managed, self_assignable, permissions FROM roles WHERE guild_id = $1 AND id = $2 FOR UPDATE",
};

async fn hold(tx: &Connection, guild: Id, role: Id) -> Result<Now, Refusal> {
    tx.one(&HOLD, [(&guild, Type::INT8), (&role, Type::INT8)]).await?.ok_or_else(|| not_found("Role"))
}

const CHANGE: Query = Query {
    name: "change a role",
    sql: concat!(
        "
UPDATE roles r SET (name, color, permissions, hoist, mentionable, position, self_assignable, description) =
  (SELECT name, color, permissions, hoist, mentionable, position, self_assignable, description FROM jsonb_populate_record(r, $2))
WHERE id = $1 RETURNING ",
        of_role!()
    ),
};

pub async fn change(cx: &Cx, me: Id) -> Answer {
    which(cx)?;
    let mut body = cx.body().await?;
    let mut changes = Changes::default();
    changes.set("name", body.maybe("name", name("Role name", NAME)));
    changes.set("color", body.maybe("color", whole(COLORS)));
    let permissions = body.maybe("permissions", permissions);
    changes.set("permissions", permissions.map(|p| p.to_string()));
    let (hoist, mentionable) = (body.maybe("hoist", flag), body.maybe("mentionable", flag));
    changes.set("hoist", hoist);
    changes.set("mentionable", mentionable);
    let position = body.maybe("position", from_1_int);
    changes.set("position", position);
    let self_assignable = body.maybe("selfAssignable", flag);
    changes.set("selfAssignable", self_assignable);
    let about = body.maybe("description", or_null(text(0..=200)));
    changes.set("description", about.map(|text| text.map(|t| js::trim(&harmless(&t)).to_owned()).filter(|t| !t.is_empty())));
    if body.nothing_given() {
        body.refuse("At least one field is required");
    }
    body.done()?;

    let db = cx.db.connection().await?;
    let (guild, id, mine) = mine_to_change(cx, &db, me).await?;
    let is_everyones = id == guild;
    if let Some(position) = position.filter(|_| !is_everyones) {
        mine.must_reach(position)?;
    }
    must_have(&mine, permissions)?;

    let tx = cx.db.begin().await?;
    let now = hold(&tx, guild, id).await?;
    if is_everyones {
        let never = [
            (changes.has("name"), "Cannot rename the @everyone role"),
            (position.is_some(), "Cannot move the @everyone role"),
            (hoist == Some(true) || mentionable == Some(true), "Cannot set hoist or mentionable on @everyone"),
            (self_assignable == Some(true), "Cannot make @everyone self-assignable"),
        ];
        if let Some((_, why)) = never.iter().find(|(asked, _)| *asked) {
            return Err(bad_request(why));
        }
    }
    if now.managed && self_assignable.is_some() {
        return Err(bad_request("Cannot toggle self-assignable on a managed role"));
    }
    // Whoever wants it can take it, so it must give nobody power over others.
    if self_assignable.unwrap_or(now.self_assignable) && permissions.unwrap_or(now.permissions) & !PARTICIPATION != 0 {
        return Err(bad_request("Self-assignable roles may only carry participation permissions (no management or moderation powers)"));
    }
    let role: Role = tx.one(&CHANGE, [(&id, Type::INT8), (&changes.columns(), Type::JSONB)]).await?.ok_or_else(|| not_found("Role"))?;
    Deed { guild, by: Some(me), what: "role.update", to: ("role", Some(id)), changes: changes.noted() }.note(cx, &tx).await?;
    tx.commit().await?;
    cx.publish("GUILD_ROLE_UPDATE", &Audience::Guild { guild_id: guild }, &role);
    if permissions.is_some() {
        rights_changed(&cx.app(), guild, None).await;
    }
    ok_with("role", &role)
}

/// With what channels allow or forbid it. The rest goes by itself: who has it,
/// and for which reactions it is given.
const REMOVE: Query = Query {
    name: "remove a role",
    sql: "
WITH overrides AS (DELETE FROM permission_overrides WHERE target_type = 'role' AND target_id = $1)
DELETE FROM roles WHERE id = $1",
};

pub async fn remove(cx: &Cx, me: Id) -> Answer {
    let db = cx.db.connection().await?;
    let (guild, id, _) = mine_to_change(cx, &db, me).await?;
    if id == guild {
        return Err(bad_request("Cannot delete the @everyone role"));
    }
    let tx = cx.db.begin().await?;
    if hold(&tx, guild, id).await?.managed {
        return Err(bad_request("Managed roles cannot be deleted"));
    }
    tx.run(&REMOVE, [(&id, Type::INT8)]).await?;
    Deed { guild, by: Some(me), what: "role.delete", to: ("role", Some(id)), changes: Value::Null }.note(cx, &tx).await?;
    tx.commit().await?;
    cx.publish("GUILD_ROLE_DELETE", &Audience::Guild { guild_id: guild }, &json!({ "guild_id": guild, "role_id": id }));
    rights_changed(&cx.app(), guild, None).await;
    just_ok()
}

// ── Their order ─────────────────────────────────────────────────────────────

const MOVES: Limit = Limit { name: "role-reorder", most: 30, within: Duration::from_secs(10) };

/// Held in the order of their ids: two who move the same ones never wait for
/// each other.
const MOVE: Query = Query {
    name: "move roles",
    sql: concat!(
        "
WITH held AS (SELECT id FROM roles WHERE guild_id = $1 AND id = ANY($2) ORDER BY id FOR NO KEY UPDATE), moved AS (
  UPDATE roles r SET position = place.position FROM held JOIN unnest($2::bigint[], $3::int[]) place (id, position) USING (id)
  WHERE r.id = held.id AND r.position <> place.position RETURNING r.*
)
SELECT ",
        of_role!(),
        " FROM moved ORDER BY position, id"
    ),
};

pub async fn reorder(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let mut body = cx.body().await?;
    let place = object(|place| (place.must("id", id), place.must("position", from_1_int)));
    let places = body.must("positions", bounded(1..=MOST_ROLES, place));
    body.done()?;

    let db = cx.db.connection().await?;
    let mine = rank(&db, guild, me).await?.unwrap_or_default();
    mine.rights.must(MANAGE_ROLES)?;
    MOVES.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    // The one that everyone has stays where it is. Of a role that is named
    // twice, the first place counts.
    let mut named = HashSet::from([guild]);
    let (roles, places): (Vec<Id>, Vec<i32>) = places.into_iter().filter(|(role, _)| named.insert(*role)).unzip();
    if !mine.owner {
        let now = positions(&db, guild, &roles).await?;
        for role in &roles {
            mine.must_manage(now.get(role).copied())?;
        }
        for place in &places {
            mine.must_reach(*place)?;
        }
    }
    for role in put(cx, me, guild, &roles, &places).await? {
        cx.publish("GUILD_ROLE_UPDATE", &Audience::Guild { guild_id: guild }, &role);
    }
    just_ok()
}

/// Those that have moved.
async fn put(cx: &Cx, me: Id, guild: Id, roles: &[Id], places: &[i32]) -> Result<Vec<Role>, Failed> {
    let tx = cx.db.begin().await?;
    let moved = if roles.is_empty() {
        Vec::new()
    } else {
        tx.all(&MOVE, [(&guild, Type::INT8), (&roles, Type::INT8_ARRAY), (&places, Type::INT4_ARRAY)]).await?
    };
    Deed { guild, by: Some(me), what: "role.reorder", to: ("role", None), changes: json!({ "count": roles.len() }) }.note(cx, &tx).await?;
    tx.commit().await?;
    Ok(moved)
}
