//! Stickers that a server has of its own.

use super::changes::hold;
use super::for_members;
use crate::audit::Deed;
use crate::files;
use crate::refusal::{Refusal, bad_request, conflict, larger, not_found, taken};
use crate::request::{Answer, Cx, With, created, just_ok, ok_with};
use crate::rights::{MANAGE_EMOJIS, in_server, must};
use crate::rules::{or_null, text};
use serde::Serialize;
use serde_json::{Map, json};
use zk_core::bus::Audience;
use zk_core::db::{Connection, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::{js, row};

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Sticker {
        id: Id,
        guild_id: Id,
        name: String,
        description: Option<String>,
        url: String,
        animated: bool,
        uploaded_by: Option<Id>,
        created_at: Millis,
    }
}

const STICKERS: Query = Query {
    name: "stickers",
    sql: "SELECT id, guild_id, name, description, url, animated, uploaded_by, created_at FROM stickers WHERE guild_id = $1 ORDER BY id",
};

pub async fn all(cx: &Cx, me: Id) -> Answer {
    let stickers: Vec<Sticker> = for_members(cx, me, &STICKERS).await?;
    ok_with("stickers", &stickers)
}

/// The whole list, to everyone in the server.
async fn tell(cx: &Cx, db: &Connection, guild: Id) -> Result<(), Refusal> {
    #[derive(Serialize)]
    struct Now {
        guild_id: Id,
        stickers: Vec<Sticker>,
    }
    let stickers = db.all(&STICKERS, [(&guild, Type::INT8)]).await?;
    cx.publish("GUILD_STICKERS_UPDATE", &Audience::Guild { guild_id: guild }, &Now { guild_id: guild, stickers });
    Ok(())
}

/// By JavaScript's measure: an emoji is two long.
fn fitting_name(name: &str) -> Result<&str, Refusal> {
    let name = js::trim(name);
    if (2..=30).contains(&js::len16(name)) { Ok(name) } else { Err(bad_request("Sticker name must be 2-30 characters")) }
}

fn fitting_description(description: &str) -> Result<Option<&str>, Refusal> {
    let description = js::trim(description);
    if js::len16(description) > 100 {
        return Err(bad_request("Sticker description must be 100 chars or fewer"));
    }
    Ok(Some(description).filter(|d| !d.is_empty()))
}

const MOST: i64 = 50;
/// Everyone who sees a message loads the one in it.
const LARGEST: u64 = 512 * 1024;

row! {
    struct There { many: i64, taken: bool }
}

const THERE: Query = Query {
    name: "how many stickers",
    sql: "SELECT count(*) AS many, coalesce(bool_or(name = $2), false) AS taken FROM stickers WHERE guild_id = $1",
};

async fn must_have_room(db: &Connection, guild: Id, name: &str) -> Result<(), Refusal> {
    let there: Vec<There> = db.all(&THERE, [(&guild, Type::INT8), (&name, Type::TEXT)]).await?;
    if there.iter().any(|t| t.many >= MOST) {
        return Err(bad_request(&format!("Guild has reached the sticker limit ({MOST}). Delete one to add another.")));
    }
    if there.iter().any(|t| t.taken) { Err(conflict(&is_there(name))) } else { Ok(()) }
}

fn is_there(name: &str) -> String {
    format!("A sticker named \"{name}\" already exists in this guild")
}

const ADD: Query = Query {
    name: "add a sticker",
    sql: "
INSERT INTO stickers (id, guild_id, name, description, url, animated, uploaded_by) VALUES ($1, $2, $3, $4, $5, $6, $7)
RETURNING id, guild_id, name, description, url, animated, uploaded_by, created_at",
};

