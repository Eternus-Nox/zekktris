//! Locks that hold for a transaction. Node takes the same ones, so the names
//! must be the same to the letter.

use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;

const LOCK: Query = Query { name: "lock", sql: "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))" };

/// Waits until nobody else has it.
pub async fn lock(db: &Connection, what: &str, of: Id) -> Result<(), Failed> {
    db.run(&LOCK, [(&format!("{what}:{of}"), Type::TEXT)]).await
}
