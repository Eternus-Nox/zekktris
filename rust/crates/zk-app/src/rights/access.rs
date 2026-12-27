//! What one person may do in all the channels of a server at once, what they
//! would gain if a channel were moved, and what they may hand on in it. As
//! computeMemberGuildChannelAccess in apps/api/src/services/permissions.ts and
//! computeOverrideGrantPermissions in services/channels.ts; the reasons are
//! there.

use super::ranks::Rank;
use super::{ADMINISTRATOR, ALL, LISTED, Listed, MANAGE_CHANNELS, PARTICIPATION, Rights, Set, listed, through};
use crate::refusal::{Refusal, not_found};
use std::collections::{HashMap, HashSet};
use tokio::try_join;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;
use zk_core::row;

/// What is set on a channel, by whom it is set for.
#[derive(Debug, Clone, Copy, Default)]
struct Tier {
    everyone: Set,
    /// Roles they have and can't manage, being as high as their highest.
    bound: Set,
    /// Lower ones that they have.
    held: Set,
    /// Lower ones that they don't have, but could take.
    lower: Set,
    them: Set,
}

row! {
    struct Part { channel_id: Id, whom: i32, denied: i64, allowed: i64 }
}

/// `$1` the server, `$2` who it is about, `$3` where their highest role is.
macro_rules! tiers {
    ($from:literal, $channel:literal) => {
        concat!(
            "SELECT ",
            $channel,
            " AS channel_id, CASE
    WHEN o.target_type = 'member' THEN CASE WHEN o.target_id = $2 THEN 1 ELSE 0 END
    WHEN o.target_id = $1 THEN 2
    WHEN role.position < $3 THEN CASE WHEN mine.role_id IS NULL THEN 3 ELSE 4 END
    WHEN mine.role_id IS NULL THEN 0 ELSE 5
  END AS whom, coalesce(bit_or(o.deny), 0) AS denied, coalesce(bit_or(o.allow), 0) AS allowed
FROM ",
            $from,
            "
LEFT JOIN roles role ON o.target_type = 'role' AND role.id = o.target_id AND role.guild_id = $1
LEFT JOIN member_roles mine ON mine.role_id = role.id AND mine.guild_id = $1 AND mine.user_id = $2
GROUP BY 1, 2"
        )
    };
}

/// Also what is set on deleted categories: what was left behind in one keeps
/// what it denies.
const IN_A_SERVER: Query = Query {
    name: "what is set in a server",
    sql: tiers!("permission_overrides o JOIN channels c ON c.id = o.channel_id AND c.guild_id = $1", "o.channel_id"),
};

fn tiers(parts: Vec<Part>) -> HashMap<Id, Tier> {
    let mut tiers: HashMap<Id, Tier> = HashMap::new();
    for part in parts {
        let tier = tiers.entry(part.channel_id).or_default();
        let set = Set { denied: part.denied, allowed: part.allowed };
        match part.whom {
            1 => tier.them = set,
            2 => tier.everyone = set,
            3 => tier.lower = set,
            4 => tier.held = set,
            5 => tier.bound = set,
            // For others. That there is something still counts.
            _ => {}
        }
    }
    tiers
}

impl Tier {
    fn steps(self) -> [Set; 3] {
        [self.everyone, self.bound.and(self.held), self.them]
    }

    /// The most that could come of it without anyone's help: they can lift what
    /// is denied to everyone, to themselves and to a role below them, and take
    /// such a role.
    fn at_best(self) -> [Set; 3] {
        let lower = Set { denied: 0, allowed: self.held.allowed | self.lower.allowed };
        [self.everyone.lifted(), self.bound.and(lower), self.them.lifted()]
    }

    fn denied_to_them(self) -> i64 {
        self.bound.denied | self.held.denied | self.them.denied
    }
}

/// The channels of a server, as someone in it finds them.
#[derive(Default)]
pub struct Access {
    /// Theirs with those of all the roles below them.
    at_best: i64,
    /// Nothing for who no exception holds back.
    tiers: HashMap<Id, Tier>,
    /// In each that isn't deleted.
    rights: HashMap<Id, Rights>,
    /// Those in their list: a category shows if something in it does.
    pub listed: HashSet<Id>,
}

const LOWER_ROLES: Query = Query {
    name: "rights of lower roles",
    sql: "SELECT coalesce(bit_or(permissions), 0) AS rights FROM roles WHERE guild_id = $1 AND id <> $1 AND position < $2",
};

row! {
    struct Lower { rights: i64 }
}

