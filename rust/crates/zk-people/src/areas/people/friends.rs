//! Friends, and whom someone has blocked (apps/api/src/services/relationships.ts).
//!
//! Each of two people has a row about the other: `friend`, or
//! `outgoing_request` and the other `incoming_request`. A block is only in the
//! row of whoever blocked; the other one has none.

use crate::areas::family::requests::{Yes, blocked_for_them};
use crate::badges::look_over_once_a_minute;
use crate::family::limits;
use crate::guardians::guardians_of;
use crate::locks::lock;
use crate::people::{must_exist, must_still_be_there, name_of};
use crate::pokes;
use crate::push::{Notification, notify};
use crate::refusal::{Refusal, bad_request, by_guardian, forbidden, not_found, too_often};
use crate::request::{Answer, Cx, just_ok, ok_with};
use crate::rules::trimmed;
use serde_json::json;
use std::time::Duration;
use zk_core::db::{Connection, Failed, Query, Transaction, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::{js, row};

row! {
    /// What each of two has about the other.
    struct Between { mine: Option<String>, theirs: Option<String> }
}

const BETWEEN: Query = Query {
    name: "between two people",
    sql: "SELECT (SELECT type::text FROM relationships WHERE user_id = $1 AND target_id = $2) AS mine,
  (SELECT type::text FROM relationships WHERE user_id = $2 AND target_id = $1) AS theirs",
};

/// Begins a change of that. For each two people there is one at a time: two who
/// ask each other at once become friends, and nothing overtakes a block. It has
/// to write my row before the other's, as whoever deletes an account counts on
/// it (dropTies in apps/api/src/services/purge.ts).
async fn between(cx: &Cx, me: Id, other: Id) -> Result<(Transaction, Between), Failed> {
    let tx = cx.db.begin().await?;
    lock(&tx, &format!("friends:{}", me.min(other)), me.max(other)).await?;
    let now: Option<Between> = tx.one(&BETWEEN, [(&me, Type::INT8), (&other, Type::INT8)]).await?;
    Ok((tx, now.expect("a row without conditions")))
}

const BEFRIEND: Query = Query { name: "befriend", sql: "UPDATE relationships SET type = 'friend' WHERE user_id = $1 AND target_id = $2" };

/// Both have to have said so: one asked, the other was asked.
async fn befriend(tx: &Connection, now: &Between, me: Id, other: Id) -> Result<(), Refusal> {
    if (now.mine.as_deref(), now.theirs.as_deref()) != (Some("incoming_request"), Some("outgoing_request")) {
        return Err(not_found("Friend request"));
    }
    tx.run(&BEFRIEND, [(&me, Type::INT8), (&other, Type::INT8)]).await?;
    Ok(tx.run(&BEFRIEND, [(&other, Type::INT8), (&me, Type::INT8)]).await?)
}

async fn must_be_let_add_friends(db: &Connection, me: Id, other: Id) -> Result<(), Refusal> {
    match limits(db, &[me]).await?.get(&me) {
        Some(limits) if !limits.can_add_friends => Err(forbidden("Adding friends is restricted by your parent")
            .with(json!({ "supervisionRestricted": "friend", "targetUserId": other }))),
        _ => Ok(()),
    }
}

const BY_NAME: Query = Query { name: "someone by name", sql: "SELECT id FROM users WHERE lower(username) = $1 AND deleted_at IS NULL LIMIT 1" };

/// Someone banned or deleted could never answer. Which it was isn't said.
const CAN_ANSWER: Query =
    Query { name: "someone who can answer", sql: "SELECT 1 FROM users WHERE id = $1 AND banned_at IS NULL AND deleted_at IS NULL" };

/// It may be left over from something that was undone on one side only.
const ASK: Query = Query {
    name: "ask to be friends",
    sql: "INSERT INTO relationships (user_id, target_id, type) VALUES ($1, $2, $3::text::relationship_type)
ON CONFLICT (user_id, target_id) DO UPDATE SET type = excluded.type",
};

/// For each person, before they ask or their guardian lets them.
pub const REQUESTS: Limit = Limit { name: "friend-request", most: 30, within: Duration::from_secs(600) };

/// By id, or by the name that was typed. If the other one asked first, this
/// says yes to it. Asking again is nothing new, and nobody is told twice.
pub async fn ask(cx: &Cx, me: Id) -> Answer {
    let mut body = cx.body().await?;
    let id = body.maybe_id("targetId");
    let name = body.maybe("username", trimmed(1..=64));
    if id.is_none() && name.is_none() {
        body.refuse("Provide a user id or username");
    }
    body.done()?;
    REQUESTS.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    let db = cx.db.connection().await?;
    let other = match (id, name) {
        (Some(id), _) => id,
        (None, name) => {
            let name = name.unwrap_or_default();
            let name = js::trim(name.strip_prefix('@').unwrap_or(&name)).to_lowercase();
            let found: Option<Id> = db.one(&BY_NAME, [(&name, Type::TEXT)]).await?;
            found.ok_or_else(|| not_found("No user with that username"))?
        }
    };
    if other == me {
        return Err(bad_request("You can't add yourself"));
    }
    must_be_let_add_friends(&db, me, other).await?;
    ok_with("type", &ask_or_accept(cx, me, other, None).await?)
}

/// What is between the two afterwards. It doesn't ask whether `me` may: that is
/// their own affair, or a guardian says yes to it with this.
pub async fn ask_or_accept(cx: &Cx, me: Id, other: Id, yes: Option<&Yes>) -> Result<String, Refusal> {
    if !cx.db.any(&CAN_ANSWER, [(&other, Type::INT8)]).await? {
        return Err(not_found("User"));
    }
    let (tx, mut now) = between(cx, me, other).await?;
    if let Some(yes) = yes
        && now.mine.as_deref() == Some("blocked")
    {
        if !yes.unblock {
            return Err(blocked_for_them());
        }
        tx.run(&UNBLOCK, [(&me, Type::INT8), (&other, Type::INT8)]).await?;
        now.mine = None;
    }
    let becomes = match (now.mine.as_deref(), now.theirs.as_deref()) {
        (Some("blocked"), _) => return Err(forbidden("Unblock this user before sending a friend request")),
        // Not that they are blocked.
        (_, Some("blocked")) => return Err(forbidden("This user is not accepting friend requests")),
        (Some("incoming_request"), _) => {
            befriend(&tx, &now, me, other).await?;
            "friend"
        }
        (Some(already), _) => already,
        (None, _) => {
            tx.run(&ASK, [(&me as _, Type::INT8), (&other as _, Type::INT8), (&"outgoing_request" as _, Type::TEXT)]).await?;
            tx.run(&ASK, [(&other as _, Type::INT8), (&me as _, Type::INT8), (&"incoming_request" as _, Type::TEXT)]).await?;
            must_still_be_there(&tx, &[me, other]).await?;
            "outgoing_request"
        }
    };
    let name = name_of(&tx, me).await?;
    if let Some(yes) = yes {
        yes.counts(&tx).await?;
    }
    tx.commit().await?;
    match now.mine.as_deref() {
        None => tell_of_a_request(cx, me, name, other),
        Some("incoming_request") => look_over_both(cx, me, other),
        _ => {}
    }
    Ok(becomes.into())
}

fn tell_of_a_request(cx: &Cx, me: Id, name: String, other: Id) {
    // One that was taken back and sent again takes the place of the first.
    let tag = format!("friend-request-{me}");
    let what = Notification { title: name, body: "Sent you a friend request".into(), url: "/friends".into(), tag, icon: Some("/icon-192.png"), ..Notification::default() };
    cx.tasks.run(notify(cx.app(), other, what));
}

/// There is a badge for having friends.
fn look_over_both(cx: &Cx, me: Id, other: Id) {
    look_over_once_a_minute(cx.app(), me);
    look_over_once_a_minute(cx.app(), other);
}

pub async fn accept(cx: &Cx, me: Id) -> Answer {
    let other = cx.path_id("targetId")?;
    let (tx, now) = between(cx, me, other).await?;
    if now.mine.as_deref() != Some("incoming_request") {
        return Err(not_found("Friend request"));
    }
    must_be_let_add_friends(&tx, me, other).await?;
    befriend(&tx, &now, me, other).await?;
    tx.commit().await?;
    look_over_both(cx, me, other);
    just_ok()
}

const PART: Query = Query { name: "be no friends", sql: "DELETE FROM relationships WHERE user_id = $1 AND target_id = $2 AND type <> 'blocked'" };

/// Also a request, whoever sent it. A block stays: this must not lift it by
/// mistake.
pub async fn remove(cx: &Cx, me: Id) -> Answer {
    let other = cx.path_id("targetId")?;
    let limits = limits(&cx.db.connection().await?, &[me]).await?;
    if limits.get(&me).is_some_and(|l| !l.can_remove_friends) {
        return Err(by_guardian("Removing friends is restricted by your parent", "friend_remove"));
    }
    let (tx, _) = between(cx, me, other).await?;
    tx.run(&PART, [(&me, Type::INT8), (&other, Type::INT8)]).await?;
    tx.run(&PART, [(&other, Type::INT8), (&me, Type::INT8)]).await?;
    tx.commit().await?;
    just_ok()
}

/// Whom they have blocked already stays so since then.
const BLOCK: Query = Query {
    name: "block",
    sql: "INSERT INTO relationships (user_id, target_id, type) VALUES ($1, $2, 'blocked')
ON CONFLICT (user_id, target_id) DO UPDATE SET type = 'blocked', created_at = now() WHERE relationships.type <> 'blocked'",
};

pub async fn block(cx: &Cx, me: Id) -> Answer {
    let mut body = cx.body().await?;
    let other = body.id("targetId");
    body.done()?;
    block_for(cx, me, other).await
}

/// Whatever else was between the two is over, except a block of the other's.
pub async fn block_for(cx: &Cx, me: Id, other: Id) -> Answer {
    if other == me {
        return Err(bad_request("Cannot block yourself"));
    }
    must_exist(&cx.db.connection().await?, other).await?;
    let (tx, _) = between(cx, me, other).await?;
    tx.run(&BLOCK, [(&me, Type::INT8), (&other, Type::INT8)]).await?;
    tx.run(&PART, [(&other, Type::INT8), (&me, Type::INT8)]).await?;
    tx.commit().await?;
    if let Err(why) = pokes::settle(cx, &cx.db.connection().await?, me, other).await {
        log!(Warn, "pokes: cannot settle them after a block", err = why.to_string());
    }
    just_ok()
}

const UNBLOCK: Query = Query { name: "unblock", sql: "DELETE FROM relationships WHERE user_id = $1 AND target_id = $2 AND type = 'blocked'" };

/// Whoever a child has blocked stays blocked until a guardian lifts it.
pub async fn unblock(cx: &Cx, me: Id) -> Answer {
    let other = cx.path_id("targetId")?;
    if !guardians_of(&cx.db.connection().await?, me).await?.is_empty() {
        return Err(by_guardian("Only your guardian can unblock someone", "unblock"));
    }
    unblock_for(cx, me, other).await
}

pub async fn unblock_for(cx: &Cx, me: Id, other: Id) -> Answer {
    cx.db.run(&UNBLOCK, [(&me, Type::INT8), (&other, Type::INT8)]).await?;
    just_ok()
}
