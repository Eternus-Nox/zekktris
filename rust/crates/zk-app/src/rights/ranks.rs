//! Who stands above whom in a server: it goes by the highest role someone has,
//! and the owner stands above everyone.

use super::power::for_the_asking;
use super::{ADMINISTRATOR, ALL, MANAGE_ROLES, Rights};
use crate::refusal::{Refusal, forbidden, not_found};
use std::collections::HashMap;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;
use zk_core::row;

/// What someone may do in a server as a whole, and how high they stand in it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Rank {
    pub owner: bool,
    pub rights: Rights,
    /// Where their highest role is. The role that everyone has doesn't count,
    /// nor do those that anyone can have for the asking: taking one that stands
    /// high would put a member above the moderators.
    pub(super) top: i32,
    /// Where the role is that everyone has.
    everyone: Option<i32>,
}

row! {
    struct Member { guild_id: Id, owner: bool, permissions: i64, top: i32, everyone: Option<i32> }
}

macro_rules! ranks {
    ($guilds:literal) => {
        concat!(
            "
SELECT guild.id AS guild_id, guild.owner_id = member.user_id AS owner, held.permissions, held.top, held.everyone
FROM guild_members member JOIN guilds guild ON guild.id = member.guild_id
CROSS JOIN LATERAL (
  SELECT coalesce(bit_or(permissions), 0) AS permissions, greatest(max(position) FILTER (WHERE id <> guild.id AND NOT ",
            for_the_asking!(),
            "), 0) AS top,
    max(position) FILTER (WHERE id = guild.id) AS everyone
  FROM roles WHERE guild_id = guild.id
    AND (id = guild.id OR id IN (SELECT role_id FROM member_roles WHERE guild_id = guild.id AND user_id = member.user_id))
) held
WHERE member.guild_id ",
            $guilds,
            " AND member.user_id = $2"
        )
    };
}

const RANK: Query = Query { name: "rank in a server", sql: ranks!("= $1") };
const RANKS: Query = Query { name: "ranks in servers", sql: ranks!("= ANY($1)") };

fn rank_of(m: Member) -> Rank {
    let rights = Rights(if m.owner || m.permissions & ADMINISTRATOR.0 != 0 { ALL } else { m.permissions });
    Rank { owner: m.owner, rights, top: m.top, everyone: m.everyone }
}

/// `None`: they aren't in it.
pub async fn rank(db: &Connection, guild: Id, user: Id) -> Result<Option<Rank>, Failed> {
    Ok(db.one(&RANK, [(&guild, Type::INT8), (&user, Type::INT8)]).await?.map(rank_of))
}

/// In each of these servers, without those they aren't in.
pub(super) async fn ranks(db: &Connection, guilds: &[Id], user: Id) -> Result<HashMap<Id, Rank>, Failed> {
    let members: Vec<Member> = db.all(&RANKS, [(&guilds, Type::INT8_ARRAY), (&user, Type::INT8)]).await?;
    Ok(members.into_iter().map(|m| (m.guild_id, rank_of(m))).collect())
}

impl Rank {
    /// Before they change a role, delete it, move it or give it to someone:
    /// they need the right to, and a higher role. Not even an administrator
    /// touches the roles above them. `role`: where it is, if there is one.
    pub fn must_manage(&self, role: Option<i32>) -> Result<(), Refusal> {
        if self.owner {
            return Ok(());
        }
        self.rights.must(MANAGE_ROLES)?;
        if role.ok_or_else(|| not_found("Role"))? < self.top { Ok(()) } else { Err(forbidden("You cannot manage a role at or above your highest role")) }
    }

    /// The role that everyone has, and so what is set for everyone on a channel.
    pub fn manages_everyone(&self) -> bool {
        self.must_manage(self.everyone).is_ok()
    }

    /// Before a role is put somewhere: not even an administrator lifts one over
    /// another administrator, who couldn't do anything against them then.
    pub fn must_reach(&self, position: i32) -> Result<(), Refusal> {
        if self.owner || position < self.top { Ok(()) } else { Err(forbidden("You cannot move a role to a position at or above your highest role")) }
    }
}

row! {
    struct Role { id: Id, position: i32 }
}

const POSITIONS: Query = Query { name: "positions of roles", sql: "SELECT id, position FROM roles WHERE guild_id = $1 AND id = ANY($2)" };

/// Where those among these roles are that the server has.
pub async fn positions(db: &Connection, guild: Id, roles: &[Id]) -> Result<HashMap<Id, i32>, Failed> {
    let roles: Vec<Role> = db.all(&POSITIONS, [(&guild, Type::INT8), (&roles, Type::INT8_ARRAY)]).await?;
    Ok(roles.into_iter().map(|r| (r.id, r.position)).collect())
}

row! {
    /// `None` for who isn't a member.
    struct Two { owner: Id, mine: Option<i32>, theirs: Option<i32> }
}

macro_rules! top_of {
    ($user:literal) => {
        concat!(
            "(SELECT (
    SELECT greatest(max(position), 0) FROM roles WHERE guild_id = guild.id AND id <> guild.id
      AND id IN (SELECT role_id FROM member_roles WHERE guild_id = guild.id AND user_id = member.user_id) AND NOT ",
            for_the_asking!(),
            "
  ) FROM guild_members member WHERE member.guild_id = guild.id AND member.user_id = ",
            $user,
            ")"
        )
    };
}

const TWO: Query = Query {
    name: "two in a server",
    sql: concat!("SELECT guild.owner_id AS owner, ", top_of!("$2"), " AS mine, ", top_of!("$3"), " AS theirs FROM guilds guild WHERE guild.id = $1"),
};

/// Before someone does anything to somebody else in a server. To oneself one
/// may always do it.
pub async fn must_outrank(db: &Connection, guild: Id, me: Id, them: Id) -> Result<(), Refusal> {
    outranks(db, guild, me, them, None).await
}

/// Before a ban: whoever isn't in the server is kept out of it, too. They rank
/// as someone without roles.
pub async fn must_outrank_even_outside(db: &Connection, guild: Id, me: Id, them: Id) -> Result<(), Refusal> {
    outranks(db, guild, me, them, Some(0)).await
}

/// `outside`: where whoever isn't in it stands.
async fn outranks(db: &Connection, guild: Id, me: Id, them: Id, outside: Option<i32>) -> Result<(), Refusal> {
    if me == them {
        return Ok(());
    }
    let two: Option<Two> = db.one(&TWO, [(&guild, Type::INT8), (&me, Type::INT8), (&them, Type::INT8)]).await?;
    let two = two.ok_or_else(|| not_found("Guild"))?;
    if two.owner == them {
        return Err(forbidden("Cannot act on the guild owner"));
    }
    if two.owner == me {
        return Ok(());
    }
    let mine = two.mine.ok_or_else(|| not_found("Guild"))?;
    if two.theirs.or(outside).ok_or_else(|| not_found("Member"))? < mine { Ok(()) } else { Err(forbidden("Target has an equal or higher role than you")) }
}
