//! What happens at the same moment: a story has one thing after the other.

use super::*;
use zk_app::scene::Scene;

const ME: Id = Id(7701);
const CHANNEL: Id = Id(7710);
const GONE: [&str; 2] = ["DELETE FROM guilds WHERE id = 7700", "DELETE FROM users WHERE id IN (7701, 7702)"];
/// Somebody in the server of somebody else, with a channel where everyone waits
/// for an hour.
const THERE: [&str; 5] = [
    "INSERT INTO users (id, email, username, display_name, password_hash) SELECT n, n || '@x', 'u' || n, 'u', 'x' FROM unnest('{7701,7702}'::int8[]) n",
    "INSERT INTO guilds (id, name, owner_id) VALUES (7700, 'g', 7702)",
    "INSERT INTO guild_members (guild_id, user_id) VALUES (7700, 7701)",
    "INSERT INTO roles (id, guild_id, name, permissions) VALUES (7700, 7700, 'everyone', 2 + 8)",
    "INSERT INTO channels (id, guild_id, type, rate_limit_per_user) VALUES (7710, 7700, 'guild_text', 3600)",
];
/// Whoever writes there waits for whoever is writing already.
const WRITING: &str = "SELECT pg_advisory_xact_lock(7710, 7701)";
const THEIRS: &str = "INSERT INTO messages (id, channel_id, author_id, content, client_nonce) VALUES (7720, 7710, 7701, 'hi', 'n')";
const THEIRS_IS_GONE: &str = "INSERT INTO messages (id, channel_id, author_id, content, client_nonce, deleted_at) VALUES (7720, 7710, 7701, 'hi', 'n', now() + interval '1 second')";
const NOT_SLOW: &str = "UPDATE channels SET rate_limit_per_user = 0 WHERE id = 7710";

/// They send, while this happens. What they are told, and how many there are.
async fn sends(before: &[&'static str], meanwhile: &[&'static str], body: serde_json::Value) -> Option<(u16, serde_json::Value, usize)> {
    let scene = Scene::with(&GONE, &THERE).await?;
    scene.run(before).await;
    let cx = scene.asked(&[("channelId", CHANNEL)], &body);
    let me = Caller { who: ME, by: Known::SignIn(ME) };
    let (status, answer) = match scene.meanwhile(meanwhile, send(&cx, me)).await {
        Ok(reply) => (reply.status, reply.body),
        Err(why) => (why.status, why.body()),
    };
    let there = scene.other.rows(&Query { name: "test", sql: "SELECT 1 FROM messages WHERE channel_id = 7710" }, &[]).await.unwrap().len();
    scene.ends().await;
    Some((status.as_u16(), serde_json::from_str(&answer).unwrap(), there))
}

#[tokio::test]
async fn of_two_at_once_only_one_goes_where_everyone_waits() {
    let Some((status, _, there)) = sends(&[], &[WRITING, THEIRS], json!({ "content": "me too" })).await else { return };
    assert_eq!((status, there), (429, 1));
}

#[tokio::test]
async fn the_same_twice_at_once_is_one_message() {
    for before in [&[NOT_SLOW][..], &[]] {
        let Some((status, answer, there)) = sends(before, &[WRITING, THEIRS], json!({ "content": "hi", "nonce": "n" })).await else { return };
        let message = &answer["message"];
        assert_eq!((status, &message["id"], &message["repeated"], there), (201, &json!("7720"), &json!(true), 1), "{answer}");
    }
}

#[tokio::test]
async fn one_that_was_deleted_at_once_isnt_sent_again() {
    for before in [&[NOT_SLOW][..], &[]] {
        let Some((status, answer, there)) = sends(before, &[WRITING, THEIRS_IS_GONE], json!({ "content": "hi", "nonce": "n" })).await else { return };
        assert_eq!((status, there), (409, 1));
        assert!(answer.to_string().contains(r#""reason":"deleted""#), "{answer}");
    }
}

#[tokio::test]
async fn what_the_database_didnt_confirm_may_be_there() {
    let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
    scene.run(&[THEIRS]).await;
    let db = scene.app.db.connection().await.unwrap();
    let mut is_there = Vec::new();
    for id in [7720, 7721] {
        is_there.push(must_be_stored(&db, CHANNEL, Id(id), Failed { query: "test", code: String::new() }).await.is_ok());
    }
    assert_eq!(is_there, [true, false]);
    drop(db);
    scene.ends().await;
}
