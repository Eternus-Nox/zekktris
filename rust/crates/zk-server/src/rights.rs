//! What someone may do in a server and its channels, by the rules of
//! packages/shared/src/permissions.ts and apps/api/src/services/permissions.ts.

use crate::family::limits;
use crate::lists::grouped;
use crate::refusal::{Refusal, bad_request, by_guardian, missing_permission, not_found, rules_first, timed_out};
use std::collections::{HashMap, HashSet};
use tokio::try_join;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::{js, row};

/// The bit, and what the apps call it.
#[derive(Clone, Copy)]
pub struct Permission(i64, &'static str);

pub const ADMINISTRATOR: Permission = Permission(1 << 0, "ADMINISTRATOR");
pub const VIEW_CHANNEL: Permission = Permission(1 << 1, "VIEW_CHANNEL");
pub const READ_MESSAGE_HISTORY: Permission = Permission(1 << 2, "READ_MESSAGE_HISTORY");
pub const SEND_MESSAGES: Permission = Permission(1 << 3, "SEND_MESSAGES");
pub const MANAGE_MESSAGES: Permission = Permission(1 << 4, "MANAGE_MESSAGES");
pub const MANAGE_CHANNELS: Permission = Permission(1 << 10, "MANAGE_CHANNELS");
pub const CREATE_INVITE: Permission = Permission(1 << 11, "CREATE_INVITE");
pub const MANAGE_ROLES: Permission = Permission(1 << 12, "MANAGE_ROLES");
pub const KICK_MEMBERS: Permission = Permission(1 << 13, "KICK_MEMBERS");
pub const BAN_MEMBERS: Permission = Permission(1 << 14, "BAN_MEMBERS");
pub const MODERATE_MEMBERS: Permission = Permission(1 << 17, "MODERATE_MEMBERS");
pub const MANAGE_GUILD: Permission = Permission(1 << 18, "MANAGE_GUILD");
pub const VIEW_AUDIT_LOG: Permission = Permission(1 << 19, "VIEW_AUDIT_LOG");
pub const MANAGE_WEBHOOKS: Permission = Permission(1 << 20, "MANAGE_WEBHOOKS");
pub const MANAGE_EMOJIS: Permission = Permission(1 << 21, "MANAGE_EMOJIS");
pub const MANAGE_INVITES: Permission = Permission(1 << 22, "MANAGE_INVITES");
pub const MANAGE_EVENTS: Permission = Permission(1 << 32, "MANAGE_EVENTS");

const ALL: i64 = (1 << 34) - 1;
/// View, read, send, attach, embed, react, use emojis from elsewhere, mention
/// everyone.
const IN_A_DM: i64 = 0b11_1110_1110;

/// What someone may do. By default nothing.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Rights(i64);

impl Rights {
    pub fn may(self, permission: Permission) -> bool {
        self.0 & (ADMINISTRATOR.0 | permission.0) != 0
    }

    pub fn must(self, permission: Permission) -> Result<(), Refusal> {
        self.must_any(&[permission])
    }

    /// One of them is enough.
    pub fn must_any(self, permissions: &[Permission]) -> Result<(), Refusal> {
        if permissions.iter().any(|p| self.may(*p)) { Ok(()) } else { Err(missing_permission(&permissions.iter().map(|p| p.1).collect::<Vec<_>>())) }
    }
}

row! {
    struct Member { guild_id: Id, owner: bool, permissions: i64 }
}

const IN_SERVERS: Query = Query {
    name: "rights in servers",
    sql: "
SELECT guild.id AS guild_id, guild.owner_id = member.user_id AS owner, (
  SELECT coalesce(bit_or(permissions), 0) FROM roles WHERE guild_id = guild.id
    AND (id = guild.id OR id IN (SELECT role_id FROM member_roles WHERE guild_id = guild.id AND user_id = member.user_id))
) AS permissions
FROM guild_members member JOIN guilds guild ON guild.id = member.guild_id
WHERE member.guild_id = ANY($1) AND member.user_id = $2",
};

/// What someone may do in each of these servers as a whole, without those they
/// aren't in.
async fn in_servers(db: &Connection, guilds: &[Id], user: Id) -> Result<HashMap<Id, Rights>, Failed> {
    let member = |m: Member| (m.guild_id, Rights(if m.owner || m.permissions & ADMINISTRATOR.0 != 0 { ALL } else { m.permissions }));
    Ok(db.all(&IN_SERVERS, [(&guilds, Type::INT8_ARRAY), (&user, Type::INT8)]).await?.into_iter().map(member).collect())
}

/// `None`: they aren't in it.
pub async fn in_server(db: &Connection, guild: Id, user: Id) -> Result<Option<Rights>, Failed> {
    Ok(in_servers(db, &[guild], user).await?.remove(&guild))
}

const MEMBER: Query = Query { name: "member", sql: "SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2" };

/// To anyone else a server doesn't exist.
pub async fn must_belong(db: &Connection, guild: Id, user: Id) -> Result<(), Refusal> {
    if db.any(&MEMBER, [(&guild, Type::INT8), (&user, Type::INT8)]).await? { Ok(()) } else { Err(not_found("Guild")) }
}

row! {
    struct Standing { pending: bool, rules: Option<String>, silent_until: Option<Millis> }
}

/// `rules`: those they haven't agreed to, as they read now.
const STANDING: Query = Query {
    name: "how a member stands",
    sql: "
SELECT m.membership_state = 'pending' AS pending, CASE WHEN g.rules_updated_at IS NOT NULL AND (
    m.rules_acknowledged_at IS NULL
    OR date_trunc('milliseconds', m.rules_acknowledged_at) < date_trunc('milliseconds', g.rules_updated_at)
  ) THEN g.rules_content END AS rules,
  CASE WHEN m.communication_disabled_until > now() THEN m.communication_disabled_until END AS silent_until
FROM guild_members m JOIN guilds g ON g.id = m.guild_id WHERE m.guild_id = $1 AND m.user_id = $2",
};

impl Standing {
    async fn of(db: &Connection, guild: Id, user: Id) -> Result<Option<Standing>, Failed> {
        db.one(&STANDING, [(&guild, Type::INT8), (&user, Type::INT8)]).await
    }

    fn must_have_agreed(&self) -> Result<(), Refusal> {
        let rules = self.rules.as_deref().unwrap_or_default();
        if self.pending || !js::trim(rules).is_empty() { Err(rules_first()) } else { Ok(()) }
    }
}

/// Whoever hasn't agreed to the rules of a server can only look around in it.
pub async fn must_have_agreed(db: &Connection, guild: Id, user: Id) -> Result<(), Refusal> {
    Standing::of(db, guild, user).await?.map_or(Ok(()), |member| member.must_have_agreed())
}

/// Before everything someone says in a server, reacts to or votes for: a
/// moderator may have silenced them for a while, or a guardian keeps them out.
pub async fn must_be_free_to_talk(db: &Connection, guild: Id, user: Id) -> Result<(), Refusal> {
    let them = [user];
    let (member, limits) = try_join!(Standing::of(db, guild, user), limits(db, &them))?;
    if let Some(member) = member {
        member.must_have_agreed()?;
        member.silent_until.map_or(Ok(()), |until| Err(timed_out(until)))?;
    }
    if limits.get(&user).is_some_and(|l| !l.allow_messaging) {
        return Err(by_guardian("Messaging is restricted — connect a guardian to continue", "messaging"));
    }
    Ok(())
}

row! {
    struct Listed { guild_id: Id, id: Id, parent_id: Option<Id>, kind: String }
}

const LISTED: Query = Query {
    name: "channels of servers",
    sql: "SELECT guild_id, id, parent_id, type::text AS kind FROM channels WHERE guild_id = ANY($1) AND deleted_at IS NULL",
};

row! {
    struct Step { channel_id: Id, whom: i32, denied: i64, allowed: i64 }
}

/// What is set for someone on the channels of servers, in the order in which it
/// counts. Deleted categories too: what was left behind in one keeps what it
/// denies. Not what is set on a thread, which has the rights of its channel:
/// there are many. Server by server, or Postgres reads the overrides of everybody.
const STEPS: Query = Query {
    name: "overrides in servers",
    sql: "
SELECT step.* FROM unnest($1) guild CROSS JOIN LATERAL (
  SELECT channel_id, CASE WHEN target_type = 'member' THEN 3 WHEN target_id = guild THEN 1 ELSE 2 END AS whom,
    bit_or(deny) AS denied, bit_or(allow) AS allowed
  FROM permission_overrides
  WHERE channel_id IN (SELECT id FROM channels WHERE guild_id = guild AND (type <> 'public_thread' OR parent_id IS NULL))
    AND CASE WHEN target_type = 'member' THEN target_id = $2
      ELSE target_id = guild OR target_id IN (SELECT role_id FROM member_roles WHERE guild_id = guild AND user_id = $2) END
  GROUP BY 1, 2
) step ORDER BY whom",
};

/// A server, as one person finds it.
pub struct View {
    pub rights: Rights,
    pub channels: HashSet<Id>,
}

/// Servers with the channels someone sees in them; if `also` is given, those
/// where they may do that too. Without those they aren't in.
pub async fn views(db: &Connection, guilds: &[Id], user: Id, also: Option<Permission>) -> Result<HashMap<Id, View>, Failed> {
    if guilds.is_empty() {
        return Ok(HashMap::new());
    }
    let (rights, channels, steps) = try_join!(
        in_servers(db, guilds, user),
        db.all(&LISTED, [(&guilds, Type::INT8_ARRAY)]),
        db.all(&STEPS, [(&guilds, Type::INT8_ARRAY), (&user, Type::INT8)]),
    )?;
    let mut channels = grouped(channels, |c: &Listed| c.guild_id);
    let steps = grouped(steps, |s: &Step| s.channel_id);
    let view = |(guild, rights)| (guild, View { rights, channels: seen_by(rights, &channels.remove(&guild).unwrap_or_default(), &steps, also) });
    Ok(rights.into_iter().map(view).collect())
}

/// `None`: they aren't in it.
pub async fn view(db: &Connection, guild: Id, user: Id, also: Option<Permission>) -> Result<Option<View>, Failed> {
    Ok(views(db, &[guild], user, also).await?.remove(&guild))
}

/// Which channels of a server those with these rights in it see. The gateway
/// counts in the same way.
fn seen_by(rights: Rights, channels: &[Listed], steps: &HashMap<Id, Vec<Step>>, also: Option<Permission>) -> HashSet<Id> {
    if rights.may(ADMINISTRATOR) {
        return channels.iter().map(|c| c.id).collect();
    }
    let after = |rights: i64, channel: Id| steps.get(&channel).into_iter().flatten().fold(rights, |r, s| r & !s.denied | s.allowed);
    // Whoever sees a channel sees the threads in it.
    let thread_of = |c: &Listed| c.parent_id.filter(|_| c.kind == "public_thread");
    let shown = |c: &&Listed| {
        let rights = Rights(after(c.parent_id.map_or(rights.0, |category| after(rights.0, category)), c.id));
        rights.may(VIEW_CHANNEL) && also.is_none_or(|p| rights.may(p))
    };
    let mut seen: HashSet<Id> = channels.iter().filter(|c| thread_of(c).is_none()).filter(shown).map(|c| c.id).collect();
    let threads: Vec<Id> = channels.iter().filter(|c| thread_of(c).is_some_and(|of| seen.contains(&of))).map(|c| c.id).collect();
    seen.extend(threads);
    // A category shows if something in it does, and an empty one only to
    // whoever manages channels.
    let is_category = |c: &Listed| c.kind == "guild_category";
    let filled: HashSet<Id> = channels.iter().filter(|c| !is_category(c) && seen.contains(&c.id)).filter_map(|c| c.parent_id).collect();
    if !rights.may(MANAGE_CHANNELS) {
        for empty in channels.iter().filter(|c| is_category(c) && !filled.contains(&c.id)) {
            seen.remove(&empty.id);
        }
    }
    seen.extend(filled);
    seen
}

/// A channel, as one person finds it.
pub struct Place {
    pub id: Id,
    pub kind: String,
    pub name: Option<String>,
    /// `None` for a DM.
    pub guild_id: Option<Id>,
    /// Not deleted.
    pub live: bool,
    /// They are one of the server's people, or of the DM's.
    pub belongs: bool,
    pub rights: Rights,
}

impl Place {
    pub fn is_dm(&self) -> bool {
        self.guild_id.is_none() && ["dm", "group_dm"].contains(&self.kind.as_str())
    }

    /// Everyone who sees it.
    pub fn audience(&self) -> Audience {
        Audience::Channel { channel_id: self.id, guild_id: self.guild_id, but_not: None }
    }
}

row! {
    struct Found {
        id: Id,
        kind: String,
        name: Option<String>,
        guild_id: Option<Id>,
        live: bool,
        in_guild: bool,
        belongs: bool,
        owner: bool,
        permissions: i64,
        denied: Vec<i64>,
        allowed: Vec<i64>,
    }
}

/// `ruling`: a thread has the rights of the channel it is in, whatever is set
/// on the thread. `steps`: what is allowed and denied, first on the category,
/// then on the channel; there for everyone, for the roles they have, for them.
macro_rules! rights {
    ($one_of:literal) => {
        concat!(
            "
WITH RECURSIVE up AS (
  SELECT id AS asked, id, guild_id, parent_id, type FROM channels WHERE id ",
            $one_of,
            "
  UNION
  SELECT up.asked, c.id, c.guild_id, c.parent_id, c.type
  FROM up JOIN channels c ON c.id = up.parent_id WHERE up.type = 'public_thread'
)
SELECT asked.id, asked.type::text AS kind, asked.name, asked.guild_id, asked.deleted_at IS NULL AS live,
  ruling.guild_id IS NOT NULL AS in_guild,
  member.user_id IS NOT NULL
    OR ruling.guild_id IS NULL AND EXISTS (SELECT 1 FROM dm_recipients WHERE channel_id = ruling.id AND user_id = $2) AS belongs,
  coalesce(guild.owner_id = $2, false) AS owner,
  held.permissions, steps.denied, steps.allowed
FROM channels asked
LEFT JOIN up ruling ON ruling.asked = asked.id AND (ruling.type <> 'public_thread' OR ruling.parent_id IS NULL)
LEFT JOIN guilds guild ON guild.id = ruling.guild_id
LEFT JOIN guild_members member ON member.guild_id = guild.id AND member.user_id = $2
CROSS JOIN LATERAL (
  SELECT coalesce(bit_or(permissions), 0) AS permissions, coalesce(array_agg(id), '{}') AS roles
  FROM roles WHERE guild_id = guild.id
    AND (id = guild.id OR id IN (SELECT role_id FROM member_roles WHERE guild_id = guild.id AND user_id = $2))
) held
CROSS JOIN LATERAL (
  SELECT coalesce(array_agg(deny ORDER BY own, whom), '{}') AS denied, coalesce(array_agg(allow ORDER BY own, whom), '{}') AS allowed
  FROM (
    SELECT channel_id = ruling.id AS own,
      CASE WHEN target_type = 'member' THEN 3 WHEN target_id = guild.id THEN 1 ELSE 2 END AS whom,
      bit_or(deny) AS deny, bit_or(allow) AS allow
    FROM permission_overrides
    WHERE channel_id IN (ruling.id, ruling.parent_id)
      AND CASE WHEN target_type = 'member' THEN target_id = $2 ELSE target_id = guild.id OR target_id = ANY(held.roles) END
    GROUP BY own, whom
  ) step
) steps
WHERE asked.id ",
            $one_of
        )
    };
}

/// Nearly every request asks this about one channel. For `=` Postgres keeps a
/// plan ready; for `ANY` it makes one each time, which takes longer than all else.
const PLACE: Query = Query { name: "rights", sql: rights!("= $1") };
const PLACES: Query = Query { name: "rights in channels", sql: rights!("= ANY($1)") };

/// The channels among these that there are.
pub async fn places(db: &Connection, channels: &[Id], user: Id) -> Result<Vec<Place>, Failed> {
    Ok(db.all(&PLACES, [(&channels, Type::INT8_ARRAY), (&user, Type::INT8)]).await?.into_iter().map(place_of).collect())
}

/// To whoever doesn't see a channel it doesn't exist.
pub async fn seen(db: &Connection, channel: Id, user: Id) -> Result<Place, Refusal> {
    place(db, channel, user).await?.filter(|p| p.rights.may(VIEW_CHANNEL)).ok_or_else(|| not_found("Channel"))
}

/// One where they may also read what was written before they came.
pub async fn readable(db: &Connection, channel: Id, user: Id) -> Result<Place, Refusal> {
    let place = seen(db, channel, user).await?;
    place.rights.must(READ_MESSAGE_HISTORY)?;
    Ok(place)
}

/// The channel, unless it was deleted.
pub async fn place(db: &Connection, channel: Id, user: Id) -> Result<Option<Place>, Failed> {
    Ok(any_place(db, channel, user).await?.filter(|p| p.live))
}

/// The channel, also if it was deleted.
pub async fn any_place(db: &Connection, channel: Id, user: Id) -> Result<Option<Place>, Failed> {
    Ok(db.one(&PLACE, [(&channel, Type::INT8), (&user, Type::INT8)]).await?.map(place_of))
}

fn place_of(f: Found) -> Place {
    Place { rights: Rights(rights(&f)), id: f.id, kind: f.kind, name: f.name, guild_id: f.guild_id, live: f.live, belongs: f.belongs }
}

/// A message in a forum or in a link nobody would ever see, and still the
/// channel would count as unread.
pub fn must_hold_messages(place: &Place) -> Result<(), Refusal> {
    match place.kind.as_str() {
        "guild_forum" => Err(bad_request("Forum channels only accept posts — use POST /channels/:forumId/posts")),
        "guild_link" => Err(bad_request("Link channels are bookmarks — they don't carry messages")),
        _ => Ok(()),
    }
}

fn rights(f: &Found) -> i64 {
    if !f.belongs {
        return 0;
    }
    if !f.in_guild {
        return IN_A_DM;
    }
    if f.owner || f.permissions & ADMINISTRATOR.0 != 0 {
        return ALL;
    }
    let rights = f.denied.iter().zip(&f.allowed).fold(f.permissions, |rights, (deny, allow)| rights & !deny | allow);
    // Whoever can't see a channel can do nothing in it.
    if rights & (ADMINISTRATOR.0 | VIEW_CHANNEL.0) == 0 { 0 } else { rights }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use zk_core::db::{Db, for_tests};

    /// The made-up servers of rust/tools/rights-vectors.mjs, in tables that
    /// only this connection has.
    async fn worlds(rows: &Value) -> Option<Db> {
        let db = Db::start(&for_tests()?, 1);
        for (table, rows) in rows.as_object().unwrap() {
            // As they are in the real one, but nothing has to be right.
            let sql = format!("CREATE TEMP TABLE {table} (LIKE public.{table} INCLUDING DEFAULTS INCLUDING INDEXES)");
            run(&db, sql).await;
            for row in rows.as_array().unwrap() {
                let row = row.as_object().unwrap();
                let (columns, values): (Vec<_>, Vec<_>) = row.iter().map(|(c, v)| (c.as_str(), format!("'{}'", v.as_str().unwrap()))).unzip();
                run(&db, format!("INSERT INTO pg_temp.{table} ({}) VALUES ({})", columns.join(","), values.join(","))).await;
            }
        }
        Some(db)
    }

    async fn run(db: &Db, sql: String) {
        db.rows(&Query { name: "test", sql: sql.leak() }, &[]).await.unwrap();
    }

    #[tokio::test]
    async fn lets_people_do_what_node_lets_them_do() {
        let vectors: Value = serde_json::from_str(include_str!("../tests/vectors/rights.json")).unwrap();
        let Some(db) = worlds(&vectors["rows"]).await else { return };
        let db = db.connection().await.unwrap();
        let mut compared = 0;
        for (user, answers) in vectors["answers"].as_object().unwrap() {
            let user = Id::parse(user).unwrap();
            let rights = answers["rights"].as_object().unwrap();
            let channels: Vec<Id> = rights.keys().map(|c| Id::parse(c).unwrap()).collect();
            // All at once, and each by itself.
            let all = places(&db, &channels, user).await.unwrap();
            for channel in channels {
                let expected = &rights[&channel.to_string()];
                let place = all.iter().find(|p| p.id == channel);
                assert_eq!(place.map_or(0, |p| p.rights.0).to_string(), *expected, "{user} in {channel}");
                let alone = any_place(&db, channel, user).await.unwrap();
                assert_eq!(alone.map_or(0, |p| p.rights.0).to_string(), *expected, "{user} in {channel} alone");
                compared += 1;
            }
            let servers = answers["servers"].as_object().unwrap();
            let guilds: Vec<Id> = servers.keys().map(|g| Id::parse(g).unwrap()).collect();
            let everywhere = [views(&db, &guilds, user, None).await.unwrap(), views(&db, &guilds, user, Some(READ_MESSAGE_HISTORY)).await.unwrap()];
            for (guild, answers) in servers {
                let (guild, expected) = (Id::parse(guild).unwrap(), answers.as_array().unwrap());
                let rights = in_server(&db, guild, user).await.unwrap();
                assert_eq!(rights.map(|r| r.0.to_string()).as_deref(), expected[0].as_str(), "{user} in the server {guild}");
                for (also, expected, everywhere) in [(None, &expected[1], &everywhere[0]), (Some(READ_MESSAGE_HISTORY), &expected[2], &everywhere[1])] {
                    let view = view(&db, guild, user, also).await.unwrap();
                    assert_eq!(view.as_ref().map(|v| (v.rights, &v.channels)), everywhere.get(&guild).map(|v| (v.rights, &v.channels)), "{user} in {guild} and elsewhere");
                    let mut seen: Vec<Id> = view.into_iter().flat_map(|v| v.channels).collect();
                    seen.sort_unstable();
                    assert_eq!(serde_json::to_value(&seen).unwrap(), *expected, "what {user} sees of {guild}");
                    // Channel by channel it comes to the same. Not so for
                    // categories, which show with what is in them, and for
                    // threads left behind in a deleted channel.
                    let alone = |p: &&Place| p.guild_id == Some(guild) && p.live && !["guild_category", "public_thread"].contains(&p.kind.as_str());
                    for place in all.iter().filter(alone) {
                        let may = place.rights.may(VIEW_CHANNEL) && also.is_none_or(|p| place.rights.may(p));
                        assert_eq!(seen.contains(&place.id), may, "{user} sees {}", place.id);
                    }
                    compared += 1;
                }
            }
        }
        assert!(compared > 1800, "{compared}");
    }
}
