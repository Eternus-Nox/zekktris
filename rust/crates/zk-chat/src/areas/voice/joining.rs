//! Coming into a call (apps/api/src/services/voice.ts, joins.ts).

use super::leaving::{Since, count, count_time, has_hung_up, leave};
use super::ringing::ring;
use super::{VoiceState, all_in};
use crate::app::App;
use crate::calls::{Seat, shut_out};
use crate::declines::Ringing;
use crate::dms::mine;
use crate::family::{kept_apart, limits};
use crate::livekit::{Sources, room};
use crate::old_passes::look_after;
use crate::open_to;
use crate::refusal::{Refusal, forbidden, not_found};
use crate::request::{Answer, Cx, ok};
use crate::rights::{CONNECT, Place, VIEW_CHANNEL, must_be_free_to_join, place};
use crate::servers::end_calls;
use crate::signin::{SignIn, must_still_be};
use crate::speaking::{left_to_one, may_send};
use serde::Serialize;
use std::sync::Arc;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Millis, Query, Type, despite_deadlocks};
use zk_core::id::Id;
use zk_core::row;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Joined<'a> {
    voice_state: &'a VoiceState,
    /// Of everybody there: the app may have missed somebody.
    channel_voice_states: &'a [VoiceState],
    #[serde(flatten)]
    pass: Pass<'a>,
}

pub async fn join(cx: &Cx, sign_in: SignIn) -> Answer {
    let (channel, me) = (cx.path_id("channelId")?, sign_in.who);
    let (app, db) = (cx.app(), cx.db.connection().await?);
    let nowhere = || not_found("Voice channel");
    let place = place(&db, channel, me).await?.ok_or_else(nowhere)?;
    let mut other = None;
    match &*place.kind {
        "dm" | "group_dm" => other = must_be_let_call(&db, channel, me).await?,
        "guild_voice" => must_be_let_in(&db, &place, me).await?,
        _ => return Err(nowhere()),
    }
    must_not_be_kept_out(&db, me).await?;

    let state = VoiceState { user_id: me, channel_id: channel, guild_id: place.guild_id, session_id: new_session(cx.ids.next()), self_mute: false, self_deaf: false };
    let Seated { before, called } = despite_deadlocks(|| sit_down(&app, &state, place.kind == "dm")).await?;
    match &before {
        Some((_, since)) => count_time(&app, me, since.joined_at),
        None => count(&app, me, 1, 0),
    }
    let left = before.map(|(seat, _)| seat).filter(|seat| seat.channel_id != channel);
    if let Some(seat) = left {
        look_after(&app, &[seat]);
        has_hung_up(&app, seat, None).await;
    }
    cx.publish("VOICE_STATE_UPDATE", &state.audience(), &state);

    let sources = stays_only_if(&app, &db, (channel, place.guild_id), me, may_be_there(&db, channel, &sign_in).await).await?;
    let sources = left_to_one(&db, me, sources).await?;
    let everyone = all_in(&db, channel).await?;
    if let Some(other) = other {
        // If they have called, that they are answered. It comes to them this way
        // even if a gateway has missed that they are in the DM.
        cx.publish("VOICE_STATE_UPDATE", &Audience::User { user_id: other }, &state);
        let is_there = everyone.iter().any(|state| state.user_id == other);
        if let Some(CalledAt { since }) = called.filter(|_| !is_there) {
            cx.tasks.run(ring(app.clone(), Ringing { whom: other, dm: channel, caller: me, since }));
        }
    }
    ok(&Joined { voice_state: &state, channel_voice_states: &everyone, pass: pass(cx, place.guild_id, channel, me, sources) })
}

/// `vc-` and the id in base 36.
fn new_session(id: Id) -> String {
    let digits = std::iter::successors(Some(id.0), |rest| Some(rest / 36)).take_while(|rest| *rest > 0);
    let digits: Vec<char> = digits.filter_map(|rest| char::from_digit((rest % 36) as u32, 36)).collect();
    format!("vc-{}", digits.into_iter().rev().collect::<String>())
}

