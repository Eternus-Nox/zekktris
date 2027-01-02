//! Calls, in the voice channels of servers and in DMs
//! (apps/api/src/routes/voice.ts, guilds.ts, services/voice.ts).
//!
//! Sound and pictures go through LiveKit. Here is who is in a call, and what
//! lets them into its room there. One person is in one call at a time, whatever
//! their devices ask for: there is one row for each in voice_states.

mod declining;
pub mod joining;
pub mod leaving;
pub mod moving;
mod ringing;
#[cfg(test)]
mod tests;

use crate::dms::everyone_in;
use crate::lists::distinct;
use crate::refusal::not_found;
use crate::request::{Answer, Cx, Reply, just_ok, ok, ok_with};
use crate::rights::{VIEW_CHANNEL, must_belong, place, places};
use crate::routes::{Route, routes};
use crate::rules::flag;
use crate::signin::{account, anyone, caller};
use hyper::StatusCode;
use leaving::{has_hung_up, leave};
use serde::Serialize;
use serde_json::json;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

pub static ROUTES: &[Route] = routes![
    GET "/api/v1/channels/:channelId/voice/states" => account(of_channel),
    GET "/api/v1/guilds/:guildId/voice/states" => account(of_guild),
    POST "/api/v1/channels/:channelId/voice/join" => caller(joining::join),
    POST "/api/v1/channels/:channelId/voice/state" => account(set_flags),
    DELETE "/api/v1/channels/:channelId/voice" => account(hang_up),
    POST "/api/v1/channels/:channelId/voice/decline" => account(declining::decline),
    POST "/api/v1/call-decline" => anyone(declining::decline_from_a_notification),
    POST "/api/v1/channels/move" => account(moving::move_somebody),
];

row! {
    #[derive(Debug, Clone, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct VoiceState {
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

async fn all_in(db: &Connection, channel: Id) -> Result<Vec<VoiceState>, Failed> {
    db.all(&OF_CHANNEL, [(&channel, Type::INT8)]).await
}

/// The apps hear of changes. With this one, and the next, they catch up on what
/// they have missed.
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
    ok_with("voiceStates", &all_in(&db, channel).await?)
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

/// Whoever has been muted for a while is taken to the channel for people who are
/// away, so it is counted from the first time.
const SET_FLAGS: Query = Query {
    name: "mute and deafen oneself",
    sql: "
UPDATE voice_states SET self_mute = coalesce($2, self_mute), self_deaf = coalesce($3, self_deaf),
  self_mute_at = CASE WHEN $2 THEN coalesce(CASE WHEN self_mute THEN self_mute_at END, $4) WHEN $2 IS NULL THEN self_mute_at END
WHERE user_id = $1 RETURNING user_id, channel_id, guild_id, session_id, self_mute, self_deaf",
};

/// Their app stops the microphone, or the sound. This is for the others to see.
async fn set_flags(cx: &Cx, me: Id) -> Answer {
    let channel = cx.path_id("channelId")?;
    let mut sent = cx.body().await?;
    let (mute, deaf) = (sent.maybe("selfMute", flag), sent.maybe("selfDeaf", flag));
    sent.done()?;
    // Who hears nobody isn't heard either.
    let mute = if deaf == Some(true) { deaf } else { mute };
    let elsewhere = |reason: &str| Ok(Reply { status: StatusCode::CONFLICT, ..ok(&json!({ "ok": false, "reason": reason }))? });
    if mute.is_none() && deaf.is_none() {
        return elsewhere("not in voice");
    }
    let set = [(&me as _, Type::INT8), (&mute as _, Type::BOOL), (&deaf as _, Type::BOOL), (&Millis::now() as _, Type::TIMESTAMPTZ)];
    let state: Option<VoiceState> = cx.db.one(&SET_FLAGS, set).await?;
    match state {
        None => elsewhere("not in voice"),
        Some(state) if state.channel_id != channel => elsewhere("not in this channel"),
        Some(state) => {
            cx.publish("VOICE_STATE_UPDATE", &state.audience(), &state);
            ok_with("voiceState", &state)
        }
    }
}

impl VoiceState {
    fn audience(&self) -> Audience {
        Audience::Channel { channel_id: self.channel_id, guild_id: self.guild_id, but_not: None }
    }
}

/// Only the call in this channel: another of their devices may be in another one
/// by now.
async fn hang_up(cx: &Cx, me: Id) -> Answer {
    let channel = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    let other = everyone_in(&db, channel).await?.into_iter().find(|who| *who != me);
    if let Some(seat) = leave(&cx.app(), &db, me, channel, true).await? {
        has_hung_up(cx, seat, other).await;
    }
    just_ok()
}
