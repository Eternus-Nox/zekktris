//! "Your streak ends soon": once a day, in the hours before midnight, in each
//! DM whose two people have written to each other every day, but not yet today.

use crate::app::App;
use crate::dms::{audience, is_silent, mine};
use crate::messages::notify::waiting;
use crate::messages::{Notice, is_newest, posted, write};
use crate::push::{Notification, notify_each};
use crate::receipts::still_waits;
use crate::refusal::Refusal;
use serde_json::{Map, json};
use std::sync::Arc;
use zk_core::db::{Connection, Day, Json, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

/// Of yesterday, and nobody was told today. Nobody can keep one with an account that is
/// gone, across a block, or in a DM that one of them has closed: if they write to each
/// other again, it is in a new one.
macro_rules! ends {
    () => {
        "streak > 0 AND last_counted_day = $2 AND streak_warned_for_day IS DISTINCT FROM $1
  AND 2 = (SELECT count(*) FROM dm_recipients d JOIN users u ON u.id = d.user_id WHERE d.channel_id = dm_streaks.channel_id AND u.deleted_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM relationships WHERE type = 'blocked' AND (user_id, target_id) IN ((user_a_id, user_b_id), (user_b_id, user_a_id)))"
    };
}

const WHICH: Query =
    Query { name: "streaks that end today", sql: concat!("SELECT channel_id AS id FROM dm_streaks WHERE ", ends!(), " ORDER BY channel_id") };

const WARN: Query = Query {
    name: "warn of the end of a streak",
    sql: concat!(
        "UPDATE dm_streaks SET streak_warned_for_day = $1 WHERE channel_id = $3 AND ",
        ends!(),
        " RETURNING channel_id AS dm, user_a_id AS a, user_b_id AS b, streak AS days"
    ),
};

row! {
    struct Ending { dm: Id, a: Id, b: Id, days: i32 }
}

/// Until midnight, UTC. The one that has begun counts.
fn hours_left(now: Millis) -> i64 {
    24 - (now.0 - Day::of(now).begins().0) / (60 * 60 * 1000)
}

pub async fn warn(app: &Arc<App>) -> Result<(), Refusal> {
    let now = Millis::now();
    let (today, left) = (Day::of(now), hours_left(now));
    if app.jobs.settings.streak_warning.is_none_or(|before| left > before as i64) {
        return Ok(());
    }
    let which: Vec<Id> = app.db.all(&WHICH, [(&today, Type::TEXT), (&today.later(-1), Type::TEXT)]).await?;
    let mut warned = 0;
    for dm in which {
        match warn_in(app, dm, today, left).await {
            Ok(true) => warned += 1,
            // They have just written.
            Ok(false) => {}
            Err(why) => log!(Warn, "cannot warn of the end of a streak", channelId = dm, err = why.why()),
        }
    }
    if warned > 0 {
        log!(Info, "streak warnings", sent = warned);
    }
    Ok(())
}

fn says(days: i32, left: i64) -> String {
    let hours = if left == 1 { "hour" } else { "hours" };
    format!("🔥 Your {days}-day streak ends in about {left} {hours} — send a message to keep it alive!")
}

async fn warn_in(app: &Arc<App>, dm: Id, today: Day, left: i64) -> Result<bool, Refusal> {
    let tx = app.db.begin().await?;
    let asked = [(&today as _, Type::TEXT), (&today.later(-1) as _, Type::TEXT), (&dm as _, Type::INT8)];
    let Some(ending): Option<Ending> = tx.one(&WARN, asked).await? else { return Ok(false) };
    let Ending { a, days, .. } = ending;
    let text = says(days, left);
    // By this the apps know that it isn't from anyone.
    let about = Json::of(&json!({ "kind": "streak_warning", "streak": days }));
    let notice = write(app, &tx, &Notice { channel: dm, author: a, kind: "default", text: &text, about: Some(about) }).await?;
    let id = notice.id;
    // The DM is to be unread, and on top.
    is_newest(&tx, dm, id).await?;
    tx.commit().await?;

    let db = app.db.connection().await?;
    posted(app, &db, &audience(dm), notice).await?;
    still_waits(app, &db, dm, id, a).await?;
    call(app, &db, &ending, text).await?;
    Ok(true)
}

/// Both, also the one in whose name it is.
async fn call(app: &Arc<App>, db: &Connection, &Ending { dm, a, b, .. }: &Ending, text: String) -> Result<(), Refusal> {
    let mut whom = Vec::new();
    for who in [a, b] {
        if !is_silent(db, dm, who).await? {
            whom.push(who);
        }
    }
    if whom.is_empty() {
        return Ok(());
    }
    let waiting = waiting(db, &whom).await?;
    let is_private = mine(db, dm, a).await?.is_encrypted(db, a).await?;
    let what = Notification {
        title: "Streak about to expire".into(),
        body: text,
        url: format!("/channels/@me/{dm}"),
        tag: dm.to_string(),
        // With a field to answer in: that is all it takes.
        kind: Some("message"),
        data: Map::from_iter([("channelId".into(), json!(dm)), ("isE2EE".into(), json!(is_private))]),
        ..Notification::default()
    };
    let for_each = move |who| Notification { badge: Some(waiting.get(&who).copied().unwrap_or(0)), ..what.clone() };
    notify_each(app.clone(), &whom, Arc::new(for_each)).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use zk_app::scene::Scene;

    #[test]
    fn the_hour_that_has_begun_counts() {
        let at = |hour: i64, ms: i64| hours_left(Millis(Day(20_000).begins().0 + hour * 60 * 60 * 1000 + ms));
        assert_eq!((at(0, 0), at(18, -1), at(18, 0), at(23, 0), at(24, -1)), (24, 7, 6, 1, 1));
        assert!(says(5, 1).contains("about 1 hour —") && says(5, 2).contains("about 2 hours —"));
    }

    const GONE: [&str; 3] = [
        "DELETE FROM dm_streaks WHERE channel_id IN (7421, 7422, 7426, 7427)",
        "DELETE FROM channels WHERE id IN (7421, 7422, 7426, 7427)",
        "DELETE FROM users WHERE id IN (7423, 7424, 7425, 7428)",
    ];
    /// The account of 7425 is gone, 7424 has closed 7426, and 7428 has blocked 7423.
    const THERE: [&str; 5] = [
        "INSERT INTO users (id, email, username, display_name, password_hash, deleted_at) SELECT n, n || '@x', 'u' || n, 'u', 'x', CASE n WHEN 7425 THEN now() END FROM unnest('{7423,7424,7425,7428}'::int8[]) n",
        "INSERT INTO channels (id, type) VALUES (7421, 'dm'), (7422, 'dm'), (7426, 'dm'), (7427, 'dm')",
        "INSERT INTO dm_recipients (channel_id, user_id) VALUES (7421, 7423), (7421, 7424), (7422, 7423), (7422, 7425), (7426, 7423), (7427, 7423), (7427, 7428)",
        "INSERT INTO relationships (user_id, target_id, type) VALUES (7428, 7423, 'blocked')",
        "INSERT INTO dm_streaks (channel_id, user_a_id, user_b_id, streak, last_counted_day)
           SELECT dm, 7423, other, 3, to_char(now() AT TIME ZONE 'UTC' - interval '1 day', 'YYYY-MM-DD') FROM (VALUES (7421, 7424), (7422, 7425), (7426, 7424), (7427, 7428)) v (dm, other)",
    ];
    const TOLD: Query = Query { name: "test", sql: "SELECT channel_id AS id FROM messages WHERE channel_id IN (7421, 7422, 7426, 7427)" };

    #[tokio::test]
    async fn those_who_can_still_keep_it_are_told_once_and_in_time() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let left = hours_left(Millis::now()) as u64;
        for (before, told) in [(left - 1, vec![]), (left, vec![Id(7421)]), (left, vec![Id(7421)])] {
            let mut app = Arc::into_inner(App::for_tests().unwrap()).unwrap();
            app.ids.take(1022);
            app.jobs.settings.streak_warning = Some(before);
            warn(&Arc::new(app)).await.unwrap();
            assert_eq!(scene.app.db.all::<Id, 0>(&TOLD, []).await.unwrap(), told);
        }
        scene.ends().await;
    }
}