// ── Whether they may ────────────────────────────────────────────────────────

const MAY_CALL: Query = Query {
    name: "may call somebody",
    sql: concat!(
        "SELECT 1 FROM users u WHERE u.id = $1 AND (",
        open_to!("$2"),
        " OR EXISTS (SELECT 1 FROM voice_states WHERE channel_id = $3 AND user_id <> $2)
  AND NOT EXISTS (SELECT 1 FROM relationships WHERE type = 'blocked' AND (user_id, target_id) IN ((u.id, $2), ($2, u.id))))"
    ),
};

/// To call is like writing to somebody for the first time. Whoever has been
/// called may always answer, but for a block, and the limits of either. In a DM
/// of two: the one to call.
async fn must_be_let_call(db: &Connection, dm: Id, me: Id) -> Result<Option<Id>, Refusal> {
    let Some(other) = mine(db, dm, me).await?.other else { return Ok(None) };
    let may = db.any(&MAY_CALL, [(&other, Type::INT8), (&me, Type::INT8), (&dm, Type::INT8)]).await?;
    if may && !kept_apart(db, me, &[other]).await?.contains(&other) { Ok(Some(other)) } else { Err(not_found("Voice channel")) }
}

async fn must_be_let_in(db: &Connection, place: &Place, me: Id) -> Result<(), Refusal> {
    let guild = place.guild_id.filter(|_| place.belongs).ok_or_else(|| not_found("Guild"))?;
    if !place.rights.may(VIEW_CHANNEL) {
        return Err(not_found("Voice channel"));
    }
    if !place.rights.may(CONNECT) {
        return Err(forbidden("Cannot join this voice channel"));
    }
    must_be_free_to_join(db, guild, me).await
}

/// By a guardian, and out of every call.
pub async fn must_not_be_kept_out(db: &Connection, me: Id) -> Result<(), Refusal> {
    let allowed = limits(db, &[me]).await?.get(&me).is_none_or(|l| l.allow_voice);
    if allowed { Ok(()) } else { Err(forbidden("Voice calls are restricted by your parent")) }
}

/// Nobody speaks in there: it is switched off, or people are put there while
/// they are away.
const IS_QUIET: Query = Query {
    name: "is a channel quiet",
    sql: "SELECT 1 FROM channels c JOIN guilds g ON g.id = c.guild_id WHERE c.id = $1 AND (c.voice_disabled OR g.afk_channel_id = c.id)",
};

/// Whether they still may be in a call, and what they may send there.
async fn may_be_there(db: &Connection, channel: Id, me: &SignIn) -> Result<Sources, Refusal> {
    must_still_be(db, me).await?;
    let place = place(db, channel, me.who).await?.ok_or_else(|| not_found("Voice channel"))?;
    if place.is_dm() {
        must_be_let_call(db, channel, me.who).await?;
        return Ok(Sources::ALL);
    }
    must_be_let_in(db, &place, me.who).await?;
    Ok(may_send(place.rights, db.any(&IS_QUIET, [(&channel, Type::INT8)]).await?))
}

/// For whoever has just taken a seat in a call or on a stage, looked at once
/// more. They may have been banned, thrown out, blocked or silenced meanwhile, or
/// have lost the channel, and nobody found a seat to take from them yet. They get
/// no pass then.
pub async fn stays_only_if<T>(
    app: &Arc<App>,
    db: &Connection,
    (channel, guild): (Id, Option<Id>),
    who: Id,
    may_stay: Result<T, Refusal>,
) -> Result<T, Refusal> {
    if may_stay.is_ok() {
        return may_stay;
    }
    if let Some(guild) = guild {
        end_calls(app, db, guild, who).await?;
    } else if let Some(seat) = leave(app, db, who, channel, false).await? {
        shut_out(app, vec![seat]);
        has_hung_up(app, seat, None).await;
    }
    may_stay
}

// ── The seat ────────────────────────────────────────────────────────────────

struct Seated {
    /// Where they were until now.
    before: Option<(Seat, Since)>,
    /// In a DM of two.
    called: Option<CalledAt>,
}

