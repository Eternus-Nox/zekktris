//! Accounts that nobody has used for a long time go, with all that hangs on
//! them. What they have written stays, and is nobody's from then on
//! (apps/api/src/services/inactivitySweep.ts).

use crate::app::App;
use crate::ids::first_at;
use crate::refusal::Refusal;
use std::sync::Arc;
use zk_core::db::{Failed, Millis, Query, Type, despite_deadlocks};
use zk_core::id::Id;

/// Not those who run the instance: such an account may be there for an emergency.
/// Nor the owner of a server, which would be nobody's then, nor a bot, which never
/// has a session and goes with its owner.
///
/// Of every other sign of life the latest counts. Whoever has an app open renews a
/// session every 15 minutes, and the last one stays (forget_sessions in jobs.rs).
/// Where it went before that was so, they may have been seen, unless they were
/// invisible, or have written something.
macro_rules! unused {
    () => {
        "u.deleted_at IS NULL AND NOT u.is_admin AND NOT u.is_bot AND NOT EXISTS (SELECT 1 FROM guilds WHERE owner_id = u.id)
  AND greatest(u.created_at, u.last_seen_at, (SELECT max(last_used_at) FROM sessions WHERE user_id = u.id),
    (SELECT max(created_at) FROM messages WHERE author_id = u.id)) < $1"
    };
}

const UNUSED: Query = Query { name: "accounts that nobody uses", sql: concat!("SELECT id FROM users u WHERE ", unused!(), " ORDER BY id") };

/// Whoever comes back at this very moment is there first, or finds nothing.
const HOLD: [Query; 2] = [
    Query { name: "hold the sessions of an unused account", sql: "SELECT 1 FROM sessions WHERE user_id = $1 ORDER BY id FOR UPDATE" },
    Query { name: "hold an unused account", sql: "SELECT 1 FROM users WHERE id = $1 FOR UPDATE" },
];
const DELETE: Query =
    Query { name: "delete an unused account", sql: concat!("DELETE FROM users u WHERE id = $2 AND ", unused!(), " RETURNING id") };

const SOMEBODY: Query =
    Query { name: "was anybody here a month ago", sql: "SELECT 1 FROM messages WHERE id >= $1 AND id < $2 ORDER BY id LIMIT 1" };

pub async fn delete(app: &Arc<App>) -> Result<(), Refusal> {
    let Some(days) = app.jobs.settings.unused_for else { return Ok(()) };
    const DAY: i64 = 24 * 60 * 60 * 1000;
    let ago = |time: i64| Millis(Millis::now().0 - time);
    // If nobody was, the server was off, or the database is an old one, or the clock is
    // wrong. Whoever comes back now is to find their account. Where they go after less
    // than two months, half of that time is the month.
    let month = (30 * DAY).min(days * DAY / 2);
    if !app.db.any(&SOMEBODY, [(&first_at(ago(2 * month)), Type::INT8), (&first_at(ago(month)), Type::INT8)]).await? {
        return Ok(());
    }
    let since = ago(days * DAY);
    let unused: Vec<Id> = app.db.all(&UNUSED, [(&since, Type::TIMESTAMPTZ)]).await?;
    let (mut gone, mut left) = (0, 0);
    for who in unused {
        if app.tasks.are_to_end() {
            break;
        }
        // Each for itself: one that something holds on to is in nobody's way.
        match despite_deadlocks(|| delete_one(app, who, since)).await {
            Ok(true) => gone += 1,
            Ok(false) => {}
            Err(why) if why.passes() => return Err(why.into()),
            Err(why) => {
                left += 1;
                log!(Warn, "an unused account can't be deleted", userId = who, err = why.to_string());
            }
        }
    }
    if gone + left > 0 {
        log!(Info, "unused accounts deleted", count = gone, left = left);
    }
    Ok(())
}

async fn delete_one(app: &App, who: Id, since: Millis) -> Result<bool, Failed> {
    let tx = app.db.begin().await?;
    for query in &HOLD {
        tx.run(query, [(&who, Type::INT8)]).await?;
    }
    let gone: Vec<Id> = tx.all_long(&DELETE, [(&since, Type::TIMESTAMPTZ), (&who, Type::INT8)]).await?;
    tx.commit().await?;
    Ok(!gone.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::somebody::{gone, somebody, there_is};
    use zk_app::scene::Scene;

    const GONE: [&str; 4] = [gone!(7811), gone!(7812), gone!(7813), "DELETE FROM channels WHERE id = 7814"];
    const THERE: [&str; 6] = [
        somebody!(7811),
        somebody!(7812),
        somebody!(7813),
        "UPDATE users SET created_at = now() - interval '400 days' WHERE id IN (7811, 7812, 7813)",
        "INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at, last_used_at) VALUES (7811, 7811, 'h7811', now(), now() - interval '400 days')",
        "INSERT INTO channels (id, type) VALUES (7814, 'dm')",
    ];

    macro_rules! said {
        ($ago:literal) => {
            concat!("INSERT INTO messages (id, channel_id, content) VALUES (((extract(epoch FROM now() - interval '", $ago, "') * 1000)::int8 - 1704067200000) << 22, 7814, '')")
        };
    }

    /// Their app renews its session, or they sign in, while their account is
    /// being deleted.
    #[tokio::test]
    async fn whoever_comes_back_at_that_moment_keeps_their_account() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let days_ago = |days: i64| Millis(Millis::now().0 - days * 24 * 60 * 60 * 1000);
        for (who, comes_back) in [
            (Id(7811), "UPDATE sessions SET last_used_at = now() WHERE id = 7811"),
            (Id(7812), "INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at) VALUES (7812, 7812, 'h7812', now())"),
            (Id(7813), "INSERT INTO messages (id, channel_id, author_id, content) VALUES (7813, 7814, 7813, '')"),
        ] {
            // Seen from the day before they signed up nobody is unused.
            assert!(!delete_one(&scene.app, who, days_ago(401)).await.unwrap());
            assert!(!scene.meanwhile(&[comes_back], delete_one(&scene.app, who, days_ago(365))).await.unwrap());
            assert!(delete_one(&scene.app, who, days_ago(-1)).await.unwrap());
        }
        scene.ends().await;
    }

    #[tokio::test]
    async fn where_nobody_was_for_long_everybody_may_still_come_back() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let stays_with = async |app: &Arc<App>| {
            delete(app).await.unwrap();
            there_is(&scene, "SELECT 1 FROM users WHERE id = 7812").await
        };
        let stays = async || stays_with(&scene.app).await;
        assert!(stays().await);
        scene.run(&[said!("40 days")]).await;
        // Another server, which is about to stop.
        let stopping = App::for_tests().unwrap();
        stopping.tasks.wind_down();
        assert!(stays_with(&stopping).await);
        assert!(!stays().await);
        scene.ends().await;
    }
    /// Off for 40 days, nobody was there for 30.
    #[tokio::test]
    async fn also_where_an_account_goes_sooner() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let mut app = App::for_tests().unwrap();
        Arc::get_mut(&mut app).unwrap().jobs.settings.unused_for = Some(30);
        for (said, stays) in [(said!("40 days"), true), (said!("20 days"), false)] {
            scene.run(&[said]).await;
            delete(&app).await.unwrap();
            assert_eq!(there_is(&scene, "SELECT 1 FROM users WHERE id = 7812").await, stays);
        }
        scene.ends().await;
    }
}
