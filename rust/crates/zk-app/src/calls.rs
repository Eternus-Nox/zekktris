//! Getting people out of calls and off stages (apps/api/src/services/voice.ts,
//! stage.ts).
//!
//! LiveKit has to drop them too, or they would go on listening. Usually nobody
//! waits for it: it may take its time, and the others are to know at once.

use crate::app::App;
use crate::lists::unless_none;
use crate::livekit::{room, some_at_once};
use crate::old_passes::look_after;
use crate::rights::{CONNECT, place};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::sync::Arc;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    /// Where someone was.
    #[derive(Debug, Clone, Copy)]
    pub struct Seat { pub user_id: Id, pub channel_id: Id, pub guild_id: Option<Id> }
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Participant {
        channel_id: Id,
        user_id: Id,
        pub is_speaker: bool,
        hand_raised: bool,
        joined_at: Millis,
    }
}

const PARTICIPANTS: Query = Query {
    name: "stage participants",
    sql: "SELECT channel_id, user_id, is_speaker, hand_raised, joined_at FROM stage_participants WHERE channel_id = $1 ORDER BY joined_at, user_id",
};

/// On a stage, and in front of it.
pub async fn participants(db: &Connection, stage: Id) -> Result<Vec<Participant>, Failed> {
    db.all(&PARTICIPANTS, [(&stage, Type::INT8)]).await
}

macro_rules! out_of_calls {
    ($which:literal) => {
        concat!("DELETE FROM voice_states v ", $which, " RETURNING v.user_id, v.channel_id, v.guild_id")
    };
}
macro_rules! off_stages {
    ($which:literal) => {
        concat!("DELETE FROM stage_participants s USING channels c ", $which, " RETURNING s.user_id, s.channel_id, c.guild_id")
    };
}

const OUT_OF_CALLS_HERE: Query = Query { name: "out of the calls of a server", sql: out_of_calls!("WHERE v.guild_id = $1 AND v.user_id = $2") };
const OFF_STAGES_HERE: Query = Query { name: "off the stages of a server", sql: off_stages!("WHERE c.id = s.channel_id AND c.guild_id = $1 AND s.user_id = $2") };

/// Someone, out of all calls of a server and off its stages. Where they were in
/// a call, if they were: the others don't know yet.
pub async fn take_out(app: &Arc<App>, db: &Connection, guild: Id, who: Id) -> Result<Option<Seat>, Failed> {
    let off: Vec<Seat> = db.all(&OFF_STAGES_HERE, [(&guild, Type::INT8), (&who, Type::INT8)]).await?;
    shut_out(app, off.clone());
    leave_stages(app, db, off).await?;
    let seat: Option<Seat> = db.one(&OUT_OF_CALLS_HERE, [(&guild, Type::INT8), (&who, Type::INT8)]).await?;
    shut_out(app, seat.into_iter().collect());
    Ok(seat)
}

const WITH_THEIR_BOTS: Query = Query { name: "somebody and their bots", sql: "SELECT id FROM users WHERE id = $1 OR bot_owner_id = $1 ORDER BY id" };
const OUT_OF_ALL_CALLS: Query = Query { name: "out of all calls", sql: out_of_calls!("WHERE v.user_id = $1") };
const OFF_ALL_STAGES: Query = Query { name: "off all stages", sql: off_stages!("WHERE c.id = s.channel_id AND s.user_id = $1") };

/// Somebody, and whoever sees the stages is told. `and_out`: LiveKit may still
/// have them.
pub async fn off_all_stages(app: &Arc<App>, db: &Connection, who: Id, and_out: bool) -> Result<(), Failed> {
    let off: Vec<Seat> = db.all(&OFF_ALL_STAGES, [(&who, Type::INT8)]).await?;
    look_after(app, &off);
    if and_out {
        hang_up(app, off.clone());
    }
    leave_stages(app, db, off).await
}

