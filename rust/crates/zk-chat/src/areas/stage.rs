//! Stages: a few speak, the others listen and can ask to
//! (apps/api/src/routes/stage.ts, services/stage.ts).

use super::channels::order::tell;
use super::voice::joining::{Pass, must_not_be_kept_out, pass, stays_only_if};
use crate::calls::{Participant, Seat, participants, show_stage};
use crate::channels::{Channel, channel};
use crate::livekit::{Sources, room};
use crate::mutes::muted_among;
use crate::old_passes::look_after;
use crate::refusal::{Refusal, bad_request, internal, not_found};
use crate::request::{Answer, Cx, With, nothing, ok};
use crate::rights::{CONNECT, MANAGE_CHANNELS, Place, Rights, VIEW_CHANNEL, any_place, must_be_free_to_join};
use crate::routes::{Route, routes};
use crate::rules::{flag, or_null, text};
use crate::signin::{SignIn, must_still_be, person, sign_in};
use crate::speaking::left_to_one;
use serde::Serialize;
use tokio::try_join;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;
use zk_core::js::{len16, trim};

pub const ROUTES: &[Route] = routes![
    GET "/api/v1/channels/:channelId/stage" => person(show),
    POST "/api/v1/channels/:channelId/stage/join" => sign_in(join),
    POST "/api/v1/channels/:channelId/stage/leave" => person(leave),
    POST "/api/v1/channels/:channelId/stage/hand" => person(raise_hand),
    DELETE "/api/v1/channels/:channelId/stage/hand" => person(lower_hand),
    POST "/api/v1/channels/:channelId/stage/speakers" => person(let_speak),
    PATCH "/api/v1/channels/:channelId/stage/topic" => person(set_topic),
];

#[derive(Serialize)]
struct Stage {
    channel: Channel,
    participants: Vec<Participant>,
}

/// Of a deleted channel too, as Node does it.
async fn show(cx: &Cx, me: Id) -> Answer {
    let id = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    let (channel, place, participants) =
        try_join!(channel(&db, id), any_place(&db, id, me), participants(&db, id))?;
    let channel = channel.ok_or_else(|| not_found("Channel"))?;
    if channel.kind != "guild_stage" {
        return Err(bad_request("Not a stage channel"));
    }
    if !place.is_some_and(|p| p.rights.may(VIEW_CHANNEL)) {
        return Err(not_found("Channel"));
    }
    ok(&Stage { channel, participants })
}

/// One that was deleted as well. The second is its server.
async fn stage(db: &Connection, id: Id, me: Id) -> Result<(Place, Id), Refusal> {
    let place = any_place(db, id, me).await?.ok_or_else(|| not_found("Channel"))?;
    if place.kind != "guild_stage" {
        return Err(bad_request("Not a stage channel"));
    }
    let guild = place.guild_id.ok_or_else(|| internal("a stage without a server"))?;
    Ok((place, guild))
}

// ── Coming and going ────────────────────────────────────────────────────────

#[derive(Serialize)]
struct Joined<'a> {
    participant: &'a Participant,
    #[serde(flatten)]
    pass: Pass<'a>,
}

/// The apps come in again to get a pass that fits, when somebody has let them
/// speak or listen: they are where they were, and only the pass is new.
pub async fn join(cx: &Cx, sign_in: SignIn) -> Answer {
    let (id, me) = (cx.path_id("channelId")?, sign_in.who);
    let (app, db) = (cx.app(), cx.db.connection().await?);
    let (rights, guild) = must_be_let_in(&db, id, me).await?;
    must_not_be_kept_out(&db, me).await?;
    // Whoever comes first and runs the stage has nobody who could let them
    // speak. Not if they may send nothing.
    let hosts = rights.may(MANAGE_CHANNELS) && left_to_one(&db, me, Sources::ALL).await? != Sources::NONE;
    let participant = sit_down(&db, id, me, hosts).await?;
    show_stage(cx, &db, id, Some(guild)).await?;
    stays_only_if(&app, &db, (id, Some(guild)), me, may_be_there(&db, id, &sign_in).await).await?;
    let sources = if participant.is_speaker { left_to_one(&db, me, Sources::ALL).await? } else { Sources::NONE };
    ok(&Joined { participant: &participant, pass: pass(cx, Some(guild), id, me, sources) })
}

async fn must_be_let_in(db: &Connection, id: Id, me: Id) -> Result<(Rights, Id), Refusal> {
    let (Place { rights, .. }, guild) = stage(db, id, me).await?;
    if !rights.may(VIEW_CHANNEL) {
        return Err(not_found("Channel"));
    }
    rights.must(CONNECT)?;
    must_be_free_to_join(db, guild, me).await?;
    Ok((rights, guild))
}

async fn may_be_there(db: &Connection, id: Id, me: &SignIn) -> Result<(), Refusal> {
    must_still_be(db, me).await?;
    must_be_let_in(db, id, me.who).await.map(|_| ())
}

/// `$3`: they run it, and speak if they are the first.
const SIT_DOWN: Query = Query {
    name: "sit down at a stage",
    sql: "
INSERT INTO stage_participants (channel_id, user_id, is_speaker)
SELECT $1, $2, $3 AND NOT EXISTS (SELECT 1 FROM stage_participants WHERE channel_id = $1)
ON CONFLICT DO NOTHING RETURNING channel_id, user_id, is_speaker, hand_raised, joined_at",
};

const THEIRS: Query = Query {
    name: "somebody at a stage",
    sql: "SELECT channel_id, user_id, is_speaker, hand_raised, joined_at FROM stage_participants WHERE channel_id = $1 AND user_id = $2",
};

