//! Webhooks (apps/api/src/routes/webhooks.ts).

use crate::app::App;
use crate::audit::Deed;
use crate::names::name;
use crate::refusal::{Refusal, bad_request, not_found};
use crate::request::{Answer, Cx, With, created, ok_with};
use crate::rights::{MANAGE_WEBHOOKS, place};
use crate::routes::{Route, routes};
use crate::rules::{or_null, text};
use crate::signin::person;
use crate::words::must_be_decent;
use serde::Serialize;
use serde_json::json;
use zk_core::db::{Connection, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::{js, random, row};

pub const ROUTES: &[Route] = routes![
    GET "/api/v1/channels/:channelId/webhooks" => person(list),
    POST "/api/v1/channels/:channelId/webhooks" => person(make),
];

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct StoredWebhook {
        id: Id,
        channel_id: Id,
        guild_id: Id,
        name: String,
        avatar_url: Option<String>,
        token: String,
        created_by: Option<Id>,
        created_at: Millis,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Webhook {
    avatar_display_url: Option<String>,
    #[serde(flatten)]
    stored: StoredWebhook,
}

impl Webhook {
    fn new(app: &App, stored: StoredWebhook) -> Webhook {
        Webhook { avatar_display_url: stored.avatar_url.as_deref().and_then(|url| app.pictures.address(url)), stored }
    }
}

/// The server of a channel whose webhooks someone may see and change.
async fn server_of(db: &Connection, channel: Id, me: Id) -> Result<Id, Refusal> {
    let place = place(db, channel, me).await?.ok_or_else(|| not_found("Channel"))?;
    let guild = place.guild_id.ok_or_else(|| not_found("Channel"))?;
    if place.kind != "guild_text" {
        return Err(bad_request("Webhooks are only supported on text channels"));
    }
    place.rights.must(MANAGE_WEBHOOKS)?;
    Ok(guild)
}

const WEBHOOKS: Query = Query {
    name: "webhooks",
    sql: "SELECT id, channel_id, guild_id, name, avatar_url, token, created_by, created_at FROM webhooks WHERE channel_id = $1 ORDER BY created_at, id",
};

async fn list(cx: &Cx, me: Id) -> Answer {
    let channel = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    server_of(&db, channel, me).await?;
    let stored: Vec<StoredWebhook> = db.all(&WEBHOOKS, [(&channel, Type::INT8)]).await?;
    ok_with("webhooks", &stored.into_iter().map(|w| Webhook::new(cx, w)).collect::<Vec<_>>())
}

const MAKE: Query = Query {
    name: "make a webhook",
    sql: "
INSERT INTO webhooks (id, channel_id, guild_id, name, avatar_url, token, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)
RETURNING id, channel_id, guild_id, name, avatar_url, token, created_by, created_at",
};

/// Whoever has the token may write in the channel.
async fn make(cx: &Cx, me: Id) -> Answer {
    let channel = cx.path_id("channelId")?;
    let mut body = cx.body().await?;
    let name = body.must("name", name("Webhook name", 1..=80));
    let avatar = body.maybe("avatarUrl", or_null(text(0..=1024))).flatten();
    body.done()?;

    let db = cx.db.connection().await?;
    let guild = server_of(&db, channel, me).await?;
    must_fit(&name)?;
    must_be_decent(&db, &name, "That webhook name contains a word that isn’t allowed.").await?;
    let avatar = avatar.as_deref().map(fitting_avatar).transpose()?.flatten();
    let id = cx.ids.next();
    let tx = cx.db.begin().await?;
    let webhook = [
        (&id as _, Type::INT8),
        (&channel as _, Type::INT8),
        (&guild as _, Type::INT8),
        (&name as _, Type::TEXT),
        (&avatar as _, Type::TEXT),
        (&random::text(32) as _, Type::TEXT),
        (&me as _, Type::INT8),
    ];
    let made: Option<StoredWebhook> = tx.one(&MAKE, webhook).await?;
    let changes = json!({ "channelId": channel, "name": name });
    Deed { guild, by: me, what: "webhook_create", to: ("webhook", Some(id)), changes }.note(cx, &tx).await?;
    tx.commit().await?;
    created(&With("webhook", &made.map(|w| Webhook::new(cx, w))))
}

/// Not too long as JavaScript measures it, nor one that could be taken for a
/// mention.
fn must_fit(name: &str) -> Result<(), Refusal> {
    if js::len16(name) > 80 {
        return Err(bad_request("Webhook name must be 1-80 chars"));
    }
    if name == "everyone" || name == "here" || name.starts_with('@') {
        return Err(bad_request("Webhook name conflicts with reserved mention syntax"));
    }
    Ok(())
}

/// Not whether there is a picture: whoever sees it will notice.
fn fitting_avatar(url: &str) -> Result<Option<&str>, Refusal> {
    let url = js::trim(url);
    if url.is_empty() {
        return Ok(None);
    }
    if js::len16(url) > 1024 {
        return Err(bad_request("Webhook avatar URL must be ≤ 1024 chars"));
    }
    let begins = |with: &str| url.get(..with.len()).is_some_and(|start| start.eq_ignore_ascii_case(with));
    if !["https://", "http://", "/cdn/"].into_iter().any(begins) {
        return Err(bad_request("Webhook avatar URL must be http(s) or a /cdn/ path"));
    }
    Ok(Some(url))
}
