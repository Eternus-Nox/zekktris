//! Messages that somebody wrote to be sent later: their time has come.

use crate::active;
use crate::app::App;
use crate::dms::{is_encrypted, mine, must_be_let_write};
use crate::gates::{Sending, must_be_let_send};
use crate::mentions::Mentions;
use crate::messages::create::{New, create};
use crate::messages::message;
use crate::mutes::must_not_be_muted;
use crate::receipts::waits;
use crate::refusal::{Refusal, bad_request, forbidden};
use crate::rights::{Place, Rights, SEND_MESSAGES, any_place, must_hold_messages};
use crate::there;
use crate::watch_words::{Written, look_for};
use hyper::StatusCode;
use serde_json::json;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use zk_core::db::{Connection, Failed, Json, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::{js, row};

row! {
    struct Due { id: Id, author_id: Id, channel_id: Id, content: String, reply_to: Option<Id> }
}

row! {
    struct Tried { attempts: i32 }
}

/// Nobody has tried it three times, and nobody is at it. Whoever was for more
/// than five minutes has died over it.
macro_rules! is_due {
    () => {
        "s.scheduled_for <= $1 AND s.attempts < 3 AND (s.claimed_at IS NULL OR s.claimed_at < $1 - interval '5 minutes')"
    };
}

/// Of one person ten at most, with those of their bots, and everyone's first
/// before anyone's second: one with a few hundred would hold up all others.
const CLAIM: Query = Query {
    name: "scheduled messages that are due",
    sql: concat!(
        "
WITH ranked AS (
  SELECT s.id, s.scheduled_for, row_number() OVER (PARTITION BY coalesce(u.bot_owner_id, u.id) ORDER BY s.scheduled_for, s.id) AS nth
  FROM scheduled_messages s JOIN users u ON u.id = s.author_id WHERE ",
        is_due!(),
        "
), free AS (
  SELECT s.id FROM scheduled_messages s
  WHERE s.id IN (SELECT id FROM ranked WHERE nth <= 10 ORDER BY nth, scheduled_for LIMIT 50) AND ",
        is_due!(),
        " FOR UPDATE SKIP LOCKED
), claimed AS (
  UPDATE scheduled_messages s SET claimed_at = $1 FROM free WHERE s.id = free.id RETURNING s.*
)
SELECT id, author_id, channel_id, content, reply_to_message_id AS reply_to FROM claimed ORDER BY scheduled_for, id"
    ),
};

/// One after the other, as they were written: they can be parts of one text.
pub async fn send(app: &Arc<App>) -> Result<(), Refusal> {
    let due: Vec<Due> = app.db.all(&CLAIM, [(&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    if due.is_empty() {
        return Ok(());
    }
    let (mut sent, mut failed, mut postponed) = (0, 0, 0);
    for due in &due {
        let Err(refusal) = send_one(app, due).await else {
            forget(due.id);
            sent += 1;
            continue;
        };
        // What its author reads in the list doesn't say what went wrong here.
        if refusal.fault.is_some() {
            log!(Warn, "a scheduled message failed", err = refusal.why());
        }
        match give_back(app, due.id, &refusal).await {
            Ok(true) => postponed += 1,
            Ok(false) => failed += 1,
            // Then it is tried again in five minutes.
            Err(why) => log!(Warn, "a scheduled message was not put back", err = why.to_string()),
        }
    }
    log!(Info, "scheduled messages", due = due.len(), sent = sent, failed = failed, postponed = postponed);
    Ok(())
}

// ── One of them ─────────────────────────────────────────────────────────────

const AUTHOR: Query = Query {
    name: "who wrote that",
    sql: concat!(
        "
SELECT 1 FROM users u LEFT JOIN users owner ON owner.id = u.bot_owner_id
WHERE u.id = $1 AND ",
        active!("u"),
        " AND (NOT u.is_bot OR NOT owner.is_bot AND ",
        active!("owner"),
        ")"
    ),
};

/// Much can have happened since they wrote it. What is said here they read in
/// the list of what waits to be sent. Where it goes, and the other one of two.
async fn must_be_let_go(app: &Arc<App>, db: &Connection, due: &Due) -> Result<(Place, Option<Id>), Refusal> {
    let by = due.author_id;
    if !db.any(&AUTHOR, [(&by, Type::INT8)]).await? {
        return Err(forbidden("Account unavailable"));
    }
    must_not_be_muted(db, by).await?;
    let place = any_place(db, due.channel_id, by).await?.filter(|place| place.live).ok_or_else(|| forbidden("Channel no longer exists"))?;
    if !place.rights.may(SEND_MESSAGES) {
        return Err(forbidden("No permission to send in this channel"));
    }
    if !place.is_dm() {
        must_hold_messages(&place)?;
        // Slow mode isn't for these.
        must_be_let_send(app, db, &place, by, &Sending { text: &due.content, ..Sending::default() }).await?;
        return Ok((place, None));
    }
    let mine = mine(db, place.id, by).await?;
    if let Some(other) = mine.other {
        must_be_let_write(db, by, other).await.map_err(|why| match why.status {
            StatusCode::NOT_FOUND => why.saying("Recipient is unavailable"),
            StatusCode::FORBIDDEN => why.saying("Direct messages are restricted"),
            _ => why,
        })?;
    }
    if is_encrypted(&due.content) {
        mine.must_take_encrypted(db, by).await.map_err(|why| match why.status {
            StatusCode::FORBIDDEN => why.saying("Encrypted messages are unavailable while supervised"),
            _ => why,
        })?;
    } else {
        mine.must_take_readable(db, by).await?;
    }
    Ok((place, mine.other))
}

const SENT: Query = Query { name: "a scheduled message is sent", sql: "DELETE FROM scheduled_messages WHERE id = $1 RETURNING 1" };
const TO_ANSWER: Query =
    Query { name: "a message to answer later", sql: concat!("SELECT 1 FROM messages WHERE id = $1 AND channel_id = $2 AND ", there!("messages")) };

/// It is sent once, or never: when it is there it no longer waits, and if they
/// took it back a moment ago it isn't sent.
async fn send_one(app: &Arc<App>, due: &Due) -> Result<(), Refusal> {
    let db = app.db.connection().await?;
    let (place, other) = must_be_let_go(app, &db, due).await?;
    let (id, by, channel) = (app.ids.next(), due.author_id, place.id);
    if js::trim(&due.content).is_empty() {
        return Err(bad_request("Message must have content or attachments"));
    }
    // Without any right: nobody calls everyone at three in the morning.
    let mentions = Mentions::of(&db, &due.content, channel, place.guild_id, Rights::default()).await?;
    let tx = app.db.begin().await?;
    if !tx.any(&SENT, [(&due.id, Type::INT8)]).await? {
        return Ok(());
    }
    if let Some(reply_to) = due.reply_to
        && !tx.any(&TO_ANSWER, [(&reply_to, Type::INT8), (&channel, Type::INT8)]).await?
    {
        return Err(bad_request("replyToId does not refer to a message in this channel"));
    }
    // Nobody is there to read what is above it, and what disappears after a time
    // would never begin to.
    let mark = if place.is_dm() { waits(&tx, channel, id, by).await? } else { None };
    let more = Json::of(&json!({ "reply_to_id": due.reply_to }));
    let stored = create(&tx, New { id, channel, by, text: &due.content, mentions, more, is_a_read: mark.is_none() }).await?;
    let message = message(app, &tx, stored, Id(0)).await?;
    tx.commit().await?;
    app.publish("MESSAGE_CREATE", &place.audience(), &message);
    if let Some(mark) = mark {
        // Their apps take it for read by now.
        mark.tell(app, by);
    }
    let written = Written { text: &due.content, before: "", by, to: other, channel, message: id };
    if let Err(why) = look_for(app, &written).await {
        log!(Warn, "looking for watched words failed", channelId = channel, err = why.to_string());
    }
    Ok(())
}

// ── It couldn't be sent ─────────────────────────────────────────────────────

/// How often each was put back for a reason that isn't its own. After a start
/// that begins anew, and it is tried more often.
static PUT_BACK: Mutex<BTreeMap<Id, u32>> = Mutex::new(BTreeMap::new());
const MOST: u32 = 15;

const PUT_ONE_BACK: Query =
    Query { name: "put a scheduled message back", sql: "UPDATE scheduled_messages SET claimed_at = NULL WHERE id = $1 RETURNING attempts" };
const NOTE_WHY: Query = Query {
    name: "note why it was not sent",
    sql: "UPDATE scheduled_messages SET claimed_at = NULL, attempts = attempts + 1, last_error = $2 WHERE id = $1 RETURNING attempts",
};

/// Whether it doesn't count: there was no time to look at what it says, or the
/// database was away. Three such minutes, and nobody would try it again.
fn is_for_later(id: Id, refusal: &Refusal) -> bool {
    let is_ours = refusal.status == StatusCode::TOO_MANY_REQUESTS || refusal.fault.as_ref().is_some_and(|fault| fault.passes);
    let mut put_back = PUT_BACK.lock().expect("never poisoned");
    let times = put_back.get(&id).copied().unwrap_or(0);
    if is_ours && times < MOST {
        put_back.insert(id, times + 1);
    }
    is_ours && times < MOST
}

/// So that it is tried once more, unless it was for the third time.
async fn give_back(app: &App, id: Id, refusal: &Refusal) -> Result<bool, Failed> {
    let for_later = is_for_later(id, refusal);
    let attempts: Option<Tried> = if for_later {
        app.db.one(&PUT_ONE_BACK, [(&id, Type::INT8)]).await?
    } else {
        app.db.one(&NOTE_WHY, [(&id, Type::INT8), (&js::cut16(refusal.said(), 500), Type::TEXT)]).await?
    };
    if attempts.is_none_or(|tried| tried.attempts >= 3) {
        forget(id);
    }
    Ok(for_later)
}

fn forget(id: Id) {
    PUT_BACK.lock().expect("never poisoned").remove(&id);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::refusal::{internal, too_often};
    use std::time::Duration;
    use tokio::join;
    use zk_app::scene::Scene;

    #[test]
    fn what_is_not_its_fault_counts_only_when_it_goes_on_and_on() {
        let (id, other) = (Id(-1), Id(-2));
        let busy = too_often(Duration::from_secs(1));
        let away = Refusal::from(Failed { query: "x", code: "57P01".into() });
        assert!(!is_for_later(id, &forbidden("No")) && !is_for_later(id, &internal("broken")));
        for n in 0..MOST {
            assert!(is_for_later(id, if n % 2 == 0 { &busy } else { &away }), "{n}");
        }
        assert!(!is_for_later(id, &busy) && !is_for_later(id, &busy) && is_for_later(other, &busy));
        forget(id);
        assert!(is_for_later(id, &busy));
        forget(id);
        forget(other);
    }

    const GONE: [&str; 2] = ["DELETE FROM channels WHERE id = 7441", "DELETE FROM users WHERE id = 7442"];
    const THERE: [&str; 4] = [
        "INSERT INTO users (id, email, username, display_name, password_hash) VALUES (7442, '7442@x', 'u7442', 'u', 'x')",
        "INSERT INTO channels (id, type) VALUES (7441, 'group_dm')",
        "INSERT INTO dm_recipients (channel_id, user_id) VALUES (7441, 7442)",
        WAITS,
    ];
    const WAITS: &str = "INSERT INTO scheduled_messages (id, author_id, channel_id, content, scheduled_for) VALUES (7443, 7442, 7441, 'hi', now())";
    const SENT: Query = Query { name: "test", sql: "SELECT id FROM messages WHERE channel_id = 7441" };

    #[tokio::test]
    async fn one_is_sent_once_and_not_if_it_is_taken_back_at_that_moment() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let due = Due { id: Id(7443), author_id: Id(7442), channel_id: Id(7441), content: "hi".into(), reply_to: None };
        let sent = async || scene.app.db.all::<Id, 0>(&SENT, []).await.unwrap().len();
        scene.meanwhile(&["DELETE FROM scheduled_messages WHERE id = 7443"], send_one(&scene.app, &due)).await.unwrap();
        assert_eq!(sent().await, 0);
        // Two servers that both take it for theirs.
        scene.run(&[WAITS]).await;
        let (one, two) = join!(send_one(&scene.app, &due), send_one(&scene.app, &due));
        assert!(one.is_ok() && two.is_ok());
        assert_eq!(sent().await, 1);
        scene.ends().await;
    }
}
