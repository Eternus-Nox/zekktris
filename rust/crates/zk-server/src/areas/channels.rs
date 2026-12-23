//! The channels of a server (apps/api/src/routes/channels.ts, and messages.ts
//! for the threads).

use crate::channels::{Channel, channel};
use crate::refusal::{forbidden, not_found};
use crate::request::{Answer, Cx, ok_with};
use crate::rights::{MANAGE_ROLES, VIEW_CHANNEL, place, seen, view};
use crate::routes::{Route, routes};
use crate::signin::person;
use crate::channels;
use serde::Serialize;
use tokio::try_join;
use zk_core::db::{Query, Type};
use zk_core::id::Id;
use zk_core::row;

pub const ROUTES: &[Route] = routes![
    GET "/api/v1/guilds/:guildId/channels" => person(list),
    GET "/api/v1/channels/:channelId" => person(show),
    GET "/api/v1/channels/:channelId/permissions" => person(overrides),
    GET "/api/v1/channels/:channelId/threads" => person(threads),
];

/// What is set on a category counts for the channels in it.
const CHANNELS: Query = Query {
    name: "channel list",
    sql: channels!(
        "EXISTS (SELECT 1 FROM permission_overrides WHERE channel_id = c.id OR channel_id = around.id)",
        "LEFT JOIN channels around ON around.id = c.parent_id AND around.guild_id = c.guild_id AND around.deleted_at IS NULL
WHERE c.guild_id = $1 AND c.deleted_at IS NULL ORDER BY c.position, c.id"
    ),
};

async fn list(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let db = cx.db.connection().await?;
    let (view, channels) = try_join!(view(&db, guild, me, None), db.all(&CHANNELS, [(&guild, Type::INT8)]))?;
    let seen = view.ok_or_else(|| not_found("Guild"))?.channels;
    let mut channels: Vec<Channel> = channels;
    channels.retain(|c| seen.contains(&c.id));
    ok_with("channels", &channels)
}

async fn show(cx: &Cx, me: Id) -> Answer {
    let id = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    let (place, channel) = try_join!(place(&db, id, me), channel(&db, id))?;
    let place = place.filter(|p| p.guild_id.is_some()).ok_or_else(|| not_found("Channel"))?;
    place.rights.must(VIEW_CHANNEL)?;
    ok_with("channel", &channel)
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Override { channel_id: Id, target_type: String, target_id: Id, allow: String, deny: String }
}

const OVERRIDES: Query = Query {
    name: "overrides",
    sql: "
SELECT o.channel_id, o.target_type::text AS target_type, o.target_id, o.allow::text AS allow, o.deny::text AS deny
FROM permission_overrides o WHERE o.channel_id = $1 ORDER BY o.target_type, o.target_id",
};

async fn overrides(cx: &Cx, me: Id) -> Answer {
    let id = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    let place = place(&db, id, me).await?.filter(|p| p.guild_id.is_some()).ok_or_else(|| not_found("Channel"))?;
    // Who can't see a channel has no rights in it, this one included.
    place.rights.must(MANAGE_ROLES)?;
    let overrides: Vec<Override> = db.all(&OVERRIDES, [(&id, Type::INT8)]).await?;
    ok_with("overrides", &overrides)
}

const THREADS: Query = Query {
    name: "threads",
    sql: channels!(
        "false",
        "WHERE c.parent_id = $1 AND c.type = 'public_thread' AND c.deleted_at IS NULL ORDER BY c.thread_archived_at IS NOT NULL, c.id DESC LIMIT 50"
    ),
};

async fn threads(cx: &Cx, me: Id) -> Answer {
    let id = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    if seen(&db, id, me).await?.is_dm() {
        return Err(forbidden("Threads only exist in guild channels"));
    }
    let threads: Vec<Channel> = db.all(&THREADS, [(&id, Type::INT8)]).await?;
    ok_with("threads", &threads)
}
