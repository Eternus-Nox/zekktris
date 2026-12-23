//! DMs, as the one asking finds them (apps/api/src/services/dms.ts, streaks.ts,
//! pokes.ts).

use crate::channels;
use crate::channels::Channel;
use crate::family::{guardians, kept_apart};
use crate::lists::distinct;
use crate::people::{PublicUser, is_false, people};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::try_join;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    #[derive(Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct DmRow {
        e2ee_enabled: bool,
        e2ee_salt: Option<String>,
        e2ee_verifier: Option<String>,
        e2ee_purge_proof_set: bool,
        /// It is encrypted, but not for these two (see `Guardians::read_along`).
        #[serde(skip_serializing_if = "is_false")]
        e2ee_suppressed: bool,
        /// How many days on end both have written.
        #[serde(skip_serializing_if = "Option::is_none")]
        streak: Option<i32>,
        #[serde(skip)]
        others: Vec<Id>,
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Dm {
    #[serde(flatten)]
    channel: Channel,
    recipients: Vec<Arc<PublicUser>>,
    #[serde(flatten)]
    row: DmRow,
    #[serde(skip_serializing_if = "Option::is_none")]
    pending_poke: Option<Poke>,
}

/// A streak lives as long as it was counted today or yesterday.
const DMS: Query = Query {
    name: "dms",
    sql: channels!(
        "false",
        "JOIN dm_recipients mine ON mine.channel_id = c.id AND mine.user_id = $1
LEFT JOIN dm_streaks s ON s.channel_id = c.id AND s.streak > 0 AND s.last_counted_day IN (
  to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD'), to_char(now() AT TIME ZONE 'UTC' - interval '1 day', 'YYYY-MM-DD')
)
ORDER BY c.last_message_id DESC, c.id",
        ", c.e2ee_enabled, c.e2ee_salt, c.e2ee_verifier, c.e2ee_purge_proof_hash IS NOT NULL AS e2ee_purge_proof_set, false AS e2ee_suppressed,
  CASE WHEN s.streak > 10000 THEN 10000 ELSE s.streak END AS streak, ARRAY(SELECT user_id FROM dm_recipients WHERE channel_id = c.id AND user_id <> $1 ORDER BY user_id) AS others"
    ),
};

/// The last one written in first.
pub async fn dms(db: &Connection, me: Id) -> Result<Vec<Dm>, Failed> {
    let stored: Vec<(Channel, DmRow)> = db.all(&DMS, [(&me, Type::INT8)]).await?;
    let everyone = distinct(stored.iter().flat_map(|(_, s)| &s.others).chain([&me]).map(|id| Some(*id)));
    let (people, guardians, mut pokes) = try_join!(people(db, &everyone), guardians(db, &everyone), pokes(db, me))?;
    let dm = |(channel, mut row): (Channel, DmRow)| {
        let between_two = channel.kind == "dm";
        if between_two && row.others.first().is_some_and(|other| guardians.read_along(me, *other)) {
            row = DmRow { e2ee_suppressed: row.e2ee_enabled, e2ee_enabled: false, e2ee_salt: None, e2ee_verifier: None, e2ee_purge_proof_set: false, ..row };
        }
        Dm {
            pending_poke: pokes.remove(&channel.id).filter(|_| between_two),
            recipients: row.others.iter().filter_map(|id| people.get(id).cloned()).collect(),
            channel,
            row,
        }
    };
    Ok(stored.into_iter().map(dm).collect())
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
        emoji: String,
        initiator_id: Id,
        created_at: Millis,
        /// How many there are.
        count: i64,
        /// All of them.
        seen: bool,
    }
}

/// From three days. Not from someone who has left the DM, nor across a block.
const POKES: Query = Query {
    name: "pokes",
    sql: "
SELECT DISTINCT ON (p.channel_id) p.channel_id, p.id, p.poke_type,
  CASE p.poke_type WHEN 'heart' THEN '❤️' WHEN 'wave' THEN '👋' WHEN 'like' THEN '👍' WHEN 'fire' THEN '🔥' ELSE '👉' END AS emoji,
  p.initiator_id, p.created_at, count(*) OVER of_the_dm AS count, bool_and(p.seen) OVER of_the_dm AS seen
FROM pokes p
WHERE p.recipient_id = $1 AND NOT p.resolved AND p.created_at > now() - interval '72 hours'
  AND EXISTS (SELECT 1 FROM dm_recipients WHERE channel_id = p.channel_id AND user_id = p.initiator_id)
  AND NOT EXISTS (
    SELECT 1 FROM relationships WHERE type = 'blocked' AND (user_id, target_id) IN (($1, p.initiator_id), (p.initiator_id, $1))
  )
WINDOW of_the_dm AS (PARTITION BY p.channel_id)
ORDER BY p.channel_id, p.id DESC",
};

/// By DM. One from someone they may not write with is left out: it couldn't be
/// answered.
async fn pokes(db: &Connection, me: Id) -> Result<HashMap<Id, Poke>, Failed> {
    let pokes: Vec<Poke> = db.all(&POKES, [(&me, Type::INT8)]).await?;
    let apart = kept_apart(db, me, &distinct(pokes.iter().map(|p| Some(p.initiator_id)))).await?;
    Ok(pokes.into_iter().filter(|p| !apart.contains(&p.initiator_id)).map(|p| (p.channel_id, p)).collect())
}
