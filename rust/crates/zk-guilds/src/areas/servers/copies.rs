//! A server in a file, for whoever may see all of it. And another one out of it,
//! which belongs to whoever brings the file (apps/api/src/routes/guilds.ts).

use super::changes::{NAME, may_make_one};
use crate::backup;
use crate::names::name;
use crate::refusal::{not_found, too_often};
use crate::request::{Answer, Cx, created, ok};
use crate::rights::{ADMINISTRATOR, in_server};
use crate::rules::{Given, Notes, string};
use crate::servers::{came, server};
use serde_json::json;
use std::time::Duration;
use zk_core::id::Id;
use zk_core::js;
use zk_core::json::Value;
use zk_core::limits::Limit;

/// Each is up to 8 MB, held here until it was read.
const EXPORTS: Limit = Limit { name: "guild-export", most: 10, within: Duration::from_secs(600) };

pub async fn export(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let db = cx.db.connection().await?;
    // The channels that others can't see are in it too.
    in_server(&db, guild, me).await?.unwrap_or_default().must(ADMINISTRATOR)?;
    EXPORTS.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    ok(&backup::of(cx, db, guild, true).await?.ok_or_else(|| not_found("Guild"))?)
}

/// What it is to be called instead, if whoever brings the file in says so.
fn another_name(value: Given, notes: &mut Notes) -> Option<String> {
    let text = js::trim(&string(value, notes)?).to_owned();
    if text.is_empty() { None } else { Some(name("Server name", NAME)(Some(Value::Text(text)), notes)) }
}

pub async fn restore(cx: &Cx, me: Id) -> Answer {
    let mut query = cx.query();
    let another_name = query.maybe("name", another_name).flatten();
    query.done()?;
    let mut body = cx.body().await?;
    let file = backup::read(&mut body, name("Server name", NAME));
    body.done()?;
    may_make_one(cx, me).await?;
    let made = backup::restore(cx, me, &file, another_name).await?;
    let db = cx.db.connection().await?;
    came(cx, &db, made.guild, me).await?;
    created(&json!({ "guild": server(&db, made.guild).await?, "defaultChannelId": made.first_channel }))
}
