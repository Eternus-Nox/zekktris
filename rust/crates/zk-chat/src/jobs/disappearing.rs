//! Messages that disappear some time after they were read. Nobody is shown one
//! whose time is over; here it is really deleted, and the apps take it away.

use crate::app::App;
use crate::receipts::ReadState;
use crate::refusal::Refusal;
use serde::Serialize;
use std::sync::Arc;
use zk_core::bus::Audience;
use zk_core::db::{Failed, Query, Type};
use zk_core::id::Id;
use zk_core::row;

const AT_ONCE: usize = 500;
/// The next ones are for the next time: it is every ten seconds.
const MOST: usize = 10;

row! {
    #[derive(Serialize)]
    struct Gone { id: Id, channel_id: Id, guild_id: Option<Id> }
}

row! {
    struct Due { id: Id, channel_id: Id }
}

const DUE: Query = Query {
    name: "messages whose time is over",
    sql: "SELECT id, channel_id FROM messages WHERE expires_at <= now() AND deleted_at IS NULL ORDER BY expires_at LIMIT 500",
};

/// What somebody is changing at the moment waits for the next time.
const DELETE: Query = Query {
    name: "messages that disappear",
    sql: "
WITH gone AS (
  UPDATE messages SET deleted_at = now() WHERE deleted_at IS NULL AND id IN (
    SELECT id FROM messages WHERE id = ANY($1) AND deleted_at IS NULL FOR UPDATE SKIP LOCKED
  ) RETURNING id, channel_id
)
SELECT id, channel_id, NULL::int8 AS guild_id FROM gone ORDER BY id",
};

/// If it is the last one of its DM, the one before is that now: otherwise the
/// DM would stay unread for good. A notice about a pet never makes it unread.
const STEP_BACK: Query = Query {
    name: "last messages that are left",
    sql: "
UPDATE channels c SET last_message_id = (
  SELECT max(m.id) FROM messages m
  WHERE m.channel_id = c.id AND m.deleted_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > now()) AND m.type <> 'system_pet'
) WHERE c.id = ANY($1) AND c.last_message_id = ANY($2)",
};

const HOLD_MARKS: Query = Query {
    name: "hold marks with mentions",
    sql: "
SELECT mark.user_id, mark.channel_id FROM dm_recipients r JOIN read_states mark ON mark.user_id = r.user_id AND mark.channel_id = r.channel_id
WHERE r.channel_id = ANY($1) AND mark.mention_count > 0 FOR UPDATE OF mark SKIP LOCKED",
};

const FORGET_MENTIONS: Query = Query {
    name: "forget mentions that are gone",
    sql: "
WITH forgotten AS (
  UPDATE read_states mark SET mention_count = 0, updated_at = now() FROM channels c
  WHERE (mark.user_id, mark.channel_id) IN (SELECT * FROM unnest($1::int8[], $2::int8[])) AND c.id = mark.channel_id
    AND mark.mention_count > 0 AND (c.last_message_id IS NULL OR mark.last_message_id >= c.last_message_id)
  RETURNING mark.user_id, mark.channel_id, mark.last_message_id, mark.mention_count
)
SELECT user_id, channel_id, last_message_id, mention_count FROM forgotten ORDER BY user_id, channel_id",
};

row! {
    struct Mark { user_id: Id, channel_id: Id }
}

row! {
    struct Whose { user_id: Id }
}

