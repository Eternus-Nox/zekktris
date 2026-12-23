//! Polls in messages.

use crate::messages::tell_how_it_looks;
use crate::refusal::not_found;
use crate::request::{Answer, Cx, nothing};
use crate::rights::{MANAGE_MESSAGES, any_place};
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    struct Poll { message_id: Id, channel_id: Id, author_id: Option<Id>, open: bool }
}

const POLL: Query = Query {
    name: "poll to end",
    sql: "
SELECT m.id AS message_id, m.channel_id, m.author_id, p.closed_at IS NULL AS open
FROM polls p JOIN messages m ON m.id = p.message_id WHERE p.id = $1 AND m.deleted_at IS NULL",
};

const CLOSE: Query = Query { name: "end a poll", sql: "UPDATE polls SET closed_at = $2 WHERE id = $1 AND closed_at IS NULL" };

/// Before its time. Again and again is fine.
pub async fn end(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    // Where it is follows from the poll.
    let (_, poll) = (path.id("channelId"), path.id("pollId"));
    path.done()?;

    let db = cx.db.connection().await?;
    let found: Option<Poll> = db.one(&POLL, [(&poll, Type::INT8)]).await?;
    let found = found.ok_or_else(|| not_found("Poll"))?;
    let place = any_place(&db, found.channel_id, me).await?.filter(|p| p.belongs || !p.is_dm()).ok_or_else(|| not_found("Poll"))?;
    if found.author_id != Some(me) {
        place.rights.must(MANAGE_MESSAGES)?;
    }
    if found.open {
        db.run(&CLOSE, [(&poll, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    }
    tell_how_it_looks(cx, &db, &place, found.message_id).await?;
    nothing()
}