row! {
    struct CalledAt { since: Millis }
}

const SIT_DOWN: Query = Query {
    name: "sit down in a call",
    sql: "INSERT INTO voice_states (user_id, channel_id, guild_id, session_id) VALUES ($1, $2, $3, $4) ON CONFLICT (user_id) DO NOTHING RETURNING 1",
};

/// If two of their devices do this at once, each gets to know where they were
/// before it, and tells the others there.
const CHANGE_SEATS: Query = Query {
    name: "go from one call to another",
    sql: "
UPDATE voice_states seat SET channel_id = $2, guild_id = $3, session_id = $4, self_mute = false, self_deaf = false, joined_at = $5, moved_from_channel_id = NULL
FROM (SELECT * FROM voice_states WHERE user_id = $1 FOR UPDATE) before
WHERE seat.user_id = before.user_id RETURNING before.user_id, before.channel_id, before.guild_id, before.joined_at",
};

/// Whoever else comes in, or leaves (leaving.rs), waits. By itself: a statement
/// that had to wait still counts who was there when it began.
const HOLD: Query = Query { name: "hold a dm", sql: "SELECT 1 FROM channels WHERE id = $1 FOR NO KEY UPDATE" };

/// Whoever is alone calls, whatever is left over from a call that nobody ended.
/// Whoever comes in after them answers.
const CALL: Query = Query {
    name: "call or answer",
    sql: "
UPDATE channels c SET
  dm_active_call_started_at = CASE WHEN alone THEN at ELSE coalesce(c.dm_active_call_started_at, at) END,
  dm_active_call_initiator_id = CASE WHEN alone THEN $2 ELSE coalesce(c.dm_active_call_initiator_id, $2) END,
  dm_active_call_answered_at = CASE WHEN alone THEN NULL
    WHEN c.dm_active_call_started_at IS NOT NULL AND c.dm_active_call_initiator_id IS DISTINCT FROM $2 THEN coalesce(c.dm_active_call_answered_at, at)
    ELSE c.dm_active_call_answered_at END
FROM (SELECT count(*) <= 1 AS alone, statement_timestamp() AS at FROM voice_states WHERE channel_id = $1) now
WHERE c.id = $1 RETURNING c.dm_active_call_started_at AS since",
};

async fn sit_down(app: &App, state: &VoiceState, between_two: bool) -> Result<Seated, Failed> {
    let (who, channel) = (state.user_id, state.channel_id);
    let tx = app.db.begin().await?;
    let seat = [(&who as _, Type::INT8), (&channel as _, Type::INT8), (&state.guild_id as _, Type::INT8), (&state.session_id as _, Type::TEXT)];
    let before = loop {
        if tx.any(&SIT_DOWN, seat.clone()).await? {
            break None;
        }
        let [who, channel, guild, session] = seat.clone();
        // None if they have just left. Then once more.
        let before = tx.one(&CHANGE_SEATS, [who, channel, guild, session, (&Millis::now() as _, Type::TIMESTAMPTZ)]).await?;
        if before.is_some() {
            break before;
        }
    };
    let mut called = None;
    if between_two {
        tx.run(&HOLD, [(&channel, Type::INT8)]).await?;
        called = tx.one(&CALL, [(&channel, Type::INT8), (&who, Type::INT8)]).await?;
    }
    tx.commit().await?;
    Ok(Seated { before, called })
}

// ── What lets them into the room ────────────────────────────────────────────

/// What an app goes to LiveKit with, and where that is. Nothing where voice
/// isn't set up: then one is seen in a call, and that is all.
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pass<'a> {
    token: Option<String>,
    ws_url: Option<&'a str>,
}

pub fn pass(app: &App, guild: Option<Id>, channel: Id, who: Id, sources: Sources) -> Pass<'_> {
    let Some(passes) = &app.passes else { return Pass::default() };
    Pass { token: Some(passes.for_room(&room(guild, channel), who, sources, Millis::now())), ws_url: Some(&passes.address) }
}
