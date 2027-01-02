//! People and servers that a guardian keeps away from their child.

use crate::areas::people::friends::{block_for, unblock_for};
use crate::guardians::{must_watch_over, tell_child};
use crate::locks::lock_membership;
use crate::people::must_still_be_there;
use crate::refusal::not_found;
use crate::request::{Answer, Cx, just_ok};
use zk_app::joining::leave_with_bots;
use zk_app::servers::all_left;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;

/// As if the child had done it. It is in the child's own list, too.
pub async fn block(cx: &Cx, me: Id) -> Answer {
    let child = cx.path_id("childId")?;
    let mut body = cx.body().await?;
    let other = body.id("userId");
    body.done()?;
    must_watch_over(&cx.db.connection().await?, me, child).await?;
    block_for(cx, child, other).await
}

pub async fn unblock(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (child, other) = (path.id("childId"), path.id("userId"));
    path.done()?;
    must_watch_over(&cx.db.connection().await?, me, child).await?;
    unblock_for(cx, child, other).await
}

/// Whose it is, if a guardian may know of it: a server that everybody can find,
/// that one of the two is in, or that the child was in or has asked for. A block
/// of any other would tell them that it is there, and its name. Nobody hands it
/// on meanwhile.
const KNOWN: Query = Query {
    name: "hold a server that a guardian knows of",
    sql: "
SELECT g.owner_id AS id FROM guilds g WHERE g.id = $1 AND g.deleted_at IS NULL AND (g.discoverable
  OR EXISTS (SELECT 1 FROM guild_members WHERE guild_id = g.id AND user_id IN ($2, $3))
  OR EXISTS (SELECT 1 FROM audit_log_entries WHERE guild_id = g.id AND actor_id = $2)
  OR EXISTS (SELECT 1 FROM child_requests WHERE guild_id = g.id AND child_id = $2)
  OR EXISTS (SELECT 1 FROM child_blocked_guilds WHERE guild_id = g.id AND child_id = $2)) FOR SHARE",
};

const KEEP_OUT: Query =
    Query { name: "keep a child out of a server", sql: "INSERT INTO child_blocked_guilds (child_id, guild_id) VALUES ($1, $2) ON CONFLICT DO NOTHING" };

/// A block wins: it takes the child out of the server, for everybody there as if
/// they had left. Not out of one of their own: a server has its owner in it.
pub async fn keep_out(cx: &Cx, me: Id) -> Answer {
    let child = cx.path_id("childId")?;
    let mut body = cx.body().await?;
    let server = body.id("guildId");
    body.done()?;
    let db = cx.db.connection().await?;
    must_watch_over(&db, me, child).await?;
    let tx = cx.db.begin().await?;
    lock_membership(&tx, server, child).await?;
    let owner: Option<Id> = tx.one(&KNOWN, [(&server, Type::INT8), (&child, Type::INT8), (&me, Type::INT8)]).await?;
    // The same as for one that never was.
    let owner = owner.ok_or_else(|| not_found("Server").saying("This was just deleted"))?;
    let gone = leave_with_bots(cx, &tx, server, owner, child).await?;
    // Only now: the deletion of their account takes the membership first, and
    // then the account, which this row names.
    tx.run(&KEEP_OUT, [(&child, Type::INT8), (&server, Type::INT8)]).await?;
    must_still_be_there(&tx, &[child]).await?;
    tx.commit().await?;
    tell_child(cx, child).await;
    all_left(&cx.app(), &db, server, &gone).await?;
    just_ok()
}

const LIFT: Query = Query { name: "let a child into a server again", sql: "DELETE FROM child_blocked_guilds WHERE child_id = $1 AND guild_id = $2 RETURNING 1" };

/// `false`: nobody kept them out.
pub async fn lift(db: &Connection, child: Id, server: Id) -> Result<bool, Failed> {
    db.any(&LIFT, [(&child, Type::INT8), (&server, Type::INT8)]).await
}

