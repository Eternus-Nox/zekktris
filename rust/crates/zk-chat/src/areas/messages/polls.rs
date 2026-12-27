//! Polls in messages.

use crate::badges::look_over_once_a_minute;
use crate::dms::{mine, must_be_let_write};
use crate::locks::lock;
use crate::messages::tell_how_it_looks;
use crate::mutes::must_not_be_muted;
use crate::refusal::{bad_request, not_found, too_often};
use crate::request::{Answer, Cx, nothing};
use crate::rights::{MANAGE_MESSAGES, SEND_MESSAGES, must_be_free_to_talk, seen};
use std::time::Duration;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::row;

row! {
    struct Poll { message_id: Id, author_id: Option<Id> }
}

const POLL: Query = Query {
    name: "poll to end",
    sql: "
SELECT m.id AS message_id, m.author_id
FROM polls p JOIN messages m ON m.id = p.message_id WHERE p.id = $1 AND m.channel_id = $2 AND m.deleted_at IS NULL",
};

const CLOSE: Query = Query { name: "end a poll", sql: "UPDATE polls SET closed_at = $2 WHERE id = $1 AND closed_at IS NULL RETURNING id" };

/// Before its time. Again and again is fine. Whoever has left, or can't see
/// the channel any more, doesn't end their own either.
pub async fn end(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (channel, poll) = (path.id("channelId"), path.id("pollId"));
    path.done()?;

    let db = cx.db.connection().await?;
    let place = seen(&db, channel, me).await?;
    let found: Option<Poll> = db.one(&POLL, [(&poll, Type::INT8), (&channel, Type::INT8)]).await?;
    let found = found.ok_or_else(|| not_found("Poll"))?;
    if found.author_id != Some(me) {
        place.rights.must(MANAGE_MESSAGES)?;
    }
    if db.any(&CLOSE, [(&poll, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ)]).await? {
        tell_how_it_looks(cx, &db, &place, found.message_id).await?;
    }
    nothing()
}

/// Voting, and taking it back. Each goes out to everybody in the channel.
const VOTES: Limit = Limit { name: "poll-vote", most: 30, within: Duration::from_secs(10) };

row! {
    struct Question { message_id: Id, author_id: Option<Id>, several: bool, closed: bool, until: Option<Millis> }
}

/// To choose from what another poll offers, or from another channel, would go
/// around the rules there.
const QUESTION: Query = Query {
    name: "poll to vote in",
    sql: "
SELECT m.id AS message_id, m.author_id, p.multiple_choice AS several, p.closed_at IS NOT NULL AS closed, p.expires_at AS until
FROM polls p JOIN messages m ON m.id = p.message_id JOIN poll_options o ON o.poll_id = p.id
WHERE p.id = $1 AND o.id = $2 AND m.channel_id = $3 AND m.deleted_at IS NULL",
};

const TAKE_ALL_BACK: Query = Query { name: "take votes back", sql: "DELETE FROM poll_votes WHERE poll_id = $1 AND user_id = $2" };
const VOTE: Query = Query {
    name: "vote",
    sql: "INSERT INTO poll_votes (poll_id, option_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
};

pub async fn vote(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (channel, poll, option) = (path.id("channelId"), path.id("pollId"), path.id("optionId"));
    path.done()?;
    VOTES.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;

    let db = cx.db.connection().await?;
    must_not_be_muted(&db, me).await?;
    let place = seen(&db, channel, me).await?;
    if let Some(guild) = place.guild_id {
        must_be_free_to_talk(&db, guild, me).await?;
    } else if let Some(other) = mine(&db, channel, me).await?.other {
        must_be_let_write(&db, me, other).await?;
    }
    let tx = cx.db.begin().await?;
    // Two taps at once: the second one wouldn't find what it has to take back.
    lock(&tx, &poll.to_string(), me).await?;
    let found: Option<Question> = tx.one(&QUESTION, [(&poll, Type::INT8), (&option, Type::INT8), (&channel, Type::INT8)]).await?;
    let question = found.ok_or_else(|| not_found("Poll option"))?;
    if question.closed {
        return Err(bad_request("Poll is closed"));
    }
    if question.until.is_some_and(|until| until <= Millis::now()) {
        return Err(bad_request("Poll has expired"));
    }
    place.rights.must(SEND_MESSAGES)?;
    if !question.several {
        tx.run(&TAKE_ALL_BACK, [(&poll, Type::INT8), (&me, Type::INT8)]).await?;
    }
    tx.run(&VOTE, [(&poll, Type::INT8), (&option, Type::INT8), (&me, Type::INT8)]).await?;
    tx.commit().await?;
    tell_how_it_looks(cx, &db, &place, question.message_id).await?;
    if let Some(author) = question.author_id.filter(|author| *author != me) {
        look_over_once_a_minute(cx.app(), author);
    }
    nothing()
}

row! {
    struct TakenBack { message_id: Id, there_was_one: bool }
}

const TAKE_BACK: Query = Query {
    name: "take a vote back",
    sql: "
WITH poll AS (
  SELECT p.id, m.id AS message_id FROM polls p JOIN messages m ON m.id = p.message_id WHERE p.id = $1 AND m.channel_id = $2 AND m.deleted_at IS NULL
), gone AS (
  DELETE FROM poll_votes WHERE poll_id IN (SELECT id FROM poll) AND option_id = $3 AND user_id = $4 RETURNING 1
)
SELECT message_id, EXISTS (SELECT 1 FROM gone) AS there_was_one FROM poll",
};

pub async fn take_back(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (channel, poll, option) = (path.id("channelId"), path.id("pollId"), path.id("optionId"));
    path.done()?;
    VOTES.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;

    let db = cx.db.connection().await?;
    let place = seen(&db, channel, me).await?;
    let vote = [(&poll, Type::INT8), (&channel, Type::INT8), (&option, Type::INT8), (&me, Type::INT8)];
    let taken: Option<TakenBack> = db.one(&TAKE_BACK, vote.map(|(id, t)| (id as _, t))).await?;
    let taken = taken.ok_or_else(|| not_found("Poll"))?;
    if taken.there_was_one {
        tell_how_it_looks(cx, &db, &place, taken.message_id).await?;
    }
    nothing()
}
