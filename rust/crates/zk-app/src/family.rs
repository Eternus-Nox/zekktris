//! Children and their guardians (apps/api/src/services/supervision.ts).
//!
//! Before they are 18, people may do what a guardian lets them, and without a
//! guardian next to nothing. On their 18th birthday all of that is over, from
//! one moment to the next.

use crate::lists::grouped;
use crate::refusal::{Refusal, by_guardian};
use hmac::{Hmac, Mac as _};
use serde::Serialize;
use sha2::Sha256;
use std::collections::{HashMap, HashSet};
use tokio::try_join;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;
use zk_core::row;
use zk_core::token::keyed_for;

/// Whether someone in `users` is 18 by now. NULL if they haven't said when they
/// were born.
#[macro_export]
macro_rules! grown_up {
    ($who:literal) => {
        concat!("(", $who, ".date_of_birth <= (now() AT TIME ZONE 'UTC')::date - interval '18 years')")
    };
}

/// Whether someone in `users` is between 13 and 18: a child here, who can be
/// nobody's guardian. Never NULL.
#[macro_export]
macro_rules! minor {
    ($who:literal) => {
        concat!("(", $who, ".date_of_birth <= (now() AT TIME ZONE 'UTC')::date - interval '13 years' AND ", $crate::grown_up!($who), " IS FALSE)")
    };
}

row! {
    /// What someone may do who isn't free to do everything.
    #[derive(Debug, Clone, PartialEq, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Limits {
        #[serde(skip)]
        whose: Id,
        pub can_add_friends: bool,
        pub can_remove_friends: bool,
        pub allow_voice: bool,
        pub allow_video: bool,
        pub allow_stream: bool,
        pub allow_create_guild: bool,
        pub allow_join_guilds: bool,
        allow_messaging: bool,
        /// With whom they may write: `all`, `friends` or `none`.
        dm_policy: String,
        filter_profanity: bool,
    }
}

impl Limits {
    pub fn must_let_write(&self) -> Result<(), Refusal> {
        if self.allow_messaging { Ok(()) } else { Err(by_guardian("Messaging is restricted — connect a guardian to continue", "messaging")) }
    }
}

#[cfg(any(test, feature = "for-tests"))]
impl Limits {
    pub fn for_calls(allow_video: bool, allow_stream: bool) -> Limits {
        Limits {
            whose: Id(1),
            can_add_friends: true,
            can_remove_friends: true,
            allow_voice: true,
            allow_video,
            allow_stream,
            allow_create_guild: true,
            allow_join_guilds: true,
            allow_messaging: true,
            dm_policy: "all".into(),
            filter_profanity: false,
        }
    }
}

/// Whoever hasn't said when they were born counts as grown up, unless they
/// have a guardian. A bot is held to what its owner is.
const LIMITS: Query = Query {
    name: "limits",
    sql: concat!(
        "
SELECT who.id AS whose, guarded AND coalesce(l.can_add_friends, true) AS can_add_friends, guarded AND coalesce(l.can_remove_friends, true) AS can_remove_friends,
  guarded AND coalesce(l.allow_voice, true) AS allow_voice, guarded AND coalesce(l.allow_video, true) AS allow_video,
  guarded AND coalesce(l.allow_stream, true) AS allow_stream, guarded AND coalesce(l.allow_create_guild, true) AS allow_create_guild,
  guarded AND coalesce(l.allow_join_guilds, true) AS allow_join_guilds, guarded AND coalesce(l.allow_messaging, true) AS allow_messaging,
  CASE WHEN guarded THEN coalesce(l.dm_policy, 'friends') ELSE 'none' END AS dm_policy, NOT guarded OR coalesce(l.filter_profanity, true) AS filter_profanity
FROM users who JOIN users u ON u.id = coalesce(who.bot_owner_id, who.id)
CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM parent_child_links WHERE child_id = u.id AND status = 'active') AS guarded) x
LEFT JOIN child_restrictions l ON l.child_id = u.id
WHERE who.id = ANY($1) AND ",
        grown_up!("u"),
        " IS NOT TRUE AND (guarded OR u.date_of_birth IS NOT NULL)"
    ),
};