pub async fn let_in(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (child, server) = (path.id("childId"), path.id("guildId"));
    path.done()?;
    let db = cx.db.connection().await?;
    must_watch_over(&db, me, child).await?;
    lift(&db, child, server).await?;
    tell_child(cx, child).await;
    just_ok()
}

#[cfg(test)]
mod tests {
    use super::super::meanwhile::between;
    use super::super::requests::{approve, blocked_for_them, deny};
    use super::*;
    use crate::refusal::bad_request;
    use serde_json::json;
    use zk_app::scene::Scene;

    /// 8870 is the child of 8871 and 8872. It asks for the server 8880, for 8881
    /// by an invite, for a friend, 8873, and for 8882, in which it is already, as
    /// is its bot, 8875. Everybody can find 8881.
    const GONE: [&str; 2] = ["DELETE FROM guilds WHERE id BETWEEN 8870 AND 8899", "DELETE FROM users WHERE id BETWEEN 8870 AND 8899"];
    const THERE: [&str; 7] = [
        "INSERT INTO users (id, email, username, display_name, password_hash) SELECT n, n || '@x', 'u' || n, 'u', 'x' FROM generate_series(8870, 8875) n",
        "UPDATE users SET is_bot = true, bot_owner_id = 8870 WHERE id = 8875",
        "INSERT INTO parent_child_links (parent_id, child_id, status) VALUES (8871, 8870, 'active'), (8872, 8870, 'active')",
        "INSERT INTO guilds (id, name, owner_id, discoverable) SELECT n, 'g', 8874, n = 8881 FROM generate_series(8880, 8882) n",
        "INSERT INTO guild_members (guild_id, user_id) VALUES (8882, 8870), (8882, 8875)",
        "INSERT INTO invites (code, guild_id, channel_id) VALUES ('zk-8881', 8881, 1)",
        "INSERT INTO child_requests (id, child_id, type, guild_id, invite_code, target_user_id) VALUES
           (8890, 8870, 'guild', 8880, NULL, NULL), (8891, 8870, 'guild', NULL, 'zk-8881', NULL), (8892, 8870, 'guild', 8882, NULL, NULL), (8893, 8870, 'friend', NULL, NULL, 8873)",
    ];

    /// Whether it is in the server, whether it is kept out of it, and how it
    /// stands with its request.
    async fn state(scene: &Scene, server: i64, request: i64) -> (bool, bool, Option<String>) {
        let sql = "SELECT EXISTS (SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = 8870), EXISTS (SELECT 1 FROM child_blocked_guilds WHERE guild_id = $1 AND child_id = 8870),
          (SELECT status::text FROM child_requests WHERE id = $2)";
        let row = scene.other.rows(&Query { name: "test", sql }, &[(&server, Type::INT8), (&request, Type::INT8)]).await.unwrap().remove(0);
        (row.get(0), row.get(1), row.get(2))
    }

    const HOLD_8880: &str = "SELECT pg_advisory_xact_lock(hashtextextended('member:8880:8870', 0))";
    const HOLD_8881: &str = "SELECT pg_advisory_xact_lock(hashtextextended('member:8881:8870', 0))";

