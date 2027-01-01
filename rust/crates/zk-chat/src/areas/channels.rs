//! The channels of a server (apps/api/src/routes/channels.ts, and messages.ts
//! for the threads).

mod changes;
mod exceptions;
pub mod order;
mod threads;

use crate::channels::{Channel, channel};
use crate::mutes::must_not_be_muted;
use crate::refusal::{not_found, too_often};
use crate::request::{Answer, Cx, just_ok, ok, ok_with};
use crate::rights::{Rights, SEND_MESSAGES, VIEW_CHANNEL, must_be_free_to_talk, place, view};
use crate::routes::{Route, routes};
use crate::signin::account;
use crate::channels;
use serde::Serialize;
use std::time::Duration;
use tokio::try_join;
use zk_core::db::{Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::time;

pub static ROUTES: &[Route] = routes![
    GET "/api/v1/guilds/:guildId/channels" => account(list),
    POST "/api/v1/guilds/:guildId/channels" => account(changes::create),
    PATCH "/api/v1/guilds/:guildId/channels/positions" => account(order::reorder),
    GET "/api/v1/channels/:channelId" => account(show),
    PATCH "/api/v1/channels/:channelId" => account(changes::change),
    DELETE "/api/v1/channels/:channelId" => account(changes::remove),
    GET "/api/v1/channels/:channelId/permissions" => account(exceptions::all),
    DELETE "/api/v1/channels/:channelId/permissions" => account(exceptions::remove_all),
    PUT "/api/v1/channels/:channelId/permissions/:targetId" => account(exceptions::set),
    DELETE "/api/v1/channels/:channelId/permissions/:targetId" => account(exceptions::remove),
    GET "/api/v1/channels/:channelId/threads" => account(threads::all),
    POST "/api/v1/channels/:channelId/archive" => account(threads::archive),
    POST "/api/v1/channels/:channelId/unarchive" => account(threads::unarchive),
    POST "/api/v1/channels/:channelId/resolve" => account(threads::resolve),
    POST "/api/v1/channels/:channelId/unresolve" => account(threads::unresolve),
    POST "/api/v1/channels/:channelId/typing" => account(typing),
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

/// With what they may do, so that the apps offer nothing that would be refused.
async fn list(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    struct Seen { #[serde(flatten)] channel: Channel, permissions: Rights }
    #[derive(Serialize)]
    struct List { permissions: Rights, channels: Vec<Seen> }

    let guild = cx.path_id("guildId")?;
    let db = cx.db.connection().await?;
    let (view, channels) = try_join!(view(&db, guild, me, None), db.all(&CHANNELS, [(&guild, Type::INT8)]))?;
    let view = view.ok_or_else(|| not_found("Guild"))?;
    let seen = |channel: Channel| view.channels.get(&channel.id).map(|rights| Seen { channel, permissions: rights.spelled_out() });
    ok(&List { permissions: view.rights, channels: channels.into_iter().filter_map(seen).collect() })
}

async fn show(cx: &Cx, me: Id) -> Answer {
    let id = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    let (place, channel) = try_join!(place(&db, id, me), channel(&db, id))?;
    let place = place.filter(|p| p.guild_id.is_some()).ok_or_else(|| not_found("Channel"))?;
    place.rights.must(VIEW_CHANNEL)?;
    ok_with("channel", &channel)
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