/// Two of their devices may do this at once.
async fn sit_down(db: &Connection, id: Id, me: Id, hosts: bool) -> Result<Participant, Failed> {
    loop {
        if let Some(new) = db.one(&SIT_DOWN, [(&id as _, Type::INT8), (&me as _, Type::INT8), (&hosts as _, Type::BOOL)]).await? {
            return Ok(new);
        }
        // None if they have just left. Then once more.
        if let Some(there) = db.one(&THEIRS, [(&id, Type::INT8), (&me, Type::INT8)]).await? {
            return Ok(there);
        }
    }
}

const LEAVE: Query = Query { name: "leave a stage", sql: "DELETE FROM stage_participants WHERE channel_id = $1 AND user_id = $2 RETURNING 1" };

/// Always possible, whatever they may do in there by now.
pub(super) async fn leave(cx: &Cx, me: Id) -> Answer {
    let id = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    let (_, guild) = stage(&db, id, me).await?;
    if db.any(&LEAVE, [(&id, Type::INT8), (&me, Type::INT8)]).await? {
        look_after(&cx.app(), &[Seat { user_id: me, channel_id: id, guild_id: Some(guild) }]);
    }
    show_stage(cx, &db, id, Some(guild)).await?;
    nothing()
}

// ── Who speaks ──────────────────────────────────────────────────────────────

/// Whoever speaks already has nothing to ask for.
const RAISE_HAND: Query = Query {
    name: "ask to speak",
    sql: "UPDATE stage_participants SET hand_raised = CASE WHEN is_speaker THEN hand_raised ELSE $3 END WHERE channel_id = $1 AND user_id = $2 RETURNING 1",
};

async fn raise_hand(cx: &Cx, me: Id) -> Answer {
    set_hand(cx, me, true).await
}

async fn lower_hand(cx: &Cx, me: Id) -> Answer {
    set_hand(cx, me, false).await
}

async fn set_hand(cx: &Cx, me: Id, raised: bool) -> Answer {
    let id = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    let (_, guild) = stage(&db, id, me).await?;
    if !db.any(&RAISE_HAND, [(&id as _, Type::INT8), (&me as _, Type::INT8), (&raised as _, Type::BOOL)]).await? {
        return Err(not_found("Stage participant"));
    }
    show_stage(cx, &db, id, Some(guild)).await?;
    nothing()
}

/// Whoever may speak doesn't have to ask any more.
const LET_SPEAK: Query = Query {
    name: "let somebody speak",
    sql: "
UPDATE stage_participants SET is_speaker = $3, hand_raised = hand_raised AND NOT $3
WHERE channel_id = $1 AND user_id = $2 RETURNING channel_id, user_id, is_speaker, hand_raised, joined_at",
};

/// Or only listen, from now on.
pub(super) async fn let_speak(cx: &Cx, me: Id) -> Answer {
    let id = cx.path_id("channelId")?;
    let mut sent = cx.body().await?;
    let (who, speaks) = (sent.id("userId"), sent.must("isSpeaker", flag));
    sent.done()?;
    let db = cx.db.connection().await?;
    let (place, guild) = stage(&db, id, me).await?;
    place.rights.must(MANAGE_CHANNELS)?;
    let gone = || not_found("Stage participant");
    if !db.any(&THEIRS, [(&id, Type::INT8), (&who, Type::INT8)]).await? {
        return Err(gone());
    }
    if speaks && !muted_among(&db, &[who]).await?.is_empty() {
        return Err(bad_request("That account is muted by staff and can't speak."));
    }
    let there: Option<Participant> = db.one(&LET_SPEAK, [(&id as _, Type::INT8), (&who as _, Type::INT8), (&speaks as _, Type::BOOL)]).await?;
    let there = there.ok_or_else(gone)?;
    let sources = if speaks { left_to_one(&db, who, Sources::ALL).await? } else { Sources::NONE };
    drop(db);
    if !speaks {
        look_after(&cx.app(), &[Seat { user_id: who, channel_id: id, guild_id: Some(guild) }]);
    }
    // It goes by the pass they came in with. If they aren't in the room yet,
    // they get one that fits.
    if let Some(livekit) = &cx.livekit
        && let Err(why) = livekit.may_send(&room(Some(guild), id), who, sources).await
    {
        log!(Warn, "telling LiveKit who speaks on a stage failed", userId = who, channelId = id, err = why);
    }
    show_stage(cx, &cx.db.connection().await?, id, Some(guild)).await?;
    ok(&With("participant", &there))
}

// ── What it is about ────────────────────────────────────────────────────────

const LONGEST_TOPIC: usize = 1024;

const SET_TOPIC: Query = Query { name: "topic of a stage", sql: "UPDATE channels SET topic = $2 WHERE id = $1" };

async fn set_topic(cx: &Cx, me: Id) -> Answer {
    let id = cx.path_id("channelId")?;
    let mut sent = cx.body().await?;
    let topic = sent.must("topic", or_null(text(0..=LONGEST_TOPIC)));
    sent.done()?;
    let db = cx.db.connection().await?;
    let (place, guild) = stage(&db, id, me).await?;
    place.rights.must(MANAGE_CHANNELS)?;
    let topic = topic.as_deref().map(trim);
    // Counted in another way than above: an emoji is two.
    if topic.is_some_and(|topic| len16(topic) > LONGEST_TOPIC) {
        return Err(bad_request("Stage topic must be 1024 chars or fewer"));
    }
    db.run(&SET_TOPIC, [(&id as _, Type::INT8), (&topic as _, Type::TEXT)]).await?;
    let channel = channel(&db, id).await?.ok_or_else(|| not_found("Channel"))?;
    tell(cx, guild, &channel);
    ok(&With("channel", &channel))
}
