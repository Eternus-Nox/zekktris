//! Who is in which voice channel (apps/api/src/routes/voice.ts, guilds.ts).
//! The apps hear of changes; this is how they catch up on one they missed.

use crate::lists::distinct;
use crate::refusal::not_found;
use crate::request::{Answer, Cx, ok_with};
use crate::rights::{VIEW_CHANNEL, must_belong, place, places};
use crate::routes::{Route, routes};
use crate::signin::person;
use serde::Serialize;
use zk_core::db::{Query, Type};
use zk_core::id::Id;
use zk_core::row;

pub const ROUTES: &[Route] = routes![
    GET "/api/v1/channels/:channelId/voice/states" => person(of_channel),
    GET "/api/v1/guilds/:guildId/voice/states" => person(of_guild),
];

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct VoiceState {
        user_id: Id,
        channel_id: Id,
        guild_id: Option<Id>,
        session_id: String,
        self_mute: bool,
        self_deaf: bool,
    }
}

const OF_CHANNEL: Query = Query {
    name: "voice states of a channel",
    sql: "SELECT user_id, channel_id, guild_id, session_id, self_mute, self_deaf FROM voice_states WHERE channel_id = $1 ORDER BY joined_at, user_id",
};

async fn of_channel(cx: &Cx, me: Id) -> Answer {
    let channel = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    let place = place(&db, channel, me).await?.ok_or_else(|| not_found("Voice channel"))?;
    if place.is_dm() {
        if !place.belongs {
            return Err(not_found("Channel"));
        }
    } else if place.kind != "guild_voice" {
        return Err(not_found("Voice channel"));
    } else if !place.belongs {
        return Err(not_found("Guild"));
    } else if !place.rights.may(VIEW_CHANNEL) {
        return Err(not_found("Voice channel"));
    }
    let states: Vec<VoiceState> = db.all(&OF_CHANNEL, [(&channel, Type::INT8)]).await?;
    ok_with("voiceStates", &states)
}

const OF_GUILD: Query = Query {
    name: "voice states of a server",
    sql: "
SELECT v.user_id, v.channel_id, v.guild_id, v.session_id, v.self_mute, v.self_deaf
FROM voice_states v JOIN channels c ON c.id = v.channel_id
WHERE c.guild_id = $1 AND c.deleted_at IS NULL ORDER BY v.joined_at, v.user_id",
};

async fn of_guild(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let db = cx.db.connection().await?;
    must_belong(&db, guild, me).await?;
    let mut states: Vec<VoiceState> = db.all(&OF_GUILD, [(&guild, Type::INT8)]).await?;
    if !states.is_empty() {
        let channels = distinct(states.iter().map(|v| Some(v.channel_id)));
        // Who is in a channel they can't see is not for them.
        let seen: Vec<Id> = places(&db, &channels, me).await?.iter().filter(|p| p.rights.may(VIEW_CHANNEL)).map(|p| p.id).collect();
        states.retain(|v| seen.contains(&v.channel_id));
    }
    ok_with("voiceStates", &states)
}