/// They go last. Whoever is cut off before that finds them again the next time,
/// with all that hangs on them.
pub async fn delete(app: &Arc<App>) -> Result<(), Refusal> {
    let mut count = 0;
    for _ in 0..MOST {
        let due: Vec<Due> = app.db.all(&DUE, []).await?;
        if due.is_empty() {
            break;
        }
        let (ids, mut dms): (Vec<Id>, Vec<Id>) = due.into_iter().map(|message| (message.id, message.channel_id)).unzip();
        dms.sort_unstable();
        dms.dedup();
        app.db.run(&STEP_BACK, [(&dms, Type::INT8_ARRAY), (&ids, Type::INT8_ARRAY)]).await?;
        let forgotten = forget_mentions(app, &dms).await?;
        let gone: Vec<Gone> = app.db.all(&DELETE, [(&ids, Type::INT8_ARRAY)]).await?;
        for message in &gone {
            let everyone = Audience::Channel { channel_id: message.channel_id, guild_id: None, but_not: None };
            app.publish("MESSAGE_DELETE", &everyone, message);
        }
        // After that: an app steps back by itself when it hears of the message.
        for (Whose { user_id }, mark) in forgotten {
            mark.tell(app, user_id);
        }
        count += gone.len();
        if gone.len() < AT_ONCE {
            break;
        }
    }
    if count > 0 {
        log!(Info, "messages have disappeared", count = count);
    }
    Ok(())
}

/// Somebody was mentioned in one, and has nothing left to read: nothing would
/// ever take the number away.
///
/// The marks are held first. Whoever mentions them at this moment moves the
/// last message on and then the mark: either that is done, and seen by the
/// second query, or it waits for us, and counts from zero.
async fn forget_mentions(app: &App, dms: &[Id]) -> Result<Vec<(Whose, ReadState)>, Failed> {
    let tx = app.db.begin().await?;
    let held: Vec<Mark> = tx.all(&HOLD_MARKS, [(&dms, Type::INT8_ARRAY)]).await?;
    if held.is_empty() {
        return Ok(Vec::new());
    }
    let (people, channels): (Vec<Id>, Vec<Id>) = held.into_iter().map(|mark| (mark.user_id, mark.channel_id)).unzip();
    let forgotten = tx.all(&FORGET_MENTIONS, [(&people, Type::INT8_ARRAY), (&channels, Type::INT8_ARRAY)]).await?;
    tx.commit().await?;
    Ok(forgotten)
}

#[cfg(test)]
mod tests {
    use super::*;
    use zk_app::scene::Scene;

    const GONE: [&str; 2] = ["DELETE FROM channels WHERE id = 7451", "DELETE FROM users WHERE id = 7452"];
    const THERE: [&str; 5] = [
        "INSERT INTO users (id, email, username, display_name, password_hash) VALUES (7452, '7452@x', 'u7452', 'u', 'x')",
        "INSERT INTO channels (id, type, last_message_id) VALUES (7451, 'dm', 7454)",
        "INSERT INTO dm_recipients (channel_id, user_id) VALUES (7451, 7452)",
        "INSERT INTO messages (id, channel_id, content, expires_at) VALUES (7453, 7451, 'stays', NULL), (7454, 7451, 'goes', now())",
        "INSERT INTO read_states (user_id, channel_id, last_message_id, mention_count) VALUES (7452, 7451, 7453, 1)",
    ];

    /// Whoever is cut off in between finds it again the next time.
    #[tokio::test]
    async fn a_message_goes_last() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let is = async |sql| scene.app.db.any(&Query { name: "test", sql }, []).await.unwrap();
        const IS_THERE: &str = "SELECT 1 FROM messages WHERE id = 7454 AND deleted_at IS NULL";
        // As long as somebody holds it, it stays.
        scene.run(&["BEGIN", "SELECT 1 FROM messages WHERE id = 7454 FOR UPDATE"]).await;
        delete(&scene.app).await.unwrap();
        assert!(is(IS_THERE).await);
        assert!(is("SELECT 1 FROM channels WHERE id = 7451 AND last_message_id = 7453").await);
        assert!(is("SELECT 1 FROM read_states WHERE channel_id = 7451 AND mention_count = 0").await);
        scene.run(&["COMMIT"]).await;
        delete(&scene.app).await.unwrap();
        assert!(!is(IS_THERE).await);
        scene.ends().await;
    }
}
