//! Moving somebody to another voice channel of the server. Their app goes there
//! by itself when it hears of it (apps/api/src/services/voice.ts).

use super::VoiceState;
use crate::app::App;
use crate::calls::{Seat, has_left, put_out};
use crate::refusal::{bad_request, conflict, not_found};
use crate::request::{Answer, Cx, With, ok, ok_with};
use crate::rights::{CONNECT, MOVE_MEMBERS, VIEW_CHANNEL, any_place, place};
use serde::Serialize;
use tokio::try_join;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;

const STATE: Query = Query {
    name: "voice state of somebody",
    sql: "SELECT user_id, channel_id, guild_id, session_id, self_mute, self_deaf FROM voice_states WHERE user_id = $1",
};

/// Where they were first is kept: an app that doesn't follow hangs up there
/// (leaving.rs).
const MOVE: Query = Query {
    name: "move somebody",
    sql: "
UPDATE voice_states SET channel_id = $3, session_id = $4, moved_from_channel_id = coalesce(moved_from_channel_id, channel_id),
  self_mute_at = CASE WHEN NOT $5 THEN self_mute_at END
WHERE user_id = $1 AND channel_id = $2 RETURNING user_id, channel_id, guild_id, session_id, self_mute, self_deaf",
};

/// Somebody who is in another channel now. Nobody knows yet.
pub struct Moved {
    pub from: Seat,
    state: VoiceState,
}

/// `None` if they have left since, or are in another call. `anew`: how long they
/// have been muted is counted from the beginning.
pub async fn take(app: &App, db: &Connection, from: Seat, to: Id, anew: bool) -> Result<Option<Moved>, Failed> {
    let moved = [
        (&from.user_id as _, Type::INT8),
        (&from.channel_id as _, Type::INT8),
        (&to as _, Type::INT8),
        (&app.ids.next().to_string() as _, Type::TEXT),
        (&anew as _, Type::BOOL),
    ];
    Ok(db.one(&MOVE, moved).await?.map(|state| Moved { from, state }))
}

impl Moved {
    /// When LiveKit has put them out. Whoever sees both channels only gets to
    /// know where they are now: their own app would hang up when it hears that
    /// they have left.
    pub fn tell(&self, app: &App) {
        #[derive(Serialize)]
        struct Now<'a> {
            #[serde(flatten)]
            state: &'a VoiceState,
            moved: bool,
        }
        let Moved { from, state } = self;
        let only_the_old = Audience::Channel { channel_id: from.channel_id, guild_id: from.guild_id, but_not: Some(state.channel_id) };
        app.publish("VOICE_STATE_UPDATE", &only_the_old, &has_left(*from));
        app.publish("VOICE_STATE_UPDATE", &state.audience(), &Now { state, moved: true });
    }
}

pub async fn move_somebody(cx: &Cx, me: Id) -> Answer {
    let mut sent = cx.body().await?;
    let (who, to) = (sent.id("userId"), sent.id("channelId"));
    sent.done()?;
    let db = cx.db.connection().await?;
    let there: Option<VoiceState> = db.one(&STATE, [(&who, Type::INT8)]).await?;
    let from = match &there {
        Some(state) => any_place(&db, state.channel_id, me).await?,
        None => None,
    };
    // Who is in a call is only for those to know who can see it.
    let (Some(state), Some(from)) = (there, from.filter(|p| p.rights.may(VIEW_CHANNEL))) else {
        return Err(bad_request("User is not in voice"));
    };
    let Some(guild) = state.guild_id else { return Err(bad_request("Cannot move users in DM calls")) };
    if state.channel_id == to {
        return ok_with("voiceState", &state);
    }
    let (mine, theirs) = try_join!(place(&db, to, me), place(&db, to, who))?;
    let (mine, theirs) = mine.zip(theirs).filter(|(p, _)| p.kind == "guild_voice").ok_or_else(|| not_found("Voice channel"))?;
    if mine.guild_id != Some(guild) {
        return Err(bad_request("Cross-guild moves are not allowed"));
    }
    from.rights.must(MOVE_MEMBERS)?;
    mine.rights.must(CONNECT)?;
    if !theirs.rights.may(VIEW_CHANNEL) || !theirs.rights.may(CONNECT) {
        return Err(bad_request("That member cannot access the destination channel"));
    }
    let seat = Seat { user_id: who, channel_id: from.id, guild_id: Some(guild) };
    let moved = take(cx, &db, seat, to, false).await?.ok_or_else(|| conflict("That member left or changed voice channels"))?;
    drop(db);
    put_out(&cx.app(), &[seat]).await;
    moved.tell(cx);
    ok(&With("voiceState", &moved.state))
}