/// Somebody who may not speak any more anywhere, and their bots.
pub async fn silence(app: &Arc<App>, who: Id) -> Result<(), Failed> {
    let db = app.db.connection().await?;
    let them: Vec<Id> = db.all(&WITH_THEIR_BOTS, [(&who, Type::INT8)]).await?;
    for one in them {
        off_all_stages(app, &db, one, true).await?;
        let seat: Option<Seat> = db.one(&OUT_OF_ALL_CALLS, [(&one, Type::INT8)]).await?;
        if let Some(seat) = seat {
            shut_out(app, vec![seat]);
            app.publish("VOICE_STATE_UPDATE", &Audience::Channel { channel_id: seat.channel_id, guild_id: seat.guild_id, but_not: None }, &has_left(seat));
        }
    }
    Ok(())
}

const END_CALLS_OF_SERVER: Query = Query { name: "end the calls of a server", sql: out_of_calls!("WHERE v.guild_id = $1") };
const CLEAR_STAGES_OF_SERVER: Query = Query { name: "clear the stages of a server", sql: off_stages!("WHERE c.id = s.channel_id AND c.guild_id = $1") };

/// Everyone, before a server is deleted.
pub async fn end_all_in_server(app: &Arc<App>, db: &Connection, guild: Id) -> Result<Vec<Seat>, Failed> {
    let off: Vec<Seat> = db.all(&CLEAR_STAGES_OF_SERVER, [(&guild, Type::INT8)]).await?;
    hang_up(app, off.clone());
    leave_stages(app, db, off).await?;
    let seats: Vec<Seat> = db.all(&END_CALLS_OF_SERVER, [(&guild, Type::INT8)]).await?;
    hang_up(app, seats.clone());
    Ok(seats)
}

const END_CALLS: Query = Query { name: "end calls", sql: out_of_calls!("WHERE v.channel_id = ANY($1)") };
const CLEAR_STAGES: Query = Query { name: "clear stages", sql: off_stages!("WHERE c.id = s.channel_id AND s.channel_id = ANY($1)") };

/// The same for channels that were deleted.
pub async fn end_all_in(app: &Arc<App>, db: &Connection, channels: &[Id]) -> Result<Vec<Seat>, Failed> {
    let seats: Vec<Seat> = db.all(&END_CALLS, [(&channels, Type::INT8_ARRAY)]).await?;
    let off: Vec<Seat> = db.all(&CLEAR_STAGES, [(&channels, Type::INT8_ARRAY)]).await?;
    hang_up(app, [&*seats, &*off].concat());
    leave_stages(app, db, off).await?;
    Ok(seats)
}

row! {
    struct Where { on_stage: bool }
}

/// Whoever is parked in the channel for that may stay: nobody can speak there.
const IN_CALLS: Query = Query {
    name: "who is in the calls of a server",
    sql: "
SELECT false AS on_stage, v.user_id, v.channel_id, v.guild_id FROM voice_states v JOIN guilds g ON g.id = v.guild_id
WHERE v.guild_id = $1 AND v.channel_id IS DISTINCT FROM g.afk_channel_id AND ($2::bigint IS NULL OR v.user_id = $2)
UNION ALL
SELECT true, s.user_id, s.channel_id, c.guild_id FROM stage_participants s JOIN channels c ON c.id = s.channel_id
WHERE c.guild_id = $1 AND ($2::bigint IS NULL OR s.user_id = $2)",
};
const OUT_OF_THESE: Query = Query {
    name: "out of these calls",
    sql: out_of_calls!("USING unnest($1::bigint[], $2::bigint[]) gone (user_id, channel_id) WHERE v.user_id = gone.user_id AND v.channel_id = gone.channel_id"),
};
const OFF_THESE: Query = Query {
    name: "off these stages",
    sql: off_stages!(", unnest($1::bigint[], $2::bigint[]) gone (user_id, channel_id) WHERE c.id = s.channel_id AND s.user_id = gone.user_id AND s.channel_id = gone.channel_id"),
};

