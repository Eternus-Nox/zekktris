//! Emojis that a server has of its own.

use super::changes::hold;
use super::for_members;
use crate::audit::Deed;
use crate::refusal::{Refusal, bad_request, conflict, larger, not_found, taken};
use crate::request::{Answer, Cx, With, created, just_ok, ok_with};
use crate::rights::{MANAGE_EMOJIS, in_server, must};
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

const MOST: i64 = 50;
/// Everyone who sees a message loads those in it.
const LARGEST: u64 = 512 * 1024;

fn must_be_a_name(name: &str) -> Result<(), Refusal> {
    if (2..=32).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_') {
        return Ok(());
    }
    Err(bad_request("Emoji name must be 2–32 characters: lowercase letters, digits, and underscores only"))
}

row! {
    struct There { many: i64, taken: bool }
}

const THERE: Query = Query {
    name: "how many emojis",
    sql: "SELECT count(*) AS many, coalesce(bool_or(name = $2), false) AS taken FROM guild_emojis WHERE guild_id = $1",
};

async fn must_have_room(db: &Connection, guild: Id, name: &str) -> Result<(), Refusal> {
    let there: Vec<There> = db.all(&THERE, [(&guild, Type::INT8), (&name, Type::TEXT)]).await?;
    if there.iter().any(|t| t.many >= MOST) {
        return Err(bad_request(&format!("Guild has reached the emoji limit ({MOST}). Delete one to add another.")));
    }
    if there.iter().any(|t| t.taken) { Err(conflict(&is_there(name))) } else { Ok(()) }
}

fn is_there(name: &str) -> String {
    format!("An emoji named \":{name}:\" already exists in this guild")
}

const ADD: Query = Query {
    name: "add an emoji",
    sql: "
INSERT INTO guild_emojis (id, guild_id, name, url, animated, uploaded_by) VALUES ($1, $2, $3, $4, $5, $6)
RETURNING id, guild_id, name, url, animated, uploaded_by, created_at",
};

pub async fn add(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    must(cx, guild, me, MANAGE_EMOJIS).await?;
    let mut form = cx.form(LARGEST).await?;
    let file = form.file()?;
    let name = form.text("name").filter(|name| !name.is_empty());
    let name = name.ok_or_else(|| bad_request(r#"Missing emoji name (expected multipart field "name")"#))?;
    must_be_a_name(&name)?;
    if !["image/png", "image/gif", "image/webp"].contains(&file.kind.as_str()) {
        return Err(bad_request("Emoji must be a PNG, GIF, or WebP image"));
    }
    if file.size > LARGEST {
        return Err(larger("Emoji file exceeds 512 KB limit"));
    }
    must_have_room(&cx.db.connection().await?, guild, &name).await?;
    let animated = file.kind == "image/gif";
    let file = cx.store(file, me).await?;

    must(cx, guild, me, MANAGE_EMOJIS).await?;
    let new = [
        (&file.id as _, Type::INT8),
        (&guild as _, Type::INT8),
        (&name as _, Type::TEXT),
        (&file.address as _, Type::TEXT),
        (&animated as _, Type::BOOL),
        (&me as _, Type::INT8),
    ];
    let tx = cx.db.begin().await?;
    // Once more: others may have come at the same moment.
    hold(&tx, guild).await?;
    must_have_room(&tx, guild, &name).await?;
    let emoji: Option<Emoji> = tx.one(&ADD, new).await.map_err(taken(is_there(&name)))?;
    let changes = json!({ "name": name });
    Deed { guild, by: Some(me), what: "emoji.create", to: ("emoji", Some(file.id)), changes }.note(cx, &tx).await?;
    file.stays();
    tx.commit().await?;
    tell(cx, &cx.db.connection().await?, guild).await?;
    created(&With("emoji", &emoji))
}

const EMOJI: Query = Query {
    name: "emoji",
    sql: "SELECT id, guild_id, name, url, animated, uploaded_by, created_at FROM guild_emojis WHERE id = $1 AND guild_id = $2 FOR UPDATE",
};
const RENAME: Query = Query { name: "rename an emoji", sql: "UPDATE guild_emojis SET name = $2 WHERE id = $1" };

pub async fn rename(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (guild, id) = (path.id("guildId"), path.id("emojiId"));
    path.done()?;
    let mut body = cx.body().await?;
    let name = body.text("name", 2..=32);
    body.done()?;

    let db = cx.db.connection().await?;
    in_server(&db, guild, me).await?.unwrap_or_default().must(MANAGE_EMOJIS)?;
    must_be_a_name(&name)?;
    let tx = cx.db.begin().await?;
    let mut emoji: Emoji = tx.one(&EMOJI, [(&id, Type::INT8), (&guild, Type::INT8)]).await?.ok_or_else(|| not_found("Emoji"))?;
    if emoji.name != name {
        let taken = taken(is_there(&name));
        tx.run(&RENAME, [(&id, Type::INT8), (&name, Type::TEXT)]).await.map_err(taken)?;
        let changes = json!({ "from": emoji.name, "to": name });
        Deed { guild, by: Some(me), what: "emoji.rename", to: ("emoji", Some(id)), changes }.note(cx, &tx).await?;
        tx.commit().await?;
        emoji.name = name;
    }
    tell(cx, &db, guild).await?;
    ok_with("emoji", &emoji)
}

row! {
    struct Named { name: String }
}

/// Its picture stays for a while, for messages it stands under. Then the sweep
/// takes it.
const REMOVE: Query = Query { name: "remove an emoji", sql: "DELETE FROM guild_emojis WHERE id = $1 AND guild_id = $2 RETURNING name" };

pub async fn remove(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (guild, id) = (path.id("guildId"), path.id("emojiId"));
    path.done()?;
    let db = cx.db.connection().await?;
    in_server(&db, guild, me).await?.unwrap_or_default().must(MANAGE_EMOJIS)?;
    let tx = cx.db.begin().await?;
    let Named { name } = tx.one(&REMOVE, [(&id, Type::INT8), (&guild, Type::INT8)]).await?.ok_or_else(|| not_found("Emoji"))?;
    Deed { guild, by: Some(me), what: "emoji.delete", to: ("emoji", Some(id)), changes: json!({ "name": name }) }.note(cx, &tx).await?;
    tx.commit().await?;
    tell(cx, &db, guild).await?;
    just_ok()
}