    #[tokio::test]
    async fn no_child_is_in_a_server_that_a_guardian_blocks() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let block = |server: i64| scene.asked(&[("childId", Id(8870))], &json!({ "guildId": server.to_string() }));
        // It comes in at that moment.
        let joins = [HOLD_8880, "INSERT INTO guild_members (guild_id, user_id) VALUES (8880, 8870)"];
        assert!(scene.meanwhile(&joins, keep_out(&block(8880), Id(8871))).await.is_ok());
        assert_eq!(state(&scene, 8880, 8890).await, (false, true, None));
        // It is handed the server.
        assert!(scene.meanwhile(&["UPDATE guilds SET owner_id = 8870 WHERE id = 8882"], keep_out(&block(8882), Id(8871))).await.is_ok());
        assert_eq!(state(&scene, 8882, 8892).await, (true, true, Some("pending".into())));
        // It hands that on.
        assert!(scene.meanwhile(&["UPDATE guilds SET owner_id = 8874 WHERE id = 8882"], keep_out(&block(8882), Id(8871))).await.is_ok());
        assert_eq!(state(&scene, 8882, 8892).await, (false, true, None));
        assert!(!scene.other.any(&Query { name: "test", sql: "SELECT 1 FROM guild_members WHERE user_id = 8875" }, []).await.unwrap());
        // It is in no such server, and what it asks for stays.
        assert!(keep_out(&block(8881), Id(8871)).await.is_ok());
        assert_eq!(state(&scene, 8881, 8891).await, (false, true, Some("pending".into())));
        scene.ends().await;

        // Its account goes: that takes the membership, and then the account.
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let cx = scene.asked(&[("childId", Id(8870))], &json!({ "guildId": "8882" }));
        let goes = ["DELETE FROM guild_members WHERE user_id = 8870"];
        assert!(between(goes, async move { keep_out(&cx, Id(8871)).await }, "SELECT 1 FROM users WHERE id = 8870 FOR UPDATE").await.is_ok());
        let cx = scene.asked(&[("childId", Id(8870))], &json!({ "guildId": "8880" }));
        let goes = ["SELECT 1 FROM users WHERE id = 8870 FOR UPDATE", "UPDATE users SET deleted_at = now() WHERE id = 8870"];
        assert_eq!(scene.meanwhile(&goes, keep_out(&cx, Id(8871))).await.err(), Some(not_found("User")));
        assert_eq!(state(&scene, 8880, 8890).await, (false, false, Some("pending".into())));
        scene.ends().await;

