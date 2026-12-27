//! Power over others. What anyone can have for the asking, without a look at
//! their rights or their rank, may only let them take part. As in
//! apps/api/src/services/{permissions,roles}.ts; the reasons are there.

use super::PARTICIPATION;
use crate::refusal::{Refusal, not_found};
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;
use zk_core::row;

pub fn gives_power(permissions: i64) -> bool {
    permissions & !PARTICIPATION != 0
}

const _: () = assert!(PARTICIPATION == 3_514_862_062);
/// The same in a statement.
macro_rules! is_power {
    ($permissions:literal) => {
        concat!("(", $permissions, " & ~3514862062::bigint) <> 0")
    };
}

macro_rules! power_in_a_channel {
    () => {
        concat!(
            "EXISTS (SELECT FROM permission_overrides o WHERE o.target_id = roles.id AND o.target_type = 'role' AND ",
            $crate::rights::power::is_power!("o.allow"),
            ")"
        )
    };
}

macro_rules! for_a_reaction {
    () => {
        "EXISTS (SELECT FROM reaction_roles r WHERE r.role_id = roles.id)"
    };
}

/// Every member can have the role, from the list of such roles or by reacting
/// to a message. A reaction doesn't give one that has power.
macro_rules! for_the_asking {
    () => {
        concat!(
            "(roles.self_assignable OR NOT (",
            $crate::rights::power::is_power!("roles.permissions"),
            " OR ",
            $crate::rights::power::power_in_a_channel!(),
            ") AND ",
            $crate::rights::power::for_a_reaction!(),
            ")"
        )
    };
}
pub(super) use {for_a_reaction, for_the_asking, is_power, power_in_a_channel};

row! {
    pub struct Held { pub managed: bool, pub self_assignable: bool, pub permissions: i64 }
}

const HOLD: Query = Query {
    name: "hold a role",
    sql: "SELECT managed, self_assignable, permissions FROM roles WHERE guild_id = $1 AND id = $2 FOR NO KEY UPDATE",
};

/// For whoever decides what a role may do and who can have it: one after the
/// other, until the end of the transaction.
pub async fn hold_role(tx: &Connection, guild: Id, role: Id) -> Result<Held, Refusal> {
    tx.one(&HOLD, [(&guild, Type::INT8), (&role, Type::INT8)]).await?.ok_or_else(|| not_found("Role"))
}

row! {
    /// What the role's own row doesn't tell.
    #[derive(Default)]
    pub struct Used { pub in_a_channel: bool, pub for_a_reaction: bool }
}

const USED: Query = Query {
    name: "how a role is used",
    sql: concat!("SELECT ", power_in_a_channel!(), " AS in_a_channel, ", for_a_reaction!(), " AS for_a_reaction FROM roles WHERE id = $1"),
};

impl Held {
    /// As in `for_the_asking!`.
    pub fn is_for_the_asking(&self, used: &Used) -> bool {
        self.self_assignable || used.for_a_reaction && !used.in_a_channel && !gives_power(self.permissions)
    }
}

const FOR_A_REACTION: Query = Query {
    name: "role for a reaction",
    sql: concat!(
        "SELECT roles.id FROM reaction_roles tie JOIN roles ON roles.id = tie.role_id WHERE tie.message_id = $1 AND tie.emoji = $2 AND NOT (",
        is_power!("roles.permissions"),
        " OR ",
        power_in_a_channel!(),
        ")"
    ),
};

/// The role that comes with this reaction to a message, and goes with it. None
/// that has power: there are some from before that was looked at.
pub async fn role_for_a_reaction(db: &Connection, message: Id, emoji: &str) -> Result<Option<Id>, Failed> {
    db.one(&FOR_A_REACTION, [(&message, Type::INT8), (&emoji, Type::TEXT)]).await
}

/// Asked for after the role is held, or it would be how things were before.
pub async fn used(tx: &Connection, role: Id) -> Result<Used, Failed> {
    Ok(tx.one(&USED, [(&role, Type::INT8)]).await?.unwrap_or_default())
}
