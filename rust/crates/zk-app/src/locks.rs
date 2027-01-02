//! Locks that hold for a transaction. Node takes the same ones, so the names
//! must be the same to the letter.

use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;

const LOCK: Query = Query { name: "lock", sql: "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))" };

/// Waits until nobody else has it.
pub async fn lock(db: &Connection, what: &str, of: Id) -> Result<(), Failed> {
    db.run(&LOCK, [(&format!("{what}:{of}"), Type::TEXT)]).await
}

/// Before somebody gets into a server, is banned from it, or is kept out of it
/// by a guardian. Whoever comes last wins.
pub async fn lock_membership(db: &Connection, guild: Id, who: Id) -> Result<(), Failed> {
    lock(db, &format!("member:{guild}"), who).await
}

const LOCK_TWO: Query = Query { name: "lock for somebody in a channel", sql: "SELECT pg_advisory_xact_lock($1, $2)" };

/// For somebody who writes into a channel. Of both ids only the lower half fits
/// in: now and then two will wait for each other who needn't.
pub async fn lock_writer(db: &Connection, channel: Id, who: Id) -> Result<(), Failed> {
    db.run(&LOCK_TWO, [(&(channel.0 as i32), Type::INT4), (&(who.0 as i32), Type::INT4)]).await
}

/// The one that Node takes for a streak, under no name but the id of its DM.
pub async fn lock_streak(db: &Connection, dm: Id) -> Result<(), Failed> {
    db.run(&LOCK, [(&dm.to_string(), Type::TEXT)]).await
}

const HOLD: Query = Query { name: "hold an account for changes", sql: "SELECT 1 FROM users WHERE id = $1 FOR UPDATE" };

/// Before anything about how somebody gets into their account, and what is
/// mailed to them for it. Its row comes before all of those.
pub async fn hold_account(db: &Connection, who: Id) -> Result<(), Failed> {
    db.run(&HOLD, [(&who, Type::INT8)]).await
}

/// These names are hashed to 32 bits.
const FAMILY: Query = Query { name: "family lock", sql: "SELECT pg_advisory_xact_lock(hashtext($1))" };

/// Before one becomes the guardian of the other: neither may get one too many.
pub async fn lock_family(db: &Connection, child: Id, guardian: Id) -> Result<(), Failed> {
    db.run(&FAMILY, [(&format!("supchild:{child}"), Type::TEXT)]).await?;
    db.run(&FAMILY, [(&format!("supparent:{guardian}"), Type::TEXT)]).await
}
