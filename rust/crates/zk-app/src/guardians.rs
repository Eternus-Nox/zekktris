//! Who watches over whom, and what a child's apps are told of it
//! (apps/api/src/services/supervision.ts).

use crate::app::App;
use crate::family::{Limits, limits};
use crate::minor;
use crate::refusal::{Refusal, forbidden};
use serde::Serialize;
use tokio::try_join;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;

/// From the moment that a link was accepted. On the child's 18th birthday it
/// ends by itself, whatever stands in its row until the next clean-up.
#[macro_export]
macro_rules! guarded {
    ($link:literal, $child:literal) => {
        concat!($link, ".status = 'active' AND ", $crate::grown_up!($child), " IS NOT TRUE")
    };
}

const GUARDIANS: Query = Query {
    name: "guardians of someone",
    sql: concat!("SELECT l.parent_id AS id FROM parent_child_links l JOIN users u ON u.id = l.child_id WHERE l.child_id = $1 AND ", guarded!("l", "u"), " ORDER BY id"),
};

pub async fn guardians_of(db: &Connection, child: Id) -> Result<Vec<Id>, Failed> {
    db.all(&GUARDIANS, [(&child, Type::INT8)]).await
}

/// Before anything is read or changed for a child in the name of `me`.
pub async fn must_watch_over(db: &Connection, me: Id, child: Id) -> Result<(), Refusal> {
    if guardians_of(db, child).await?.contains(&me) { Ok(()) } else { Err(forbidden("You do not supervise this account")) }
}

const KEPT_OUT: Query =
    Query { name: "servers a child is kept out of", sql: "SELECT guild_id AS id FROM child_blocked_guilds WHERE child_id = $1 ORDER BY id" };

pub async fn kept_out_of(db: &Connection, child: Id) -> Result<Vec<Id>, Failed> {
    db.all(&KEPT_OUT, [(&child, Type::INT8)]).await
}

const KEPT_OUT_OF_ONE: Query = Query {
    name: "whether a child is kept out of a server",
    sql: concat!(
        "
SELECT 1 FROM child_blocked_guilds b JOIN parent_child_links l ON l.child_id = b.child_id JOIN users u ON u.id = b.child_id
WHERE b.child_id = $1 AND b.guild_id = $2 AND ",
        guarded!("l", "u"),
        " LIMIT 1"
    ),
};

/// Of whoever has no guardian any more, no block counts.
pub async fn is_kept_out(db: &Connection, child: Id, server: Id) -> Result<bool, Failed> {
    db.any(&KEPT_OUT_OF_ONE, [(&child, Type::INT8), (&server, Type::INT8)]).await
}

const MINOR: Query = Query { name: "whether someone is a minor", sql: concat!("SELECT 1 FROM users u WHERE id = $1 AND ", minor!("u")) };

pub async fn is_minor(db: &Connection, who: Id) -> Result<bool, Failed> {
    db.any(&MINOR, [(&who, Type::INT8)]).await
}

/// What somebody may do, and nothing of who decides it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct State {
    restrictions: Option<Limits>,
    supervised: bool,
    is_minor: bool,
    /// Under 18 and without a guardian.
    restricted_heavily: bool,
    blocked_guild_ids: Vec<Id>,
}

/// After every change to what a child may do: their apps go by what they heard
/// last. The change stands if this goes wrong.
pub async fn tell_child(app: &App, child: Id) {
    match state(app, child).await {
        Ok(state) => app.publish("FAMILY_SUPERVISION_UPDATE", &Audience::User { user_id: child }, &state),
        Err(why) => log!(Warn, "family: cannot tell a child what has changed", err = why.to_string()),
    }
}

const WAITED: Query = Query {
    name: "who has waited for a guardian's yes",
    sql: "SELECT parent_id AS id FROM parent_child_links WHERE child_id = $1 AND status = 'pending' AND agreed_at > now() - interval '30 days' ORDER BY id",
};

/// Somebody else watches over a child, or wants to. Its guardians hear of that
/// too, also a new one: their apps then ask again who belongs to the family. When
/// the last one is gone, it is those who have waited for their yes. Each gets
/// their own state, which says nothing of the others.
pub async fn tell_family(app: &App, child: Id) {
    tell_child(app, child).await;
    match others(app, child).await {
        Ok(others) => {
            for other in others {
                tell_child(app, other).await;
            }
        }
        Err(why) => log!(Warn, "family: cannot tell the guardians of a new one", err = why.to_string()),
    }
}

async fn others(app: &App, child: Id) -> Result<Vec<Id>, Failed> {
    let guardians: Vec<Id> = app.db.all(&GUARDIANS, [(&child, Type::INT8)]).await?;
    if guardians.is_empty() { app.db.all(&WAITED, [(&child, Type::INT8)]).await } else { Ok(guardians) }
}

async fn state(app: &App, child: Id) -> Result<State, Failed> {
    let db = app.db.connection().await?;
    let alone = [child];
    let (mut limits, guardians, blocked_guild_ids, is_minor) = try_join!(limits(&db, &alone), guardians_of(&db, child), kept_out_of(&db, child), is_minor(&db, child))?;
    let supervised = !guardians.is_empty();
    Ok(State { restrictions: limits.remove(&child), supervised, is_minor, restricted_heavily: is_minor && !supervised, blocked_guild_ids })
}
