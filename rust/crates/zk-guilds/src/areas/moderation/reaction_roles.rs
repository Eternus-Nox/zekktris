//! Roles that people get for a reaction (apps/api/src/services/reactionRoles.ts).

use super::server_for;
use crate::audit::Deed;
use crate::refusal::{bad_request, not_found};
use crate::request::{Answer, Cx, just_ok, ok_with};
use crate::rights::{MANAGE_ROLES, gives_power, hold_role, rank, used};
use serde::Serialize;
use serde_json::json;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct ReactionRole { message_id: Id, emoji: String, channel_id: Id, role_id: Id }
}

const ALL: Query = Query {
    name: "reaction roles",
    sql: "SELECT message_id, emoji, channel_id, role_id FROM reaction_roles WHERE guild_id = $1 ORDER BY created_at, message_id, emoji",
};

pub async fn all(cx: &Cx, me: Id) -> Answer {
    let (db, guild) = server_for(cx, me, &[MANAGE_ROLES]).await?;
    let items: Vec<ReactionRole> = db.all(&ALL, [(&guild, Type::INT8)]).await?;
    ok_with("items", &items)
}

row! {
    /// Whether all of it is there, and where the role is.
    struct Meant { channel: bool, role: Option<i32>, message: bool }
}

const MEANT: Query = Query {
    name: "what a reaction role is about",
    sql: "
SELECT EXISTS (SELECT FROM channels WHERE id = $2 AND guild_id = $1) AS channel, (SELECT position FROM roles WHERE id = $3 AND guild_id = $1) AS role,
  EXISTS (SELECT FROM messages WHERE id = $4 AND channel_id = $2) AS message",
};

const SET: Query = Query {
    name: "set a reaction role",
    sql: "
INSERT INTO reaction_roles (message_id, emoji, guild_id, channel_id, role_id, created_by) VALUES ($1, $2, $3, $4, $5, $6)
ON CONFLICT (message_id, emoji) DO UPDATE SET role_id = excluded.role_id, created_by = excluded.created_by",
};

pub async fn set(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let mut body = cx.body().await?;
    let (message, channel, emoji, role) = (body.id("messageId"), body.id("channelId"), body.text("emoji", 1..=64), body.id("roleId"));
    body.done()?;

    let db = cx.db.connection().await?;
    let mine = rank(&db, guild, me).await?.unwrap_or_default();
    mine.rights.must(MANAGE_ROLES)?;
    let asked = [(&guild as _, Type::INT8), (&channel as _, Type::INT8), (&role as _, Type::INT8), (&message as _, Type::INT8)];
    let meant: Meant = db.one(&MEANT, asked).await?.ok_or_else(|| not_found("Channel"))?;
    if !meant.channel {
        return Err(not_found("Channel"));
    }
    // Whoever reacts gets it, so they must be allowed to give it to anyone.
    mine.must_manage(Some(meant.role.ok_or_else(|| not_found("Role"))?))?;
    if !meant.message {
        return Err(not_found("Message"));
    }
    let tx = cx.db.begin().await?;
    if gives_power(hold_role(&tx, guild, role).await?.permissions) || used(&tx, role).await?.in_a_channel {
        return Err(bad_request("Roles given for a reaction may only carry participation permissions (no management or moderation powers)"));
    }
    let set = [
        (&message as _, Type::INT8),
        (&emoji as _, Type::TEXT),
        (&guild as _, Type::INT8),
        (&channel as _, Type::INT8),
        (&role as _, Type::INT8),
        (&me as _, Type::INT8),
    ];
    tx.run(&SET, set).await?;
    note(cx, &tx, me, guild, "role.reaction_add", &ReactionRole { message_id: message, emoji, channel_id: channel, role_id: role }).await?;
    tx.commit().await?;
    just_ok()
}

async fn note(cx: &Cx, tx: &Connection, me: Id, guild: Id, what: &'static str, r: &ReactionRole) -> Result<(), Failed> {
    let changes = json!({ "channelId": r.channel_id, "messageId": r.message_id, "emoji": r.emoji });
    Deed { guild, by: Some(me), what, to: ("role", Some(r.role_id)), changes }.note(cx, tx).await
}

const REMOVE: Query = Query {
    name: "remove a reaction role",
    sql: "DELETE FROM reaction_roles WHERE guild_id = $1 AND message_id = $2 AND emoji = $3 RETURNING message_id, emoji, channel_id, role_id",
};

pub async fn remove(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let mut query = cx.query();
    let (message, emoji) = (query.id("messageId"), query.text("emoji", 1..=64));
    query.done()?;
    server_for(cx, me, &[MANAGE_ROLES]).await?;
    let tx = cx.db.begin().await?;
    let gone: Option<ReactionRole> = tx.one(&REMOVE, [(&guild, Type::INT8), (&message, Type::INT8), (&emoji, Type::TEXT)]).await?;
    let gone = gone.ok_or_else(|| not_found("Reaction role mapping"))?;
    note(cx, &tx, me, guild, "role.reaction_remove", &gone).await?;
    tx.commit().await?;
    just_ok()
}
