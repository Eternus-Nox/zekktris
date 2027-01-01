//! Somebody becomes a member of a server, by whatever way they come, or leaves
//! it (apps/api/src/services/{invites,joins,members,guilds}.ts).

use crate::app::App;
use crate::audit::Deed;
use crate::greeting::greet;
use crate::locks::lock_membership;
use crate::refusal::{Refusal, forbidden, not_found};
use crate::rights::rank;
use crate::servers::{came, remove, settle_in};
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
    lock_membership(tx, guild, who).await?;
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

/// They go by themselves, or for everybody there it looks like that. `left`
/// comes after it. `false`: they weren't in.
pub async fn leave(app: &App, tx: &Connection, guild: Id, who: Id) -> Result<bool, Refusal> {
    if !remove(tx, guild, who).await? {
        return Ok(false);
    }
    Deed { guild, by: Some(who), what: "member.leave", to: ("member", Some(who)), changes: Value::Null }.note(app, tx).await?;
    Ok(true)
}

/// The account of each before its membership, as when a bot is deleted.
const BOTS_IN: Query = Query {
    name: "their bots in a server",
    sql: "
SELECT u.id FROM guild_members m JOIN users u ON u.id = m.user_id
WHERE m.guild_id = $1 AND u.bot_owner_id = $2 ORDER BY u.id FOR KEY SHARE OF u",
};

/// The bots of theirs that are in a server: what those hear in it goes to them.
pub async fn bots_in(tx: &Connection, guild: Id, who: Id) -> Result<Vec<Id>, Failed> {
    tx.all(&BOTS_IN, [(&guild, Type::INT8), (&who, Type::INT8)]).await
}

/// Out of a server that a guardian keeps them out of, with their bots. Nobody
/// goes out of a server of their own, nor does a bot. Returns who went, for
/// `all_left`.
pub async fn leave_with_bots(app: &App, tx: &Connection, guild: Id, owner: Id, who: Id) -> Result<Vec<Id>, Refusal> {
    let mut gone = Vec::new();
    if owner == who {
        return Ok(gone);
    }
    // What they have asked for stays where they aren't in: whoever lifts the
    // block can still say yes to it.
    if rank(tx, guild, who).await?.is_some() && leave(app, tx, guild, who).await? {
        gone.push(who);
    }
    for bot in bots_in(tx, guild, who).await? {
        if bot != owner && leave(app, tx, guild, bot).await? {
            gone.push(bot);
        }
    }
    Ok(gone)
}

/// They are in: everybody hears of it.
pub async fn arrived(app: &Arc<App>, db: &Connection, guild: Id, who: Id) -> Result<(), Failed> {
    if came(app, db, guild, who).await? {
        greet(app.clone(), guild, who);
    }
    Ok(())
}
