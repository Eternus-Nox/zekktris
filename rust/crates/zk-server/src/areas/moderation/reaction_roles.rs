//! Roles that people get for a reaction (apps/api/src/services/reactionRoles.ts).

use super::server_for;
use crate::refusal::not_found;
use crate::request::{Answer, Cx, just_ok, ok_with};
use crate::rights::{MANAGE_ROLES, rank};
use serde::Serialize;
use zk_core::db::{Query, Type};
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
    let set = [
        (&message as _, Type::INT8),
        (&emoji as _, Type::TEXT),
        (&guild as _, Type::INT8),
        (&channel as _, Type::INT8),
        (&role as _, Type::INT8),
        (&me as _, Type::INT8),
    ];
    db.run(&SET, set).await?;
    just_ok()
}

const REMOVE: Query =
    Query { name: "remove a reaction role", sql: "DELETE FROM reaction_roles WHERE guild_id = $1 AND message_id = $2 AND emoji = $3 RETURNING 1" };

pub async fn remove(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let mut query = cx.query();
    let (message, emoji) = (query.id("messageId"), query.text("emoji", 1..=64));
    query.done()?;
    let (db, _) = server_for(cx, me, &[MANAGE_ROLES]).await?;
    if !db.any(&REMOVE, [(&guild, Type::INT8), (&message, Type::INT8), (&emoji, Type::TEXT)]).await? {
        return Err(not_found("Reaction role mapping"));
    }
    just_ok()
}