pub async fn add(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    must(cx, guild, me, MANAGE_EMOJIS).await?;
    let mut form = cx.form(LARGEST).await?;
    let file = form.file()?;
    let name = form.text("name").filter(|name| !name.is_empty());
    let name = name.ok_or_else(|| bad_request(r#"Missing sticker name (expected multipart field "name")"#))?;
    let name = fitting_name(&name)?;
    let description = form.text("description").unwrap_or_default();
    let description = fitting_description(&description)?;
    if !["image/png", "image/apng", "image/gif", "image/webp"].contains(&file.kind.as_str()) {
        return Err(bad_request("Sticker must be a PNG, APNG, GIF, or WebP image"));
    }
    if file.size > LARGEST {
        return Err(larger("Sticker file exceeds 512 KB limit"));
    }
    must_have_room(&cx.db.connection().await?, guild, name).await?;
    let animated = ["image/gif", "image/apng"].contains(&file.kind.as_str());
    let file = cx.store(file, me).await?;

    must(cx, guild, me, MANAGE_EMOJIS).await?;
    let new = [
        (&file.id as _, Type::INT8),
        (&guild as _, Type::INT8),
        (&name as _, Type::TEXT),
        (&description as _, Type::TEXT),
        (&file.address as _, Type::TEXT),
        (&animated as _, Type::BOOL),
        (&me as _, Type::INT8),
    ];
    let tx = cx.db.begin().await?;
    // Once more: others may have come at the same moment.
    hold(&tx, guild).await?;
    must_have_room(&tx, guild, name).await?;
    let sticker: Option<Sticker> = tx.one(&ADD, new).await.map_err(taken(is_there(name)))?;
    let changes = json!({ "name": name });
    Deed { guild, by: Some(me), what: "sticker.create", to: ("sticker", Some(file.id)), changes }.note(cx, &tx).await?;
    file.stays();
    tx.commit().await?;
    tell(cx, &cx.db.connection().await?, guild).await?;
    created(&With("sticker", &sticker))
}

const STICKER: Query = Query {
    name: "sticker",
    sql: "SELECT id, guild_id, name, description, url, animated, uploaded_by, created_at FROM stickers WHERE id = $1 AND guild_id = $2 FOR UPDATE",
};
const CHANGE: Query = Query { name: "change a sticker", sql: "UPDATE stickers SET name = $2, description = $3 WHERE id = $1" };

/// What it is called, and what it shows.
pub async fn change(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (guild, id) = (path.id("guildId"), path.id("stickerId"));
    path.done()?;
    let mut body = cx.body().await?;
    let name = body.maybe("name", text(2..=30));
    let description = body.maybe("description", or_null(text(0..=100)));
    if body.nothing_given() {
        body.refuse("At least one of name or description must be provided");
    }
    body.done()?;

    let db = cx.db.connection().await?;
    in_server(&db, guild, me).await?.unwrap_or_default().must(MANAGE_EMOJIS)?;
    let tx = cx.db.begin().await?;
    let mut sticker: Sticker = tx.one(&STICKER, [(&id, Type::INT8), (&guild, Type::INT8)]).await?.ok_or_else(|| not_found("Sticker"))?;
    let mut changes = Map::new();
    if let Some(name) = name {
        let name = fitting_name(&name)?;
        if name != sticker.name {
            changes.insert("name".into(), json!({ "from": sticker.name, "to": name }));
            sticker.name = name.to_owned();
        }
    }
    if let Some(description) = description {
        let description = fitting_description(description.as_deref().unwrap_or_default())?;
        if description != sticker.description.as_deref() {
            changes.insert("description".into(), json!({ "from": sticker.description, "to": description }));
            sticker.description = description.map(str::to_owned);
        }
    }
    if !changes.is_empty() {
        let changed = [(&id as _, Type::INT8), (&sticker.name as _, Type::TEXT), (&sticker.description as _, Type::TEXT)];
        let taken = taken(is_there(&sticker.name));
        tx.run(&CHANGE, changed).await.map_err(taken)?;
        Deed { guild, by: Some(me), what: "sticker.update", to: ("sticker", Some(id)), changes: changes.into() }.note(cx, &tx).await?;
    }
    tx.commit().await?;
    tell(cx, &db, guild).await?;
    ok_with("sticker", &sticker)
}

row! {
    struct Named { name: String }
}

const REMOVE: Query = Query { name: "remove a sticker", sql: "DELETE FROM stickers WHERE id = $1 AND guild_id = $2 RETURNING name" };

pub async fn remove(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (guild, id) = (path.id("guildId"), path.id("stickerId"));
    path.done()?;
    let db = cx.db.connection().await?;
    in_server(&db, guild, me).await?.unwrap_or_default().must(MANAGE_EMOJIS)?;
    let tx = cx.db.begin().await?;
    let Named { name } = tx.one(&REMOVE, [(&id, Type::INT8), (&guild, Type::INT8)]).await?.ok_or_else(|| not_found("Sticker"))?;
    Deed { guild, by: Some(me), what: "sticker.delete", to: ("sticker", Some(id)), changes: json!({ "name": name }) }.note(cx, &tx).await?;
    tx.commit().await?;
    files::remove(&cx.app(), vec![id], Vec::new());
    tell(cx, &db, guild).await?;
    just_ok()
}
