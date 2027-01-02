//! The staff deletes an account. It goes as if its owner did it.

use crate::refusal::{bad_request, not_found};
use crate::removing::account::{owns_a_server, remove};
use crate::request::{Answer, Cx, ok_with};
use crate::staff::Staff;
use zk_core::db::{Query, Type};
use zk_core::row;

row! {
    struct Name { username: String }
}

/// Also of an account that is deleted: what went wrong the first time is done
/// now.
const NAME: Query = Query { name: "whose account goes", sql: "SELECT username FROM users WHERE id = $1" };
/// Before all the rest, which takes a while: two admins could delete each other
/// meanwhile, and there would be none. Banned until they are gone: if something
/// goes wrong, they stay out until somebody deletes them once more.
const SHUT_OUT: Query =
    Query { name: "shut out whoever is deleted", sql: "UPDATE users SET is_admin = false, is_moderator = false, banned_at = now(), banned_until = NULL WHERE id = $1" };

pub async fn delete(cx: &Cx, me: Staff) -> Answer {
    let who = cx.path_id("id")?;
    if who == me.who {
        return Err(bad_request("You cannot delete your own account from here"));
    }
    if owns_a_server(cx, who).await? {
        return Err(bad_request("This user owns one or more servers. Transfer or delete those servers first."));
    }
    let (tx, me) = me.begin(cx, who).await?;
    let name: Option<Name> = tx.one(&NAME, [(&who, Type::INT8)]).await?;
    let Name { username } = name.ok_or_else(|| not_found("User"))?;
    tx.run(&SHUT_OUT, [(&who, Type::INT8)]).await?;
    tx.commit().await?;
    remove(&cx.app(), who).await?;
    me.note(cx, &cx.db.connection().await?, "staff_user_delete", who, &format!("Deleted account @{username} ({who})")).await;
    ok_with("deleted", &true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::somebody::{gone, somebody, there_is};
    use serde_json::json;
    use tokio::join;
    use zk_app::scene::Scene;
    use zk_core::id::Id;

    /// Or nobody could run this any more.
    #[tokio::test]
    async fn of_two_admins_who_delete_each_other_one_stays() {
        let Some(scene) = Scene::with(&[gone!(7355, 7356)], &[somebody!(7355, "is_admin" "true"), somebody!(7356, "is_admin" "true")]).await else { return };
        let deletes = async |me, whom| {
            let cx = scene.asked(&[("id", Id(whom))], &json!({}));
            delete(&cx, Staff { who: Id(me), is_admin: true }).await.map_or_else(|no| no.status.as_u16(), |_| 200)
        };
        let both = async { join!(deletes(7355, 7356), deletes(7356, 7355)) };
        let (one, other) = scene.meanwhile(&["SELECT 1 FROM users WHERE id IN (7355, 7356) FOR UPDATE"], both).await;
        assert_eq!([one.min(other), one.max(other)], [200, 403]);
        assert!(there_is(&scene, "SELECT FROM users WHERE id IN (7355, 7356) AND is_admin AND deleted_at IS NULL HAVING count(*) = 1").await);
        assert!(there_is(&scene, "SELECT FROM users WHERE id IN (7355, 7356) AND NOT is_admin AND deleted_at IS NOT NULL").await);
        scene.ends().await;
    }

    const SIGNED_IN: &str = "INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at) VALUES (7358, 7358, 'zk7358', now() + interval '1 day')";

    /// And not only when all the rest is done.
    #[tokio::test]
    async fn whoever_is_deleted_is_out_at_once() {
        let Some(scene) = Scene::with(&[gone!(7357, 7358)], &[somebody!(7357, "is_admin" "true"), somebody!(7358), SIGNED_IN]).await else { return };
        let cx = scene.asked(&[("id", Id(7358))], &json!({}));
        scene.run(&["BEGIN", "SELECT 1 FROM sessions WHERE id = 7358 FOR UPDATE"]).await;
        let meanwhile = async {
            scene.waited_for().await;
            assert!(there_is(&scene, "SELECT FROM users WHERE id = 7358 AND deleted_at IS NULL AND banned_at IS NOT NULL AND banned_until IS NULL").await);
            scene.run(&["COMMIT"]).await;
        };
        assert!(join!(delete(&cx, Staff { who: Id(7357), is_admin: true }), meanwhile).0.is_ok());
        assert!(there_is(&scene, "SELECT FROM users WHERE id = 7358 AND deleted_at IS NOT NULL AND banned_at IS NULL").await);
        scene.ends().await;
    }
}
