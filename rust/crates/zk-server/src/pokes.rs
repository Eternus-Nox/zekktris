//! Pokes, and which of them still wait for an answer
//! (apps/api/src/services/pokes.ts).

use crate::app::App;
use crate::family::kept_apart;
use crate::lists::distinct;
use serde::{Serialize, Serializer};
use std::collections::HashMap;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

/// What one can send.
pub struct Kind {
    pub name: &'static str,
    pub emoji: &'static str,
    /// After the name of whoever sent it.
    pub done: &'static str,
}

pub const KINDS: [Kind; 5] = [
    Kind { name: "poke", emoji: "👉", done: "poked you" },
    Kind { name: "heart", emoji: "❤️", done: "sent you a heart" },
    Kind { name: "wave", emoji: "👋", done: "waved at you" },
    Kind { name: "like", emoji: "👍", done: "liked you" },
    Kind { name: "fire", emoji: "🔥", done: "sent you fire" },
];

impl Kind {
    /// One that we don't know looks like a plain poke.
    pub fn of(name: &str) -> &'static Kind {
        KINDS.iter().find(|k| k.name == name).unwrap_or(&KINDS[0])
    }
}

row! {
    /// The last poke in a DM that wasn't answered.
    #[derive(Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Poke {
        #[serde(skip)]
        channel_id: Id,
        id: Id,
        poke_type: String,
        /// By the name of its kind.
        #[serde(serialize_with = "emoji")]
        emoji: String,
        initiator_id: Id,
        created_at: Millis,
        /// How many there are.
        count: i64,
        /// All of them.
        seen: bool,
    }
}

fn emoji<S: Serializer>(kind: &str, s: S) -> Result<S::Ok, S::Error> {
    s.serialize_str(Kind::of(kind).emoji)
}

/// From three days. Not from someone who has left the DM, nor across a block.
const POKES: Query = Query {
    name: "pokes",
    sql: "
SELECT DISTINCT ON (p.channel_id) p.channel_id, p.id, p.poke_type, p.poke_type AS emoji, p.initiator_id, p.created_at,
  count(*) OVER of_the_dm AS count, bool_and(p.seen) OVER of_the_dm AS seen
FROM pokes p
WHERE p.recipient_id = $1 AND NOT p.resolved AND p.created_at > now() - interval '72 hours' AND ($2::bigint IS NULL OR p.channel_id = $2)
  AND EXISTS (SELECT 1 FROM dm_recipients WHERE channel_id = p.channel_id AND user_id = $1)
  AND EXISTS (SELECT 1 FROM dm_recipients WHERE channel_id = p.channel_id AND user_id = p.initiator_id)
  AND NOT EXISTS (
    SELECT 1 FROM relationships WHERE type = 'blocked' AND (user_id, target_id) IN (($1, p.initiator_id), (p.initiator_id, $1))
  )
WINDOW of_the_dm AS (PARTITION BY p.channel_id)
ORDER BY p.channel_id, p.id DESC",
};

/// By DM, or only that of one DM. One from someone they may not write with is
/// left out: it couldn't be answered.
pub async fn pokes(db: &Connection, me: Id, dm: Option<Id>) -> Result<HashMap<Id, Poke>, Failed> {
    let pokes: Vec<Poke> = db.all(&POKES, [(&me as _, Type::INT8), (&dm as _, Type::INT8)]).await?;
    let apart = kept_apart(db, me, &distinct(pokes.iter().map(|p| Some(p.initiator_id)))).await?;
    Ok(pokes.into_iter().filter(|p| !apart.contains(&p.initiator_id)).map(|p| (p.channel_id, p)).collect())
}

/// Tells someone's own devices what waits for them in a DM. Whoever poked them
/// isn't told: whether it was looked at or answered is not their business.
pub async fn tell(app: &App, db: &Connection, me: Id, dm: Id) -> Result<(), Failed> {
    #[derive(Serialize)]
    struct State<'a> {
        channel_id: Id,
        pending: Option<Pending<'a>>,
    }
    #[derive(Serialize)]
    struct Pending<'a> {
        id: Id,
        poke_type: &'a str,
        emoji: &'static str,
        initiator_id: Id,
        created_at: Millis,
        count: i64,
        seen: bool,
    }
    let pokes = pokes(db, me, Some(dm)).await?;
    let pending = pokes.get(&dm).map(|p| Pending {
        id: p.id,
        poke_type: &p.poke_type,
        emoji: Kind::of(&p.poke_type).emoji,
        initiator_id: p.initiator_id,
        created_at: p.created_at,
        count: p.count,
        seen: p.seen,
    });
    app.publish("POKE_STATE", &Audience::User { user_id: me }, &State { channel_id: dm, pending });
    Ok(())
}

const ANSWER: Query = Query {
    name: "answer pokes",
    sql: "UPDATE pokes SET resolved = true, seen = true WHERE channel_id = $1 AND recipient_id = $2 AND NOT resolved RETURNING 1",
};

/// Whether any waited for them. [`tell`] them after the commit.
pub async fn answer(db: &Connection, dm: Id, me: Id) -> Result<bool, Failed> {
    db.any(&ANSWER, [(&dm, Type::INT8), (&me, Type::INT8)]).await
}

row! {
    struct Settled { channel_id: Id, recipient_id: Id }
}

const SETTLE: Query = Query {
    name: "settle pokes",
    sql: "
WITH settled AS (
  UPDATE pokes SET resolved = true, seen = true
  WHERE NOT resolved AND (recipient_id, initiator_id) IN (($1, $2), ($2, $1))
  RETURNING channel_id, recipient_id
)
SELECT DISTINCT channel_id, recipient_id FROM settled ORDER BY recipient_id, channel_id",
};

/// After a block: none of those they sent each other is waiting any more, nor
/// comes back when the block is lifted.
pub async fn settle(app: &App, db: &Connection, a: Id, b: Id) -> Result<(), Failed> {
    let settled: Vec<Settled> = db.all(&SETTLE, [(&a, Type::INT8), (&b, Type::INT8)]).await?;
    for s in settled {
        tell(app, db, s.recipient_id, s.channel_id).await?;
    }
    Ok(())
}
