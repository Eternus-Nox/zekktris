//! Who is on stage, and who listens (apps/api/src/routes/stage.ts).

use crate::channels::{Channel, channel};
use crate::refusal::{bad_request, not_found};
use crate::request::{Answer, Cx, ok};
use crate::rights::{VIEW_CHANNEL, any_place};
use crate::routes::{Route, routes};
use crate::signin::person;
use serde::Serialize;
use tokio::try_join;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

pub const ROUTES: &[Route] = routes![
    GET "/api/v1/channels/:channelId/stage" => person(show),
];

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct StageParticipant {
        channel_id: Id,
        user_id: Id,
        is_speaker: bool,
        hand_raised: bool,
        joined_at: Millis,
    }
}

const PARTICIPANTS: Query = Query {
    name: "stage participants",
    sql: "SELECT channel_id, user_id, is_speaker, hand_raised, joined_at FROM stage_participants WHERE channel_id = $1 ORDER BY joined_at, user_id",
};

#[derive(Serialize)]
struct Stage {
    channel: Channel,
    participants: Vec<StageParticipant>,
}

/// Of a deleted channel too, as Node does it.
async fn show(cx: &Cx, me: Id) -> Answer {
    let id = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    let (channel, place, participants) =
        try_join!(channel(&db, id), any_place(&db, id, me), db.all(&PARTICIPANTS, [(&id, Type::INT8)]))?;
    let channel = channel.ok_or_else(|| not_found("Channel"))?;
    if channel.kind != "guild_stage" {
        return Err(bad_request("Not a stage channel"));
    }
    if !place.is_some_and(|p| p.rights.may(VIEW_CHANNEL)) {
        return Err(not_found("Channel"));
    }
    ok(&Stage { channel, participants })
}
