//! What happens at the same moment: a story has one thing after the other.

use super::declining::decline;
use super::joining::join;
use super::leaving::{has_hung_up, leave};
use super::moving::move_somebody;
use crate::areas::stage;
use crate::livekit::{self, LiveKit, Passes};
use crate::request::Answer;
use crate::signin::{Caller, Known};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;
use tokio::join;
use tokio::time::sleep;
use zk_app::outside::Outside;
use zk_app::scene::Scene;
use zk_core::db::Query;
use zk_core::id::Id;
use zk_core::settings::Settings;
use zk_core::{js, row};

/// Two friends, signed in, their DM, a server that both are in, with two voice
/// channels and a stage. It is A's.
const THERE: [&str; 8] = [
    "INSERT INTO users (id, email, username, display_name, password_hash) SELECT n, n || '@x', 'u' || n, 'u', 'x' FROM unnest('{7401,7402}'::int8[]) n",
    "INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at) SELECT id, id, id, now() + interval '1 day' FROM users WHERE id IN (7401, 7402)",
    "INSERT INTO guilds (id, name, owner_id) VALUES (7400, 'g', 7401)",
    "INSERT INTO guild_members (guild_id, user_id) VALUES (7400, 7401), (7400, 7402)",
    "INSERT INTO roles (id, guild_id, name, permissions) VALUES (7400, 7400, 'everyone', (1 << 23) + (1 << 24) + 2)",
    "INSERT INTO channels (id, guild_id, type) VALUES (7410, NULL, 'dm'), (7411, 7400, 'guild_voice'), (7412, 7400, 'guild_voice'), (7413, 7400, 'guild_stage')",
    "INSERT INTO dm_recipients (channel_id, user_id) VALUES (7410, 7401), (7410, 7402)",
    "INSERT INTO relationships (user_id, target_id, type) VALUES (7401, 7402, 'friend'), (7402, 7401, 'friend')",
];
const GONE: [&str; 3] = ["DELETE FROM guilds WHERE id = 7400", "DELETE FROM channels WHERE id = 7410", "DELETE FROM users WHERE id IN (7401, 7402)"];

const DM: Id = Id(7410);
const ONE: Id = Id(7411);
const TWO: Id = Id(7412);
const STAGE: Id = Id(7413);
const A: Id = Id(7401);
const B: Id = Id(7402);

