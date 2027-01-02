//! On which devices somebody is signed in.

use crate::refusal::not_found;
use crate::request::{Answer, Cx, just_ok, ok_with};
use crate::sessions::{Kept, cancel_what_they_left, disconnect, end, end_all};
use crate::signin::SignIn;
use serde::Serialize;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::{js, row};

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Session {
        id: Id,
        user_agent: Option<String>,
        app: Option<String>,
        ip_address: Option<String>,
        created_at: Millis,
        last_used_at: Millis,
        expires_at: Millis,
        current: bool,
    }
}

const ALL: Query = Query {
    name: "sessions",
    sql: "
SELECT id, user_agent, app, ip_address, created_at, last_used_at, expires_at, id = $2 AS current FROM sessions
WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() ORDER BY last_used_at DESC, id DESC",
};

pub async fn all(cx: &Cx, me: SignIn) -> Answer {
    let sessions: Vec<Session> = cx.db.all(&ALL, [(&me.who, Type::INT8), (&me.id, Type::INT8)]).await?;
    ok_with("sessions", &sessions)
}

/// Every connection of theirs is closed. The app that asked opens a new one,
/// and the others find out that they are signed out.
pub async fn end_others(cx: &Cx, me: SignIn) -> Answer {
    let query = cx.head.uri.query().map(js::query).unwrap_or_default();
    let signs_up_again = query.iter().find(|(name, _)| name == "registersPushAgain").is_some_and(|(_, value)| value == "true");
    end_all(cx, me.who, Some(Kept { session: me.id, signs_up_again })).await?;
    just_ok()
}

const MINE: Query = Query { name: "a session of mine", sql: "SELECT 1 FROM sessions WHERE id = $1 AND user_id = $2" };

pub async fn end_one(cx: &Cx, me: Id) -> Answer {
    let session = cx.path_id("id")?;
    if !cx.db.any(&MINE, [(&session, Type::INT8), (&me, Type::INT8)]).await? {
        return Err(not_found("Session"));
    }
    end(cx, session).await?;
    cancel_what_they_left(cx, me).await?;
    disconnect(cx, me);
    just_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::somebody::{gone, somebody, there_is};
    use tokio::join;
    use zk_app::scene::Scene;

    /// One that has begun while we were at the others: we couldn't see it yet.
    #[tokio::test]
    async fn all_have_ended_afterwards_also_one_that_begins_in_this_moment() {
        const FIRST: &str = "INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at) VALUES (72151, 7215, '72151', now())";
        const NEXT: &str = "INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at) VALUES (72152, 7215, '72152', now())";
        let Some(scene) = Scene::with(&[gone!(7215)], &[somebody!(7215), FIRST]).await else { return };
        scene.meanwhile(&["SELECT 1 FROM sessions WHERE id = 72151 FOR UPDATE", NEXT], end_all(&scene.app, Id(7215), None)).await.unwrap();
        assert!(!there_is(&scene, "SELECT 1 FROM sessions WHERE user_id = 7215 AND revoked_at IS NULL").await);
        scene.ends().await;
    }

    /// Whoever sets another password by a mail holds the account first, and then
    /// goes to its browsers. In another order each would wait for the other.
    #[tokio::test]
    async fn the_account_comes_before_its_browsers() {
        const SESSION: &str = "INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at) VALUES (7217, 7217, '7217', now())";
        const BROWSER: &str = "INSERT INTO push_subscriptions (id, user_id, session_id, endpoint, p256dh, auth) VALUES (7217, 7217, 7217, 'https://push.example/7217', '', '')";
        let Some(scene) = Scene::with(&[gone!(7217)], &[somebody!(7217), SESSION, BROWSER]).await else { return };
        scene.run(&["BEGIN", "SELECT 1 FROM users WHERE id = 7217 FOR UPDATE"]).await;
        let other = async {
            scene.waited_for().await;
            scene.run(&["UPDATE push_subscriptions SET label = 'x' WHERE id = 7217", "COMMIT"]).await;
        };
        join!(end(&scene.app, Id(7217)), other).0.unwrap();
        assert!(there_is(&scene, "SELECT 1 FROM dropped_push_endpoints WHERE user_id = 7217").await);
        scene.ends().await;
    }
}
