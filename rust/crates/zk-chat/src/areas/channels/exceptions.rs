//! What is set on a channel, for a role or for one person, and goes before what
//! they may do in the server (apps/api/src/routes/channels.ts, the permissions
//! of a channel). The app calls them overrides.

use crate::audit::Deed;
use crate::refusal::{Refusal, bad_request, forbidden, not_found, too_often};
use crate::request::{Answer, Cx, just_ok, ok, ok_with};
use crate::rights::{MANAGE_ROLES, RIGHT_CHANGES, Rank, gives_power, hold_role, may_hand_on, must_outrank, place, positions, rank, used};
use crate::rules::{one_of, permissions};
use crate::servers::rights_changed;
use serde::Serialize;
use serde_json::json;
use std::collections::HashMap;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;
use zk_core::row;

const KINDS: &[&str] = &["role", "member"];

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Override { channel_id: Id, target_type: String, target_id: Id, allow: String, deny: String }
}

const OVERRIDES: Query = Query {
    name: "overrides",
    sql: "
SELECT o.channel_id, o.target_type::text AS target_type, o.target_id, o.allow::text AS allow, o.deny::text AS deny
FROM permission_overrides o WHERE o.channel_id = $1 ORDER BY o.target_type, o.target_id",
};

/// The server that the channel is in, for someone who may change what is set on
/// it. Who can't see it has no rights in it, this one included: they could let
/// themselves in otherwise.
async fn server_for(db: &Connection, channel: Id, me: Id) -> Result<Id, Refusal> {
    let place = place(db, channel, me).await?.ok_or_else(|| not_found("Channel"))?;
    let guild = place.guild_id.ok_or_else(|| not_found("Channel"))?;
    place.rights.must(MANAGE_ROLES)?;
    Ok(guild)
}

pub async fn all(cx: &Cx, me: Id) -> Answer {
    let channel = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    server_for(&db, channel, me).await?;
    let overrides: Vec<Override> = db.all(&OVERRIDES, [(&channel, Type::INT8)]).await?;
    ok_with("overrides", &overrides)
}

/// The channel in the path, and the role or the person.
fn which(cx: &Cx) -> Result<(Id, Id), Refusal> {
    let mut path = cx.path();
    let both = (path.id("channelId"), path.id("targetId"));
    path.done().map(|()| both)
}

async fn limit(cx: &Cx, me: Id) -> Result<(), Refusal> {
    RIGHT_CHANGES.count(&cx.redis, &me.to_string()).await.map_err(too_often)
}

row! {
    struct Allowed { bits: i64 }
}

const ALLOWED: Query = Query {
    name: "allowed by an override",
    sql: "SELECT allow AS bits FROM permission_overrides WHERE channel_id = $1 AND target_type = $2::override_target AND target_id = $3",
};

async fn allowed(db: &Connection, channel: Id, kind: &str, target: Id) -> Result<i64, Failed> {
    let set: Option<Allowed> = db.one(&ALLOWED, [(&channel, Type::INT8), (&kind, Type::TEXT), (&target, Type::INT8)]).await?;
    Ok(set.map_or(0, |s| s.bits))
}

const SET: Query = Query {
    name: "set an override",
    sql: "
INSERT INTO permission_overrides (channel_id, target_type, target_id, allow, deny) VALUES ($1, $2::override_target, $3, $4, $5)
ON CONFLICT (channel_id, target_type, target_id) DO UPDATE SET allow = excluded.allow, deny = excluded.deny",
};

const HOLD_MEMBER: Query =
    Query { name: "hold a member with an override", sql: "SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2 FOR KEY SHARE" };

/// Held to the end: the role is deleted, and the member goes, before this or
/// after it, and takes along what is set for them then. `allow`: what is to be.
async fn hold(tx: &Connection, guild: Id, channel: Id, kind: &str, target: Id, allow: i64) -> Result<(), Refusal> {
    if kind != "role" {
        let is_there = tx.any(&HOLD_MEMBER, [(&guild, Type::INT8), (&target, Type::INT8)]).await?;
        return if is_there { Ok(()) } else { Err(not_found("Member")) };
    }
    let role = hold_role(tx, guild, target).await?;
    if gives_power(allow)
        && role.is_for_the_asking(&used(tx, target).await?)
        // What is there may stay.
        && gives_power(allow & !allowed(tx, channel, kind, target).await?)
    {
        return Err(bad_request("Every member can take this role, so it may only carry participation permissions (no management or moderation powers)"));
    }
    Ok(())
}

