//! Somebody becomes a member of a server, by whatever way they come
//! (apps/api/src/services/{invites,joins,members}.ts).

use crate::app::App;
use crate::audit::Deed;
use crate::greeting::greet;
use crate::locks::lock;
use crate::refusal::{Refusal, forbidden, not_found};
use crate::servers::{came, settle_in};
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;

/// For each person, before they get in by themselves or with a guardian's yes.
/// Every member hears of it, and there may be a greeting.
pub const JOINS: Limit = Limit { name: "guild-join", most: 30, within: Duration::from_secs(600) };

const BAN: Query = Query { name: "is there a ban", sql: "SELECT 1 FROM bans WHERE guild_id = $1 AND user_id = $2" };

/// Whoever bans them at this moment waits until they are in, and then removes
/// them.
pub async fn must_not_be_banned(tx: &Connection, guild: Id, who: Id, otherwise: &str) -> Result<(), Refusal> {
    lock(tx, &format!("member:{guild}"), who).await?;
    if tx.any(&BAN, [(&guild, Type::INT8), (&who, Type::INT8)]).await? { Err(forbidden(otherwise)) } else { Ok(()) }
}

const ADD: Query = Query {
    name: "add a member",
    sql: "INSERT INTO guild_members (guild_id, user_id, membership_state) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING 1",
};

/// `false`: they were in it already.
pub async fn add(tx: &Connection, guild: Id, who: Id, state: &str) -> Result<bool, Refusal> {
    Ok(tx.any(&ADD, [(&guild, Type::INT8), (&who, Type::INT8), (&state, Type::TEXT)]).await?)
}

/// They can read what was written before they came, but nothing of it is new.
/// Whoever was here before goes on where they stopped.
const NOTHING_UNREAD: Query = Query {
    name: "nothing unread for a newcomer",
    sql: "
INSERT INTO read_states (user_id, channel_id, last_message_id, mention_count, updated_at)
SELECT $2, id, last_message_id, 0, now() FROM channels WHERE guild_id = $1 AND last_message_id IS NOT NULL
ON CONFLICT DO NOTHING",
};

/// A person, who may first have to say that they have read the rules. `how`
/// they came is for the log. `false`: they were in it already.
pub async fn let_in(app: &App, tx: &Connection, guild: Id, who: Id, has_rules: bool, how: Value) -> Result<bool, Refusal> {
    if !add(tx, guild, who, if has_rules { "pending" } else { "active" }).await? {
        return Ok(false);
    }
    Deed { guild, by: Some(who), what: "member.join", to: ("member", Some(who)), changes: how }.note(app, tx).await?;
    settle_in(tx, guild, who).await?;
    tx.run(&NOTHING_UNREAD, [(&guild, Type::INT8), (&who, Type::INT8)]).await?;
    Ok(true)
}

/// Whether nobody comes in with an invite any more.
#[macro_export]
macro_rules! is_over {
    ($invite:literal) => {
        concat!("(coalesce(", $invite, ".uses >= ", $invite, ".max_uses, false) OR coalesce(", $invite, ".expires_at < now(), false))")
    };
}

const USE: Query = Query {
    name: "use an invite",
    sql: "
UPDATE invites SET uses = uses + 1
WHERE code = $1 AND (max_uses IS NULL OR uses < max_uses) AND (expires_at IS NULL OR expires_at > now()) RETURNING 1",
};

/// As long as it can be used. Whoever is in already doesn't need it. It is the
/// last thing before the commit, because the next one with the same link waits
/// here for it.
pub async fn use_invite(tx: &Connection, code: &str) -> Result<(), Refusal> {
    if tx.any(&USE, [(&code, Type::TEXT)]).await? { Ok(()) } else { Err(not_found("Invite")) }
}

/// They are in: everybody hears of it.
pub async fn arrived(app: &Arc<App>, db: &Connection, guild: Id, who: Id) -> Result<(), Failed> {
    if came(app, db, guild, who).await? {
        greet(app.clone(), guild, who);
    }
    Ok(())
}
