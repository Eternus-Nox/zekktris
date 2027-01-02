//! Webhooks (apps/api/src/routes/webhooks.ts).

mod cards;
mod writing;

use crate::app::App;
use crate::audit::Deed;
use crate::changes::Changes;
use crate::files;
use crate::names::name;
use crate::refusal::{Refusal, bad_request, not_found};
use crate::request::{Answer, Cx, With, created, nothing, ok_with};
use crate::rights::{MANAGE_WEBHOOKS, place};
use crate::routes::{Route, routes};
use crate::rules::{or_null, text};
use crate::signin::{account, anyone};
use crate::spots::AVATAR;
use crate::store::Stored;
use crate::words::must_be_decent;
use serde::Serialize;
use serde_json::json;
use zk_core::db::{Connection, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::{js, random, row};

pub static ROUTES: &[Route] = routes![
    GET "/api/v1/channels/:channelId/webhooks" => account(list),
    POST "/api/v1/channels/:channelId/webhooks" => account(make),
    PATCH "/api/v1/webhooks/:webhookId" => account(change),
    DELETE "/api/v1/webhooks/:webhookId" => account(remove),
    POST "/api/v1/webhooks/:webhookId/avatar" => account(show),
    POST "/api/webhooks/:webhookId/:token" => anyone(writing::write),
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
    let avatar = body.unless_null("avatarUrl", text(0..=1024));
    body.done()?;

    let db = cx.db.connection().await?;
    let guild = server_of(&db, channel, me).await?;
    must_fit(&db, &name).await?;
    let avatar = avatar.as_deref().map(|url| fitting_avatar(cx, url)).transpose()?.flatten();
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
    Deed { guild, by: Some(me), what: "webhook_create", to: ("webhook", Some(id)), changes }.note(cx, &tx).await?;
    tx.commit().await?;
    created(&With("webhook", &made.map(|w| Webhook::new(cx, w))))
}

const WEBHOOK: Query = Query {
    name: "webhook",
    sql: "SELECT id, channel_id, guild_id, name, avatar_url, token, created_by, created_at FROM webhooks WHERE id = $1",
};
const HOLD: Query = Query {
    name: "hold a webhook",
    sql: "SELECT id, channel_id, guild_id, name, avatar_url, token, created_by, created_at FROM webhooks WHERE id = $1 FOR UPDATE",
};

/// One that they may change. `found`: with `HOLD` in a transaction only, or
/// everybody who shares the connection would wait for it too.
async fn theirs(db: &Connection, found: &Query, id: Id, me: Id) -> Result<StoredWebhook, Refusal> {
    let webhook: StoredWebhook = db.one(found, [(&id, Type::INT8)]).await?.ok_or_else(|| not_found("Webhook"))?;
    server_of(db, webhook.channel_id, me).await?;
    Ok(webhook)
}

async fn change(cx: &Cx, me: Id) -> Answer {
    let id = cx.path_id("webhookId")?;
    let mut body = cx.body().await?;
    let name = body.maybe("name", name("Webhook name", 1..=80));
    let avatar = body.maybe("avatarUrl", or_null(text(0..=1024)));
    body.done()?;
    save(cx, me, id, name, avatar, None).await
}

async fn show(cx: &Cx, me: Id) -> Answer {
    let id = cx.path_id("webhookId")?;
    theirs(&cx.db.connection().await?, &WEBHOOK, id, me).await?;
    let picture = cx.spot_picture(me, &AVATAR, "Avatar").await?;
    let address = picture.address.clone();
    save(cx, me, id, None, Some(Some(address)), Some(picture)).await
}

const CHANGE: Query = Query {
    name: "change a webhook",
    sql: "
UPDATE webhooks w SET (name, avatar_url) = (SELECT name, avatar_url FROM jsonb_populate_record(w, $2)) WHERE id = $1
RETURNING id, channel_id, guild_id, name, avatar_url, token, created_by, created_at",
};

/// `picture`: the one at that address, if it is new.
async fn save(cx: &Cx, me: Id, id: Id, name: Option<String>, avatar: Option<Option<String>>, picture: Option<Stored>) -> Answer {
    let tx = cx.db.begin().await?;
    let before = theirs(&tx, &HOLD, id, me).await?;
    let mut noted = json!({ "channelId": before.channel_id });
    if let Some(name) = &name {
        must_fit(&tx, name).await?;
        noted["newName"] = json!(name);
    }
    let mut changes = Changes::default();
    changes.set("name", name);
    if let Some(avatar) = avatar {
        changes.set("avatarUrl", Some(avatar.as_deref().map(|url| fitting_avatar(cx, url)).transpose()?.flatten()));
    }
    if !changes.has("name") && !changes.has("avatarUrl") {
        return ok_with("webhook", &Webhook::new(cx, before));
    }
    let now: Option<StoredWebhook> = tx.one(&CHANGE, [(&id, Type::INT8), (&changes.columns(), Type::JSONB)]).await?;
    Deed { guild: before.guild_id, by: Some(me), what: "webhook_update", to: ("webhook", Some(id)), changes: noted }.note(cx, &tx).await?;
    if let Some(picture) = picture {
        picture.stays();
    }
    tx.commit().await?;
    files::replaced(&cx.app(), &changes, [("avatarUrl", before.avatar_url)]);
    ok_with("webhook", &now.map(|w| Webhook::new(cx, w)))
}

const REMOVE: Query = Query { name: "remove a webhook", sql: "DELETE FROM webhooks WHERE id = $1" };

async fn remove(cx: &Cx, me: Id) -> Answer {
    let id = cx.path_id("webhookId")?;
    let tx = cx.db.begin().await?;
    let gone = theirs(&tx, &HOLD, id, me).await?;
    tx.run(&REMOVE, [(&id, Type::INT8)]).await?;
    let changes = json!({ "channelId": gone.channel_id, "name": gone.name });
    Deed { guild: gone.guild_id, by: Some(me), what: "webhook_delete", to: ("webhook", Some(id)), changes }.note(cx, &tx).await?;
    tx.commit().await?;
    files::remove(&cx.app(), Vec::new(), gone.avatar_url.into_iter().collect());
    nothing()
}

/// Not too long as JavaScript measures it, nor one that could be taken for a
/// mention, and without words that nobody is to read.
async fn must_fit(db: &Connection, name: &str) -> Result<(), Refusal> {
    if js::len16(name) > 80 {
        return Err(bad_request("Webhook name must be 1-80 chars"));
    }
    if name == "everyone" || name == "here" || name.starts_with('@') {
        return Err(bad_request("Webhook name conflicts with reserved mention syntax"));
    }
    must_be_decent(db, name, "That webhook name contains a word that isn’t allowed.").await
}

fn begins_with(url: &str, one_of: &[&str]) -> bool {
    one_of.iter().any(|with| url.get(..with.len()).is_some_and(|start| start.eq_ignore_ascii_case(with)))
}

/// Not whether there is a picture: whoever sees it will notice.
fn fitting_avatar(cx: &Cx, url: &str) -> Result<Option<String>, Refusal> {
    let url = js::trim(url);
    if url.is_empty() {
        return Ok(None);
    }
    if js::len16(url) > 1024 {
        return Err(bad_request("Webhook avatar URL must be ≤ 1024 chars"));
    }
    if !begins_with(url, &["https://", "http://", "/cdn/"]) {
        return Err(bad_request("Webhook avatar URL must be http(s) or a /cdn/ path"));
    }
    Ok(Some(cx.pictures.stored(url).into_owned()))
}