pub async fn set(cx: &Cx, me: Id) -> Answer {
    let (channel, target) = which(cx)?;
    let mut body = cx.body().await?;
    let kind = body.must("type", one_of(KINDS));
    let allow = body.maybe("allow", permissions).unwrap_or(0);
    let deny = body.maybe("deny", permissions).unwrap_or(0);
    body.done()?;

    limit(cx, me).await?;
    let db = cx.db.connection().await?;
    let guild = server_for(&db, channel, me).await?;
    let mine = rank(&db, guild, me).await?.unwrap_or_default();
    if kind == "role" {
        mine.must_manage(positions(&db, guild, &[target]).await?.get(&target).copied())?;
    } else {
        must_outrank(&db, guild, me, target).await?;
    }
    // Every app sends along what was allowed before. To keep that gives nobody
    // anything.
    let added = allow & !allowed(&db, channel, kind, target).await?;
    if added != 0 && !may_hand_on(&db, guild, me, &mine, channel).await?.include(added) {
        return Err(forbidden("You cannot grant permissions you do not have yourself"));
    }

    let tx = cx.db.begin().await?;
    if allow == 0 && deny == 0 {
        lift(cx, &tx, me, guild, channel, &[(kind.to_owned(), target)]).await?;
        tx.commit().await?;
        rights_changed(&cx.app(), guild, None).await;
        return ok(&json!({ "ok": true, "deleted": true }));
    }
    hold(&tx, guild, channel, kind, target, allow).await?;
    let new = [
        (&channel as _, Type::INT8),
        (&kind as _, Type::TEXT),
        (&target as _, Type::INT8),
        (&allow as _, Type::INT8),
        (&deny as _, Type::INT8),
    ];
    tx.run(&SET, new).await?;
    let set = Override { channel_id: channel, target_type: kind.to_owned(), target_id: target, allow: allow.to_string(), deny: deny.to_string() };
    let changes = json!({ "target": { "type": kind, "id": target }, "allow": set.allow, "deny": set.deny });
    Deed { guild, by: Some(me), what: "channel.override_upsert", to: ("channel", Some(channel)), changes }.note(cx, &tx).await?;
    tx.commit().await?;
    rights_changed(&cx.app(), guild, None).await;
    ok_with("override", &set)
}

// ── Lifting them ────────────────────────────────────────────────────────────

const HERE: Query = Query { name: "member there", sql: "SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2" };

/// Without it whoever it is for can do more here than before, or less. So it
/// goes by who stands above whom, as when it is set. What was set for a role
/// that is gone, or for someone who has left since, is there for nobody.
async fn must_reach(db: &Connection, guild: Id, me: Id, mine: &Rank, roles: &HashMap<Id, i32>, kind: &str, target: Id) -> Result<(), Refusal> {
    if kind == "role" {
        return roles.get(&target).map_or(Ok(()), |place| mine.must_manage(Some(*place)));
    }
    if target != me && !db.any(&HERE, [(&guild, Type::INT8), (&target, Type::INT8)]).await? {
        return Ok(());
    }
    must_outrank(db, guild, me, target).await
}

row! {
    struct Lifted { kind: String, target_id: Id }
}

const LIFT: Query = Query {
    name: "lift overrides",
    sql: "
WITH lifted AS (
  DELETE FROM permission_overrides o USING unnest($2::text[], $3::bigint[]) gone (kind, id)
  WHERE o.channel_id = $1 AND o.target_type = gone.kind::override_target AND o.target_id = gone.id RETURNING o.target_type, o.target_id
)
SELECT target_type::text AS kind, target_id FROM lifted ORDER BY target_type, target_id",
};

/// How many of them there were. Each is noted.
async fn lift(cx: &Cx, tx: &Connection, me: Id, guild: Id, channel: Id, which: &[(String, Id)]) -> Result<usize, Failed> {
    let (kinds, targets): (Vec<&str>, Vec<Id>) = which.iter().map(|(kind, target)| (kind.as_str(), *target)).unzip();
    let lifted: Vec<Lifted> = tx.all(&LIFT, [(&channel, Type::INT8), (&kinds, Type::TEXT_ARRAY), (&targets, Type::INT8_ARRAY)]).await?;
    for one in &lifted {
        let changes = json!({ "target": { "type": one.kind, "id": one.target_id } });
        Deed { guild, by: Some(me), what: "channel.override_delete", to: ("channel", Some(channel)), changes }.note(cx, tx).await?;
    }
    Ok(lifted.len())
}

pub async fn remove(cx: &Cx, me: Id) -> Answer {
    let (channel, target) = which(cx)?;
    let mut query = cx.query();
    let kind = query.must("type", one_of(KINDS));
    query.done()?;

    limit(cx, me).await?;
    let db = cx.db.connection().await?;
    let guild = server_for(&db, channel, me).await?;
    let mine = rank(&db, guild, me).await?.unwrap_or_default();
    must_reach(&db, guild, me, &mine, &positions(&db, guild, &[target]).await?, kind, target).await?;

    let tx = cx.db.begin().await?;
    lift(cx, &tx, me, guild, channel, &[(kind.to_owned(), target)]).await?;
    tx.commit().await?;
    rights_changed(&cx.app(), guild, None).await;
    just_ok()
}

/// All at once. One by one they could shut themselves out halfway: once what
/// lets them in is gone, and what keeps everyone out is still there.
pub async fn remove_all(cx: &Cx, me: Id) -> Answer {
    let channel = cx.path_id("channelId")?;
    limit(cx, me).await?;
    let db = cx.db.connection().await?;
    let guild = server_for(&db, channel, me).await?;
    let set: Vec<Override> = db.all(&OVERRIDES, [(&channel, Type::INT8)]).await?;
    let which: Vec<(String, Id)> = set.into_iter().map(|o| (o.target_type, o.target_id)).collect();
    let mine = rank(&db, guild, me).await?.unwrap_or_default();
    let roles: Vec<Id> = which.iter().filter(|(kind, _)| kind == "role").map(|(_, id)| *id).collect();
    let roles = positions(&db, guild, &roles).await?;
    for (kind, target) in &which {
        must_reach(&db, guild, me, &mine, &roles, kind, *target).await?;
    }

    let tx = cx.db.begin().await?;
    let removed = lift(cx, &tx, me, guild, channel, &which).await?;
    tx.commit().await?;
    if removed > 0 {
        rights_changed(&cx.app(), guild, None).await;
    }
    ok(&json!({ "ok": true, "removed": removed }))
}