pub async fn access(db: &Connection, guild: Id, me: Id, rank: &Rank) -> Result<Access, Failed> {
    let channels = async { db.all(&LISTED, [(&[guild].as_slice(), Type::INT8_ARRAY)]).await };
    if rank.rights.may(ADMINISTRATOR) {
        let channels: Vec<Listed> = channels.await?;
        let rights = channels.iter().map(|c| (c.id, Rights(ALL))).collect();
        return Ok(Access { at_best: ALL, rights, listed: channels.iter().map(|c| c.id).collect(), ..Access::default() });
    }
    let (channels, parts, lower): (Vec<Listed>, _, Option<Lower>) = try_join!(
        channels,
        db.all(&IN_A_SERVER, [(&guild, Type::INT8), (&me, Type::INT8), (&rank.top, Type::INT4)]),
        db.one(&LOWER_ROLES, [(&guild, Type::INT8), (&rank.top, Type::INT4)]),
    )?;
    let base = rank.rights.0;
    let mut access = Access { at_best: base | lower.map_or(0, |l| l.rights), tiers: tiers(parts), ..Access::default() };
    let (threads, others): (Vec<&Listed>, Vec<&Listed>) = channels.iter().partition(|c| c.thread_of().is_some());
    for channel in others {
        let rights = through(base, access.tier(channel.parent_id).steps().into_iter().chain(access.tier(Some(channel.id)).steps()));
        access.rights.insert(channel.id, Rights(rights));
    }
    // From the channels alone, or it would depend on what comes first.
    let of_threads: Vec<(Id, Rights)> = threads.iter().filter_map(|t| Some((t.id, access.rights(t.thread_of()?)))).collect();
    access.rights.extend(of_threads);
    access.listed = listed(rank.rights, &channels, |c| access.rights(c.id), None).into_keys().collect();
    Ok(access)
}

impl Access {
    fn tier(&self, channel: Option<Id>) -> Tier {
        channel.and_then(|c| self.tiers.get(&c)).copied().unwrap_or_default()
    }

    pub fn is_live(&self, channel: Id) -> bool {
        self.rights.contains_key(&channel)
    }

    /// None in a channel that was deleted.
    pub fn rights(&self, channel: Id) -> Rights {
        self.rights.get(&channel).copied().unwrap_or_default()
    }

    /// To put a channel into this category, or to take one out.
    pub fn must_manage(&self, category: Id) -> Result<(), Refusal> {
        // One that isn't in their list answers like one that doesn't exist.
        if !self.listed.contains(&category) {
            return Err(not_found("Parent channel"));
        }
        self.rights(category).must(MANAGE_CHANNELS)
    }

    /// Whether something is set on it, for whomever. Not said of those whom it
    /// doesn't bind.
    pub fn has_exceptions(&self, channel: Id) -> bool {
        self.tiers.contains_key(&channel)
    }

    /// Whether moving a channel from one category to another would put
    /// something within their reach in it that is out of it now: what an
    /// exception denies them, or a power over others. Not what most people may
    /// do; that differs from one category to the next in many servers.
    pub fn would_gain(&self, channel: Id, from: Option<Id>, to: Option<Id>) -> bool {
        self.gains(channel, from, to) != 0
    }

    pub(super) fn gains(&self, channel: Id, from: Option<Id>, to: Option<Id>) -> i64 {
        let (own, from, to) = (self.tier(Some(channel)), self.tier(from), self.tier(to));
        let reach = |around: Tier| through(self.at_best, around.at_best().into_iter().chain(own.at_best()));
        reach(to) & !reach(from) & (own.denied_to_them() | from.denied_to_them() | !PARTICIPATION)
    }
}

/// A thread has what is set on the channel it is in. Without anything there is
/// one empty row, so that a channel with nothing set on it can be told from
/// one that isn't there.
const ON_A_CHANNEL: Query = Query {
    name: "what is set on a channel",
    sql: concat!(
        "
WITH RECURSIVE up AS (
  SELECT id, parent_id, type FROM channels WHERE id = $4
  UNION
  SELECT c.id, c.parent_id, c.type FROM up JOIN channels c ON c.id = up.parent_id WHERE up.type = 'public_thread'
), ruling AS (SELECT * FROM up WHERE type <> 'public_thread' OR parent_id IS NULL)
",
        tiers!(
            "ruling LEFT JOIN permission_overrides o ON o.channel_id IN (ruling.id, ruling.parent_id)",
            "CASE WHEN o.channel_id = ruling.parent_id THEN 0 ELSE 1 END::bigint"
        )
    ),
};

/// What someone may allow others in a channel. Not what they have there by
/// themselves: whoever gave it to them gave it to them alone.
pub async fn may_hand_on(db: &Connection, guild: Id, me: Id, rank: &Rank, channel: Id) -> Result<Rights, Failed> {
    let parts: Vec<Part> = db.all(&ON_A_CHANNEL, [(&guild, Type::INT8), (&me, Type::INT8), (&rank.top, Type::INT4), (&channel, Type::INT8)]).await?;
    if parts.is_empty() {
        return Ok(Rights::default());
    }
    let mut tiers = tiers(parts);
    // Who could lift it for everyone isn't held to it. So a channel where only
    // some may write can be made by whoever is denied it as well.
    let may_lift = rank.manages_everyone();
    let mut tier = |own: i64| {
        let tier = tiers.remove(&Id(own)).unwrap_or_default();
        if may_lift { Tier { everyone: tier.everyone.lifted(), held: tier.held.lifted(), ..tier } } else { tier }
    };
    let (around, own) = (tier(0), tier(1));
    let base = rank.rights.0;
    let held = through(base, around.steps().into_iter().chain(own.steps()));
    let everyone = own.everyone.allowed | around.everyone.allowed & !own.everyone.denied;
    Ok(Rights(held & (base | everyone & PARTICIPATION)))
}