/// Of those among them who have any.
pub async fn limits(db: &Connection, people: &[Id]) -> Result<HashMap<Id, Limits>, Failed> {
    let found: Vec<Limits> = db.all(&LIMITS, [(&people, Type::INT8_ARRAY)]).await?;
    Ok(found.into_iter().map(|l| (l.whose, l)).collect())
}

const FRIENDS: Query = Query {
    name: "friends among them",
    sql: "SELECT target_id AS id FROM relationships WHERE user_id = $1 AND target_id = ANY($2) AND type = 'friend'",
};

/// With whom among `others` someone may not write, for the limits of either.
pub async fn kept_apart(db: &Connection, me: Id, others: &[Id]) -> Result<HashSet<Id>, Failed> {
    if others.is_empty() {
        return Ok(HashSet::new());
    }
    let everyone = [others, &[me]].concat();
    let (limits, friends) = try_join!(limits(db, &everyone), db.all(&FRIENDS, [(&me, Type::INT8), (&others, Type::INT8_ARRAY)]))?;
    let friends: Vec<Id> = friends;
    let apart = |other: &Id| {
        let policies = [limits.get(&me), limits.get(other)].into_iter().flatten();
        let allowed = |l: &Limits| l.dm_policy == "all" || l.dm_policy == "friends" && friends.contains(other);
        *other != me && !policies.into_iter().all(allowed)
    };
    Ok(others.iter().copied().filter(apart).collect())
}

row! {
    struct Link { child: Id, guardian: Id }
}

const GUARDIANS: Query = Query {
    name: "guardians",
    sql: concat!(
        "SELECT child_id AS child, parent_id AS guardian FROM parent_child_links JOIN users u ON u.id = child_id
WHERE child_id = ANY($1) AND parent_child_links.status = 'active' AND ",
        grown_up!("u"),
        " IS NOT TRUE"
    ),
};

/// Who watches over whom, among some people.
pub struct Guardians(HashMap<Id, Vec<Link>>);

pub async fn guardians(db: &Connection, people: &[Id]) -> Result<Guardians, Failed> {
    Ok(Guardians(grouped(db.all(&GUARDIANS, [(&people, Type::INT8_ARRAY)]).await?, |l: &Link| l.child)))
}

impl Guardians {
    /// A guardian reads what their child writes, so the two others can't have
    /// it encrypted. The two may if one of them is the guardian. Someone whose
    /// peer has left the DM is asked about alone, as both.
    pub fn read_along(&self, a: Id, b: Id) -> bool {
        let someone_else = |child: Id, other: Id| self.0.get(&child).is_some_and(|links| links.iter().all(|l| l.guardian != other));
        someone_else(a, b) || someone_else(b, a)
    }
}

/// How a child finds the guardian they asked, until that one says yes. Their
/// own id would tell whose the address is that the child typed.
pub struct Handles(Hmac<Sha256>);

impl Handles {
    pub fn new(secret: &str) -> Handles {
        Handles(keyed_for("zekktris/guardian-invite-handle/v1", secret))
    }

    pub fn of(&self, child: Id, guardian: Id) -> Id {
        let mac = self.0.clone().chain_update(format!("{child}:{guardian}")).finalize().into_bytes();
        let first = mac.first_chunk().map_or(0, |bytes| u64::from_be_bytes(*bytes));
        Id((first >> 2) as i64)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn makes_the_handles_that_node_makes() {
        let handles = Handles::new("test-only-jwt-secret-minimum-32-characters-long");
        assert_eq!(handles.of(Id(7), Id(394101933712871424)), Id(2274432952956533529));
        assert_eq!(handles.of(Id(394101933712871424), Id(9007199254740993)), Id(3944747691180184730));
    }

    #[test]
    fn a_guardian_is_the_only_one_to_talk_to_in_secret() {
        let guardians = Guardians(HashMap::from([(Id(1), vec![Link { child: Id(1), guardian: Id(8) }, Link { child: Id(1), guardian: Id(9) }])]));
        for (a, b, expected) in [(1, 2, true), (1, 8, false), (9, 1, false), (8, 9, false), (2, 3, false), (1, 1, true), (2, 2, false)] {
            assert_eq!(guardians.read_along(Id(a), Id(b)), expected, "{a} {b}");
            assert_eq!(guardians.read_along(Id(b), Id(a)), expected, "{b} {a}");
        }
    }
}