/// Where voice is set up, but nobody is at LiveKit.
async fn scene(more: &[&'static str]) -> Option<Scene> {
    let mut scene = Scene::with(&GONE, &THERE).await?;
    let set_up = Settings::new(|name| name.starts_with("LIVEKIT_").then(|| if name.ends_with("_URL") { "ws://127.0.0.1:2" } else { "x" }.to_owned()));
    let app = Arc::get_mut(&mut scene.app).unwrap();
    app.passes = Passes::read(&set_up, "");
    app.livekit = LiveKit::new(livekit::Settings::read(&set_up).unwrap(), Arc::new(Outside::new(None)));
    scene.run(more).await;
    Some(scene)
}

async fn joins(scene: &Scene, who: Id, channel: Id) -> Answer {
    let asked = scene.asked(&[("channelId", channel)], &json!({}));
    let me = Caller { who, by: Known::SignIn(who) };
    if channel == STAGE { stage::join(&asked, me).await } else { join(&asked, me).await }
}

async fn hangs_up(scene: &Scene, who: Id) {
    let db = scene.app.db.connection().await.unwrap();
    if let Some(seat) = leave(&scene.app, &db, who, DM, true).await.unwrap() {
        has_hung_up(&scene.app, seat, None).await;
    }
}

row! {
    #[derive(Debug, PartialEq)]
    struct After { calls: i64, there: i64, started: bool, answered: bool }
}
const AFTER: Query = Query {
    name: "test",
    sql: "
SELECT (SELECT count(*) FROM messages WHERE channel_id = 7410 AND type = 'system_call') AS calls,
  (SELECT count(*) FROM voice_states WHERE channel_id = 7410) AS there,
  dm_active_call_started_at IS NOT NULL AS started, dm_active_call_answered_at IS NOT NULL AS answered
FROM channels WHERE id = 7410",
};

async fn after(scene: &Scene) -> After {
    scene.other.one(&AFTER, []).await.unwrap().unwrap()
}

const HOLD_DM: &str = "SELECT FROM channels WHERE id = 7410 FOR NO KEY UPDATE";
const TALKING: [&str; 2] = [
    "INSERT INTO voice_states (user_id, channel_id, session_id) VALUES (7401, 7410, 'a'), (7402, 7410, 'b')",
    "UPDATE channels SET dm_active_call_started_at = now(), dm_active_call_answered_at = now(), dm_active_call_initiator_id = 7401 WHERE id = 7410",
];

#[tokio::test]
async fn a_call_is_written_down_once_whoever_is_last() {
    let Some(scene) = scene(&TALKING).await else { return };
    scene.meanwhile(&[HOLD_DM], async { join!(hangs_up(&scene, A), hangs_up(&scene, B)) }).await;
    assert_eq!(after(&scene).await, After { calls: 1, there: 0, started: false, answered: false });
    scene.ends().await;
}

/// It can't be written in the name of someone who doesn't exist.
#[tokio::test]
async fn whoever_left_is_out_even_if_that_fails() {
    let Some(scene) = scene(&TALKING).await else { return };
    scene.run(&["DELETE FROM voice_states WHERE user_id = 7402", "UPDATE channels SET dm_active_call_initiator_id = 7409 WHERE id = 7410"]).await;
    hangs_up(&scene, A).await;
    let after = after(&scene).await;
    assert_eq!((after.calls, after.there), (0, 0));
    scene.ends().await;
}

#[tokio::test]
async fn two_who_call_each_other_are_in_one_call() {
    let Some(scene) = scene(&[]).await else { return };
    let (a, b) = scene.meanwhile(&[HOLD_DM], async { join!(joins(&scene, A, DM), joins(&scene, B, DM)) }).await;
    assert!(a.is_ok() && b.is_ok());
    assert_eq!(after(&scene).await, After { calls: 0, there: 2, started: true, answered: true });
    scene.ends().await;
}

/// One of their devices calls B, and right after it another one goes elsewhere.
#[tokio::test]
async fn a_call_that_another_device_has_just_begun_is_over() {
    let Some(scene) = scene(&["INSERT INTO voice_states (user_id, channel_id, guild_id, session_id) VALUES (7401, 7411, 7400, 'a')"]).await else { return };
    let then = async {
        sleep(Duration::from_millis(100)).await;
        joins(&scene, A, TWO).await
    };
    let (a, b) = scene.meanwhile(&["SELECT FROM voice_states WHERE user_id = 7401 FOR UPDATE"], async { join!(joins(&scene, A, DM), then) }).await;
    assert!(a.is_ok() && b.is_ok());
    assert_eq!(after(&scene).await, After { calls: 1, there: 0, started: false, answered: false });
    scene.ends().await;
}

const THROWN_OUT: &str = "DELETE FROM guild_members WHERE user_id = 7402";
const BANNED: &str = "UPDATE users SET banned_at = now() WHERE id = 7402";
const SIGNED_OUT: &str = "UPDATE sessions SET revoked_at = now() WHERE id = 7402";
const BLOCKED: &str = "INSERT INTO relationships (user_id, target_id, type) VALUES (7401, 7402, 'blocked') ON CONFLICT (user_id, target_id) DO UPDATE SET type = 'blocked'";
const MUTED: &str = "UPDATE users SET muted_at = now() WHERE id = 7402";
const IN_A_CALL: &str = "INSERT INTO voice_states (user_id, channel_id, guild_id, session_id) VALUES (7402, 7412, 7400, 'b')";
const AT_A_STAGE: &str = "INSERT INTO stage_participants (channel_id, user_id, is_speaker) VALUES (7413, 7402, true)";

row! {
    #[derive(Debug, PartialEq)]
    struct Seats { calls: i64, stages: i64 }
}
const SEATS: Query = Query {
    name: "test",
    sql: "SELECT (SELECT count(*) FROM voice_states WHERE user_id = 7402) AS calls, (SELECT count(*) FROM stage_participants WHERE user_id = 7402) AS stages",
};

/// What their pass lets them do.
fn may_publish(answer: Answer) -> Value {
    let answer: Value = serde_json::from_str(&answer.unwrap().body).unwrap();
    let claims: Value = serde_json::from_slice(&js::base64(answer["token"].as_str().unwrap().split('.').nth(1).unwrap())).unwrap();
    claims["video"]["canPublish"].clone()
}

/// They wait for a seat, and it takes until then.
#[tokio::test]
async fn a_pass_goes_by_what_is_so_by_now() {
    let Some(scene) = scene(&[]).await else { return };
    assert_eq!(may_publish(joins(&scene, B, ONE).await), true);
    scene.run(&["DELETE FROM voice_states WHERE user_id = 7402"]).await;
    assert_eq!(may_publish(scene.meanwhile(&[MUTED, IN_A_CALL], joins(&scene, B, ONE)).await), false);
    assert_eq!(may_publish(scene.meanwhile(&[MUTED, AT_A_STAGE], joins(&scene, B, STAGE)).await), false);

    scene.run(&["DELETE FROM voice_states WHERE user_id = 7402", "DELETE FROM stage_participants WHERE user_id = 7402"]).await;
    assert_eq!(scene.meanwhile(&[THROWN_OUT, IN_A_CALL], joins(&scene, B, ONE)).await.err().unwrap().status, 404);
    scene.run(&["INSERT INTO guild_members (guild_id, user_id) VALUES (7400, 7402)"]).await;
    assert_eq!(scene.meanwhile(&[THROWN_OUT, AT_A_STAGE], joins(&scene, B, STAGE)).await.err().unwrap().status, 404);
    let seats: Seats = scene.other.one(&SEATS, []).await.unwrap().unwrap();
    assert_eq!(seats, Seats { calls: 0, stages: 0 });
    scene.ends().await;
}

/// Whatever a ban, the end of a sign-in or a block does about calls, it was done
/// before they had their seat.
#[tokio::test]
async fn whoever_is_banned_or_blocked_meanwhile_gets_no_seat() {
    let Some(scene) = scene(&[]).await else { return };
    for (what, undone, status, places) in [
        (BANNED, "UPDATE users SET banned_at = NULL WHERE id = 7402", 401, &[(DM, HOLD_DM), (ONE, IN_A_CALL), (STAGE, AT_A_STAGE)][..]),
        (SIGNED_OUT, "UPDATE sessions SET revoked_at = NULL WHERE id = 7402", 401, &[(DM, HOLD_DM), (ONE, IN_A_CALL), (STAGE, AT_A_STAGE)]),
        (BLOCKED, "UPDATE relationships SET type = 'friend' WHERE user_id = 7401", 404, &[(DM, HOLD_DM)]),
    ] {
        for (channel, waits_for) in places {
            let refused = scene.meanwhile(&[what, waits_for], joins(&scene, B, *channel)).await.err();
            assert_eq!(refused.map(|why| why.status.as_u16()), Some(status), "{what} {channel}");
            let seats: Seats = scene.other.one(&SEATS, []).await.unwrap().unwrap();
            assert_eq!(seats, Seats { calls: 0, stages: 0 }, "{what} {channel}");
        }
        scene.run(&[undone]).await;
    }
    assert!(!after(&scene).await.started, "no call is left over");
    scene.ends().await;
}

/// They have hung up and called somebody.
#[tokio::test]
async fn nobody_is_moved_out_of_a_call_that_they_have_just_begun() {
    let Some(scene) = scene(&[IN_A_CALL]).await else { return };
    let to = scene.asked(&[], &json!({ "userId": "7402", "channelId": "7411" }));
    let moved = scene.meanwhile(&["UPDATE voice_states SET channel_id = 7410, guild_id = NULL WHERE user_id = 7402"], move_somebody(&to, A)).await;
    assert_eq!(moved.err().unwrap().status, 409);
    assert_eq!(after(&scene).await.there, 1);
    scene.ends().await;
}

/// With the pass that they have still they could go in again.
#[tokio::test]
async fn whoever_leaves_or_is_silenced_is_looked_after() {
    let Some(scene) = scene(&[]).await else { return };
    let left = |who: Id, channel: Id| scene.app.old_passes.has(who, channel);
    let in_the_dm = scene.asked(&[("channelId", DM)], &json!({}));
    joins(&scene, B, ONE).await.unwrap();
    assert!(!left(B, ONE));
    joins(&scene, B, TWO).await.unwrap();
    assert!(left(B, ONE) && !left(B, TWO));
    move_somebody(&scene.asked(&[], &json!({ "userId": "7402", "channelId": "7411" })), A).await.unwrap();
    assert!(left(B, TWO));
    joins(&scene, B, DM).await.unwrap();
    hangs_up(&scene, B).await;
    assert!(left(B, DM));
    joins(&scene, A, DM).await.unwrap();
    decline(&in_the_dm, B).await.unwrap();
    assert!(left(A, DM));

    // On a stage A speaks, who runs it, until they don't any more.
    let at_the_stage = |body: Value| scene.asked(&[("channelId", STAGE)], &body);
    joins(&scene, A, STAGE).await.unwrap();
    stage::let_speak(&at_the_stage(json!({ "userId": "7401", "isSpeaker": true })), A).await.unwrap();
    assert!(!left(A, STAGE));
    stage::let_speak(&at_the_stage(json!({ "userId": "7401", "isSpeaker": false })), A).await.unwrap();
    assert!(left(A, STAGE));
    joins(&scene, B, STAGE).await.unwrap();
    assert!(!left(B, STAGE));
    stage::leave(&at_the_stage(json!({})), B).await.unwrap();
    assert!(left(B, STAGE));
    scene.ends().await;
}
