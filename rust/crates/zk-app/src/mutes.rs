//! Muted on the whole site by its staff: they read, but say nothing
//! (apps/api/src/services/instanceMutes.ts).

use crate::refusal::{Refusal, muted};
use std::collections::HashSet;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    struct Mute { until: Option<Millis> }
}

/// A bot is muted with its owner.
const MUTE: Query = Query {
    name: "mute",
    sql: "
SELECT mute.until FROM users u LEFT JOIN users owner ON owner.id = u.bot_owner_id
CROSS JOIN LATERAL (VALUES (1, u.muted_at, u.muted_until), (2, owner.muted_at, owner.muted_until)) mute (nth, since, until)
WHERE u.id = $1 AND mute.since IS NOT NULL AND (mute.until IS NULL OR mute.until > now())
ORDER BY mute.nth LIMIT 1",
};

/// Asked before everything that lets somebody say something. Looked up each
/// time: whoever is unmuted can write the next moment.
pub async fn must_not_be_muted(db: &Connection, me: Id) -> Result<(), Refusal> {
    let mute: Option<Mute> = db.one(&MUTE, [(&me, Type::INT8)]).await?;
    mute.map_or(Ok(()), |m| Err(muted(m.until)))
}

const MUTED: Query = Query {
    name: "who is muted",
    sql: "
SELECT u.id FROM users u LEFT JOIN users owner ON owner.id = u.bot_owner_id
WHERE u.id = ANY($1) AND (u.muted_at IS NOT NULL AND (u.muted_until IS NULL OR u.muted_until > now())
  OR owner.muted_at IS NOT NULL AND (owner.muted_until IS NULL OR owner.muted_until > now()))",
};

/// Who among them is.
pub async fn muted_among(db: &Connection, people: &[Id]) -> Result<HashSet<Id>, Failed> {
    Ok(db.all(&MUTED, [(&people, Type::INT8_ARRAY)]).await?.into_iter().collect())
}
