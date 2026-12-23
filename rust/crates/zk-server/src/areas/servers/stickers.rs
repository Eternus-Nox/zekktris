//! Stickers that a server has of its own.

use super::for_members;
use crate::audit::Deed;
use crate::refusal::{bad_request, conflict, not_found};
use crate::request::{Answer, Cx, ok_with};
use crate::rights::{MANAGE_EMOJIS, in_server};
use crate::rules::{or_null, text};
use serde::Serialize;
use serde_json::{Map, json};
use zk_core::bus::Audience;
use zk_core::db::{Millis, Query, Type};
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

const STICKER: Query = Query {
    name: "sticker",
    sql: "SELECT id, guild_id, name, description, url, animated, uploaded_by, created_at FROM stickers WHERE id = $1 AND guild_id = $2 FOR UPDATE",
};
const CHANGE: Query = Query { name: "change a sticker", sql: "UPDATE stickers SET name = $2, description = $3 WHERE id = $1" };
const NAMED: Query = Query { name: "sticker of that name", sql: "SELECT 1 FROM stickers WHERE guild_id = $1 AND name = $2 AND id <> $3" };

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
        let name = js::trim(&name);
        // By JavaScript's measure: an emoji is two long.
        if !(2..=30).contains(&js::len16(name)) {
            return Err(bad_request("Sticker name must be 2-30 characters"));
        }
        if name != sticker.name {
            if tx.any(&NAMED, [(&guild, Type::INT8), (&name, Type::TEXT), (&id, Type::INT8)]).await? {
                return Err(conflict(&format!("A sticker named \"{name}\" already exists in this guild")));
            }
            changes.insert("name".into(), json!({ "from": sticker.name, "to": name }));
            sticker.name = name.to_owned();
        }
    }
    if let Some(description) = description {
        let description = description.as_deref().map(js::trim).filter(|d| !d.is_empty());
        if description.is_some_and(|d| js::len16(d) > 100) {
            return Err(bad_request("Sticker description must be 100 chars or fewer"));
        }
        if description != sticker.description.as_deref() {
            changes.insert("description".into(), json!({ "from": sticker.description, "to": description }));
            sticker.description = description.map(str::to_owned);
        }
    }
    if !changes.is_empty() {
        tx.run(&CHANGE, [(&id, Type::INT8), (&sticker.name, Type::TEXT), (&sticker.description, Type::TEXT)]).await?;
        Deed { guild, by: me, what: "sticker.update", to: ("sticker", Some(id)), changes: changes.into() }.note(cx, &tx).await?;
    }
    tx.commit().await?;

    // The whole list, to everyone in the server.
    #[derive(Serialize)]
    struct Now {
        guild_id: Id,
        stickers: Vec<Sticker>,
    }
    let stickers = db.all(&STICKERS, [(&guild, Type::INT8)]).await?;
    cx.publish("GUILD_STICKERS_UPDATE", &Audience::Guild { guild_id: guild }, &Now { guild_id: guild, stickers });
    ok_with("sticker", &sticker)
}
