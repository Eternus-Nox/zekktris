//! Who is still active: that says more about a large server, or about somebody with
//! many files, than how large and how many.

use super::owners::ROWS_AT_ONCE;
use crate::ids::first_at;
use std::collections::HashMap;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

const DAYS: i64 = 30;
const DAY: i64 = 24 * 60 * 60 * 1000;

#[derive(Default)]
pub struct Activity {
    /// When each person wrote last. In microseconds, or two of one moment would
    /// have no order.
    pub newest: HashMap<Id, i64>,
    /// How many messages there were in the last 30 days.
    pub in_servers: HashMap<Id, i64>,
    pub of_people: HashMap<Id, i64>,
}

row! {
    struct Newest { id: Id, newest: Option<i64> }
}
row! {
    struct Written { guild_id: Option<Id>, user_id: Option<Id>, messages: i64 }
}

/// One look into the index for each person, and not all messages.
const NEWEST: Query = Query {
    name: "when some people wrote last",
    sql: "
SELECT id, (
  SELECT (extract(epoch FROM created_at) * 1000000)::int8 FROM messages WHERE author_id = u.id AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1
) AS newest
FROM users u WHERE id > $1 ORDER BY id LIMIT $2",
};
/// The time is in the number of each message.
const WRITTEN: Query = Query {
    name: "messages of a day",
    sql: "
SELECT c.guild_id, m.author_id AS user_id, count(*) AS messages FROM messages m JOIN channels c ON c.id = m.channel_id
WHERE m.id >= $1 AND m.id < $2 AND m.deleted_at IS NULL GROUP BY 1, 2",
};

pub async fn find(db: &Connection, now: Millis) -> Result<Activity, Failed> {
    let mut found = Activity::default();
    let mut after = Id(-1);
    loop {
        let some: Vec<Newest> = db.all_long(&NEWEST, [(&after, Type::INT8), (&ROWS_AT_ONCE, Type::INT8)]).await?;
        found.newest.extend(some.iter().filter_map(|person| Some((person.id, person.newest?))));
        match some.last() {
            Some(last) if some.len() as i64 == ROWS_AT_ONCE => after = last.id,
            _ => break,
        }
    }
    for day in (1..=DAYS).rev() {
        let begins = first_at(Millis(now.0 - day * DAY));
        // Also what has come since.
        let ends = if day > 1 { first_at(Millis(now.0 - (day - 1) * DAY)) } else { Id(i64::MAX) };
        let some: Vec<Written> = db.all_long(&WRITTEN, [(&begins, Type::INT8), (&ends, Type::INT8)]).await?;
        for Written { guild_id, user_id, messages } in some {
            for (whose, id) in [(&mut found.in_servers, guild_id), (&mut found.of_people, user_id)] {
                if let Some(id) = id {
                    *whose.entry(id).or_default() += messages;
                }
            }
        }
    }
    Ok(found)
}
