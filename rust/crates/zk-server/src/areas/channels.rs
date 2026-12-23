//! The channels of a server (apps/api/src/routes/channels.ts, and messages.ts
//! for the threads).

use crate::channels::{Channel, channel};
use crate::mutes::must_not_be_muted;
use crate::refusal::{forbidden, not_found, too_often};
use crate::request::{Answer, Cx, just_ok, ok_with};
use crate::rights::{MANAGE_ROLES, SEND_MESSAGES, VIEW_CHANNEL, must_be_free_to_talk, place, seen, view};
use crate::routes::{Route, routes};
use crate::signin::person;
use crate::channels;
use serde::Serialize;
use std::time::Duration;
use tokio::try_join;
use zk_core::db::{Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::{row, time};

pub const ROUTES: &[Route] = routes![
    GET "/api/v1/guilds/:guildId/channels" => person(list),
    GET "/api/v1/channels/:channelId" => person(show),
    GET "/api/v1/channels/:channelId/permissions" => person(overrides),
    GET "/api/v1/channels/:channelId/threads" => person(threads),
    POST "/api/v1/channels/:channelId/typing" => person(typing),
];

/// What is set on a category counts for the channels in it.
const CHANNELS: Query = Query {
    name: "channel list",
    sql: channels!(
        "EXISTS (SELECT 1 FROM permission_overrides WHERE channel_id IN (c.id, around.id))",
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

/// Somebody invisible would give away that they are there. And in a DM nobody
/// hears from someone they have blocked, or who has blocked them.
const SHOWN: Query = Query {
    name: "typing shown",
    sql: "
SELECT 1 FROM users u WHERE u.id = $2 AND u.status <> 'invisible' AND NOT EXISTS (
  SELECT 1 FROM channels c JOIN dm_recipients other ON other.channel_id = c.id AND other.user_id <> $2
  JOIN relationships r ON r.type = 'blocked' AND (r.user_id, r.target_id) IN (($2, other.user_id), (other.user_id, $2))
  WHERE c.id = $1 AND c.type = 'dm'
)",
};

/// The apps say it every three or four seconds at most.
const TYPED: Limit = Limit { name: "typing", most: 10, within: Duration::from_secs(10) };

async fn typing(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    struct TypingStart {
        channel_id: Id,
        guild_id: Option<Id>,
        user_id: Id,
        /// In seconds.
        timestamp: u64,
    }
    let id = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    must_not_be_muted(&db, me).await?;
    let (place, shown) = try_join!(place(&db, id, me), db.any(&SHOWN, [(&id, Type::INT8), (&me, Type::INT8)]))?;
    let place = place.filter(|p| p.guild_id.is_some() || p.is_dm() && p.belongs).ok_or_else(|| not_found("Channel"))?;
    place.rights.must(SEND_MESSAGES)?;
    if let Some(guild) = place.guild_id {
        must_be_free_to_talk(&db, guild, me).await?;
    }
    if shown {
        TYPED.count(&cx.redis, &format!("{me}:{id}")).await.map_err(too_often)?;
        let event = TypingStart { channel_id: id, guild_id: place.guild_id, user_id: me, timestamp: time::unix_ms() / 1000 };
        cx.publish("TYPING_START", &place.audience(), &event);
    }
    just_ok()
}