/// Everyone, or one person: out of wherever they may not be any more. Usually
/// nobody is in a call, and this is one query.
pub async fn leave_what_is_closed(app: &Arc<App>, guild: Id, whose: Option<Id>) -> Result<(), Failed> {
    let db = app.db.connection().await?;
    let seats: Vec<(Where, Seat)> = db.all(&IN_CALLS, [(&guild, Type::INT8), (&whose, Type::INT8)]).await?;
    let (mut calls, mut stages) = (Vec::new(), Vec::new());
    for (Where { on_stage }, seat) in seats {
        if !place(&db, seat.channel_id, seat.user_id).await?.is_some_and(|p| p.rights.may(CONNECT)) {
            if on_stage { &mut stages } else { &mut calls }.push((seat.user_id, seat.channel_id));
        }
    }
    let gone = async |query, closed: Vec<(Id, Id)>| -> Result<Vec<Seat>, Failed> {
        let (people, channels): (Vec<Id>, Vec<Id>) = closed.into_iter().unzip();
        unless_none(&people, db.all(query, [(&people, Type::INT8_ARRAY), (&channels, Type::INT8_ARRAY)])).await
    };
    let left = gone(&OUT_OF_THESE, calls).await?;
    shut_out(app, left.clone());
    for seat in left {
        // They may have just lost the channel, so whoever sees it isn't enough.
        app.publish("VOICE_STATE_UPDATE", &Audience::Guild { guild_id: guild }, &has_left(seat));
    }
    let left = gone(&OFF_THESE, stages).await?;
    shut_out(app, left.clone());
    leave_stages(app, &db, left).await
}

/// Their seats are gone. Whoever sees the stage is told.
async fn leave_stages(app: &Arc<App>, db: &Connection, seats: Vec<Seat>) -> Result<(), Failed> {
    let stages: BTreeSet<(Id, Option<Id>)> = seats.iter().map(|s| (s.channel_id, s.guild_id)).collect();
    for (stage, guild) in stages {
        show_stage(app, db, stage, guild).await?;
    }
    Ok(())
}

/// Whoever sees a stage gets to know who is on it by now, and in front of it.
pub async fn show_stage(app: &App, db: &Connection, channel_id: Id, guild_id: Option<Id>) -> Result<(), Failed> {
    let stage = json!({ "guild_id": guild_id, "channel_id": channel_id, "participants": participants(db, channel_id).await? });
    app.publish("STAGE_PARTICIPANTS_UPDATE", &Audience::Channel { channel_id, guild_id, but_not: None }, &stage);
    Ok(())
}

/// How the apps are told that someone isn't in a call any more.
pub fn has_left(seat: Seat) -> Value {
    json!({ "userId": seat.user_id, "channelId": null, "guildId": seat.guild_id, "sessionId": null, "selfMute": false, "selfDeaf": false })
}

/// Tells LiveKit. What goes wrong is only logged: usually they aren't in it any
/// more.
fn hang_up(app: &Arc<App>, seats: Vec<Seat>) {
    let all = app.clone();
    app.tasks.run(async move { drop_each(&all, &seats).await });
}

/// The same for whoever has to stay out.
pub fn shut_out(app: &Arc<App>, seats: Vec<Seat>) {
    look_after(app, &seats);
    hang_up(app, seats);
}

/// Returns when LiveKit has done it: before their apps get to know that they
/// have left, or are somewhere else now.
pub async fn put_out(app: &Arc<App>, seats: &[Seat]) {
    look_after(app, seats);
    drop_each(app, seats).await;
}

async fn drop_each(app: &Arc<App>, seats: &[Seat]) {
    some_at_once(seats.iter().copied(), |seat| {
        let app = app.clone();
        async move {
            let Some(livekit) = &app.livekit else { return };
            if let Err(why) = livekit.remove(&room(seat.guild_id, seat.channel_id), seat.user_id).await {
                log!(Warn, "livekit removeParticipant failed (best-effort)", userId = seat.user_id, channelId = seat.channel_id, err = why.to_string());
            }
        }
    })
    .await;
}
