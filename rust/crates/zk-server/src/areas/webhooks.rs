//! Webhooks (apps/api/src/routes/webhooks.ts).

use crate::refusal::{bad_request, not_found};
use crate::request::{Answer, Cx, ok_with};
use crate::rights::{MANAGE_WEBHOOKS, place};
use crate::routes::{Route, routes};
use crate::signin::person;
use serde::Serialize;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

pub const ROUTES: &[Route] = routes![
    GET "/api/v1/channels/:channelId/webhooks" => person(list),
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

const WEBHOOKS: Query = Query {
    name: "webhooks",
    sql: "SELECT id, channel_id, guild_id, name, avatar_url, token, created_by, created_at FROM webhooks WHERE channel_id = $1 ORDER BY created_at, id",
};

async fn list(cx: &Cx, me: Id) -> Answer {
    let channel = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    let place = place(&db, channel, me).await?.filter(|p| p.guild_id.is_some()).ok_or_else(|| not_found("Channel"))?;
    if place.kind != "guild_text" {
        return Err(bad_request("Webhooks are only supported on text channels"));
    }
    place.rights.must(MANAGE_WEBHOOKS)?;
    let stored: Vec<StoredWebhook> = db.all(&WEBHOOKS, [(&channel, Type::INT8)]).await?;
    let shown = |stored: StoredWebhook| Webhook { avatar_display_url: stored.avatar_url.as_deref().and_then(|url| cx.pictures.address(url)), stored };
    ok_with("webhooks", &stored.into_iter().map(shown).collect::<Vec<_>>())
}