        // Its bot is deleted: that takes the account, and then the membership.
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let cx = scene.asked(&[("childId", Id(8870))], &json!({ "guildId": "8882" }));
        let goes = ["SELECT 1 FROM users WHERE id = 8875 FOR UPDATE"];
        assert!(between(goes, async move { keep_out(&cx, Id(8871)).await }, "DELETE FROM users WHERE id = 8875").await.is_ok());
        assert_eq!(state(&scene, 8882, 8892).await, (false, true, None));
        scene.ends().await;
    }

    /// That takes the membership, the account, and then what is blocked for it.
    #[tokio::test]
    async fn a_yes_that_lifts_a_block_stops_no_deletion() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        scene.run(&["INSERT INTO child_blocked_guilds (guild_id, child_id) VALUES (8880, 8870), (8882, 8870)"]).await;
        for request in [8890, 8892] {
            let cx = scene.asked(&[("id", Id(request))], &json!({ "unblock": true }));
            let goes = ["DELETE FROM guild_members WHERE user_id = 8870", "SELECT 1 FROM users WHERE id = 8870 FOR UPDATE"];
            assert!(between(goes, async move { approve(&cx, Id(8872)).await }, "DELETE FROM child_blocked_guilds WHERE child_id = 8870").await.is_ok());
        }
        scene.ends().await;
    }

    #[tokio::test]
    async fn a_yes_does_not_pass_a_block() {
        const BLOCK_8880: &str = "INSERT INTO child_blocked_guilds (guild_id, child_id) VALUES (8880, 8870)";
        const BLOCK_8881: &str = "INSERT INTO child_blocked_guilds (guild_id, child_id) VALUES (8881, 8870)";
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let yes = async |request: i64, unblock: bool, first: &[&'static str]| {
            let cx = scene.asked(&[("id", Id(request))], &json!({ "unblock": unblock }));
            scene.meanwhile(first, approve(&cx, Id(8872))).await.err()
        };
        // The other guardian blocks it at that moment.
        assert_eq!(yes(8890, false, &[HOLD_8880, BLOCK_8880]).await, Some(blocked_for_them()));
        assert_eq!(yes(8891, false, &[HOLD_8881, BLOCK_8881]).await, Some(blocked_for_them()));
        assert_eq!(state(&scene, 8880, 8890).await, (false, true, Some("pending".into())));
        assert_eq!(state(&scene, 8881, 8891).await, (false, true, Some("pending".into())));
        // The child is banned there: the block stays too.
        assert!(yes(8890, true, &[HOLD_8880, "INSERT INTO bans (guild_id, user_id) VALUES (8880, 8870)"]).await.is_some());
        assert_eq!(state(&scene, 8880, 8890).await, (false, true, Some("pending".into())));
        scene.run(&["DELETE FROM bans WHERE guild_id = 8880", "DELETE FROM child_blocked_guilds WHERE child_id = 8870"]).await;
        // It lifts what was blocked a moment ago.
        assert_eq!(yes(8890, true, &[HOLD_8880, BLOCK_8880]).await, None);
        assert_eq!(yes(8891, true, &[HOLD_8881, BLOCK_8881]).await, None);
        assert_eq!(state(&scene, 8880, 8890).await, (true, false, Some("approved".into())));
        assert_eq!(state(&scene, 8881, 8891).await, (true, false, Some("approved".into())));

        // The child, or a guardian for it, blocks the friend.
        let block = ["SELECT pg_advisory_xact_lock(hashtextextended('friends:8870:8873', 0))", "INSERT INTO relationships (user_id, target_id, type) VALUES (8870, 8873, 'blocked')"];
        assert_eq!(yes(8893, false, &block).await, Some(blocked_for_them()));
        assert_eq!(state(&scene, 8880, 8893).await.2, Some("pending".into()));
        assert_eq!(yes(8893, true, &["UPDATE relationships SET created_at = now() WHERE target_id = 8873"]).await, None);
        let asked = "SELECT 1 FROM relationships WHERE user_id = 8870 AND target_id = 8873 AND type = 'outgoing_request'";
        assert!(scene.other.any(&Query { name: "test", sql: asked }, []).await.unwrap());
        scene.ends().await;
    }

    /// Of a yes and a no at the same moment one counts, and the other hears it.
    #[tokio::test]
    async fn the_first_answer_counts() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let no_more = Some(bad_request("Request not found"));
        let cx = |request: i64| scene.asked(&[("id", Id(request))], &json!({}));
        for (request, server, denied) in [
            (8890, 8880, "UPDATE child_requests SET status = 'denied' WHERE id = 8890"),
            (8891, 8881, "UPDATE child_requests SET status = 'denied' WHERE id = 8891"),
        ] {
            assert_eq!(scene.meanwhile(&[denied], approve(&cx(request), Id(8871))).await.err(), no_more);
            assert_eq!(state(&scene, server, request).await, (false, false, Some("denied".into())));
        }
        assert_eq!(scene.meanwhile(&["UPDATE child_requests SET status = 'denied' WHERE id = 8893"], approve(&cx(8893), Id(8871))).await.err(), no_more);
        assert!(!scene.other.any(&Query { name: "test", sql: "SELECT 1 FROM relationships WHERE 8870 IN (user_id, target_id)" }, []).await.unwrap());
        assert_eq!(scene.meanwhile(&["UPDATE child_requests SET status = 'approved' WHERE id = 8892"], deny(&cx(8892), Id(8871))).await.err(), no_more);
        assert_eq!(state(&scene, 8882, 8892).await.2, Some("approved".into()));
        // They watch over the child no more when it would count.
        scene.run(&["UPDATE child_requests SET status = 'pending' WHERE id = 8890"]).await;
        assert_eq!(scene.meanwhile(&[HOLD_8880, "DELETE FROM parent_child_links WHERE parent_id = 8871"], approve(&cx(8890), Id(8871))).await.err(), no_more);
        assert_eq!(state(&scene, 8880, 8890).await, (false, false, Some("pending".into())));
        scene.ends().await;
    }
}
