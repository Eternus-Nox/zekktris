//! Emojis that a server has of its own.

use super::for_members;
use crate::audit::Deed;
use crate::refusal::{Refusal, bad_request, conflict, not_found};
use crate::request::{Answer, Cx, just_ok, ok_with};
use crate::rights::{MANAGE_EMOJIS, in_server};
use serde::Serialize;
use serde_json::json;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Emoji { id: Id, guild_id: Id, name: String, url: String, animated: bool, uploaded_by: Option<Id>, created_at: Millis }
}

const EMOJIS: Query = Query {
    name: "emojis",
    sql: "SELECT id, guild_id, name, url, animated, uploaded_by, created_at FROM guild_emojis WHERE guild_id = $1 ORDER BY id",
};

pub async fn all(cx: &Cx, me: Id) -> Answer {
    let emojis: Vec<Emoji> = for_members(cx, me, &EMOJIS).await?;
    ok_with("emojis", &emojis)
}

/// The whole list, to everyone in the server.
async fn tell(cx: &Cx, db: &Connection, guild: Id) -> Result<(), Refusal> {
    #[derive(Serialize)]
    struct Now {
        guild_id: Id,
        emojis: Vec<Emoji>,
    }
    let emojis = db.all(&EMOJIS, [(&guild, Type::INT8)]).await?;
    cx.publish("GUILD_EMOJIS_UPDATE", &Audience::Guild { guild_id: guild }, &Now { guild_id: guild, emojis });
    Ok(())
}

const EMOJI: Query = Query {
    name: "emoji",
    sql: "SELECT id, guild_id, name, url, animated, uploaded_by, created_at FROM guild_emojis WHERE id = $1 AND guild_id = $2 FOR UPDATE",
};
const RENAME: Query = Query { name: "rename an emoji", sql: "UPDATE guild_emojis SET name = $2 WHERE id = $1" };
const NAMED: Query = Query { name: "emoji of that name", sql: "SELECT 1 FROM guild_emojis WHERE guild_id = $1 AND name = $2" };

pub async fn rename(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (guild, id) = (path.id("guildId"), path.id("emojiId"));
    path.done()?;
    let mut body = cx.body().await?;
    let name = body.text("name", 2..=32);
    body.done()?;

    let db = cx.db.connection().await?;
    in_server(&db, guild, me).await?.unwrap_or_default().must(MANAGE_EMOJIS)?;
    if !name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_') {
        return Err(bad_request("Emoji name must be 2–32 characters: lowercase letters, digits, and underscores only"));
    }
    let tx = cx.db.begin().await?;
    let mut emoji: Emoji = tx.one(&EMOJI, [(&id, Type::INT8), (&guild, Type::INT8)]).await?.ok_or_else(|| not_found("Emoji"))?;
    if emoji.name != name {
        let taken = || conflict(&format!("An emoji named \":{name}:\" already exists in this guild"));
        if tx.any(&NAMED, [(&guild, Type::INT8), (&name, Type::TEXT)]).await? {
            return Err(taken());
        }
        // Somebody may have given it that name just now.
        tx.run(&RENAME, [(&id, Type::INT8), (&name, Type::TEXT)]).await.map_err(|failed| if failed.is_taken() { taken() } else { failed.into() })?;
        let changes = json!({ "from": emoji.name, "to": name });
        Deed { guild, by: me, what: "emoji.rename", to: ("emoji", Some(id)), changes }.note(cx, &tx).await?;
        tx.commit().await?;
        emoji.name = name;
    }
    tell(cx, &db, guild).await?;
    ok_with("emoji", &emoji)
}

row! {
    struct Named { name: String }
}

/// Its picture stays: it may still stand under a message.
const REMOVE: Query = Query { name: "remove an emoji", sql: "DELETE FROM guild_emojis WHERE id = $1 AND guild_id = $2 RETURNING name" };

pub async fn remove(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (guild, id) = (path.id("guildId"), path.id("emojiId"));
    path.done()?;
    let db = cx.db.connection().await?;
    in_server(&db, guild, me).await?.unwrap_or_default().must(MANAGE_EMOJIS)?;
    let tx = cx.db.begin().await?;
    let Named { name } = tx.one(&REMOVE, [(&id, Type::INT8), (&guild, Type::INT8)]).await?.ok_or_else(|| not_found("Emoji"))?;
    Deed { guild, by: me, what: "emoji.delete", to: ("emoji", Some(id)), changes: json!({ "name": name }) }.note(cx, &tx).await?;
    tx.commit().await?;
    tell(cx, &db, guild).await?;
    just_ok()
}
