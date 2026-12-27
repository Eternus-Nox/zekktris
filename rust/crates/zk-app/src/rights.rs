//! What someone may do in a server and its channels, by the rules of
//! packages/shared/src/permissions.ts and apps/api/src/services/permissions.ts.

mod access;
mod power;
mod ranks;
mod viewers;

pub use access::{Access, access, may_hand_on};
pub use power::{gives_power, hold_role, role_for_a_reaction, used};
pub use ranks::{Rank, must_outrank, must_outrank_even_outside, positions, rank};
pub use viewers::who_sees;

use crate::app::App;
use crate::family::{Limits, limits};
use crate::lists::grouped;
use crate::refusal::{Refusal, bad_request, missing_permission, not_found, rules_first, timed_out};
use serde::{Serialize, Serializer};
use std::collections::{HashMap, HashSet};
use std::time::Duration;
use tokio::try_join;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::{js, row};

/// The bit, and what the apps call it.
#[derive(Clone, Copy)]
pub struct Permission(i64, &'static str);

pub const ADMINISTRATOR: Permission = Permission(1 << 0, "ADMINISTRATOR");
pub const VIEW_CHANNEL: Permission = Permission(1 << 1, "VIEW_CHANNEL");
pub const READ_MESSAGE_HISTORY: Permission = Permission(1 << 2, "READ_MESSAGE_HISTORY");
pub const SEND_MESSAGES: Permission = Permission(1 << 3, "SEND_MESSAGES");
pub const MANAGE_MESSAGES: Permission = Permission(1 << 4, "MANAGE_MESSAGES");
pub const ATTACH_FILES: Permission = Permission(1 << 5, "ATTACH_FILES");
pub const EMBED_LINKS: Permission = Permission(1 << 6, "EMBED_LINKS");
pub const ADD_REACTIONS: Permission = Permission(1 << 7, "ADD_REACTIONS");
pub const MENTION_EVERYONE: Permission = Permission(1 << 9, "MENTION_EVERYONE");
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
pub const CONNECT: Permission = Permission(1 << 23, "CONNECT");
pub const SPEAK: Permission = Permission(1 << 24, "SPEAK");
pub const MOVE_MEMBERS: Permission = Permission(1 << 27, "MOVE_MEMBERS");
/// The camera as well as the screen.
pub const STREAM: Permission = Permission(1 << 30, "STREAM");
pub const MANAGE_EVENTS: Permission = Permission(1 << 32, "MANAGE_EVENTS");
pub const MANAGE_THREADS: Permission = Permission(1 << 33, "MANAGE_THREADS");

/// Before someone changes what a role or a member may do: each time the
/// gateways work out again what everyone in the server sees.
pub const RIGHT_CHANGES: Limit = Limit { name: "permission-change", most: 60, within: Duration::from_secs(10) };

const ALL: i64 = (1 << 34) - 1;
/// What everyone may do in a new server: see and read, write, send files, embed
/// links, react, use emojis from elsewhere, invite, change their name, and in
/// voice channels join, speak, without a key, and share their screen.
pub const AT_FIRST: i64 = bits(&[1, 2, 3, 5, 6, 7, 8, 11, 15, 23, 24, 28, 30]);
/// The same and activities in voice channels. There is no power over others
/// among it.
pub const PARTICIPATION: i64 = AT_FIRST | 1 << 31;
/// View, read, send, attach, embed, react, use emojis from elsewhere, mention
/// everyone.
const IN_A_DM: i64 = 0b11_1110_1110;

const fn bits(numbers: &[u32]) -> i64 {
    let (mut all, mut i) = (0, 0);
    while i < numbers.len() {
        all |= 1 << numbers[i];
        i += 1;
    }
    all
}

/// What someone may do. By default nothing.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Rights(i64);

/// As text, like an id: more bits than a number in JavaScript holds.
impl Serialize for Rights {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_str(&self.0)
    }
}

impl Rights {
    pub fn may(self, permission: Permission) -> bool {
        self.0 & (ADMINISTRATOR.0 | permission.0) != 0
    }

    /// Every right by name, also for an administrator of one channel alone: for
    /// an app that looks at them one by one.
    pub fn spelled_out(self) -> Rights {
        if self.may(ADMINISTRATOR) { Rights(ALL) } else { self }
    }

    pub fn must(self, permission: Permission) -> Result<(), Refusal> {
        self.must_any(&[permission])
    }

    /// One of them is enough.
    pub fn must_any(self, permissions: &[Permission]) -> Result<(), Refusal> {
        if permissions.iter().any(|p| self.may(*p)) { Ok(()) } else { Err(missing_permission(&permissions.iter().map(|p| p.1).collect::<Vec<_>>())) }
    }

    pub fn must_all(self, permissions: &[Permission]) -> Result<(), Refusal> {
        if permissions.iter().all(|p| self.may(*p)) { Ok(()) } else { Err(missing_permission(&permissions.iter().map(|p| p.1).collect::<Vec<_>>())) }
    }

    /// Whether they may do all of this themselves.
    pub fn include(self, bits: i64) -> bool {
        self.0 & ADMINISTRATOR.0 != 0 || bits & !self.0 == 0
    }
}

/// What an exception from the rights of a role changes.
#[derive(Debug, Clone, Copy, Default)]
struct Set {
    denied: i64,
    allowed: i64,
}

impl Set {
    /// Both at once: what one of them allows isn't denied by the other.
    fn and(self, other: Set) -> Set {
        Set { denied: self.denied | other.denied, allowed: self.allowed | other.allowed }
    }

    fn lifted(self) -> Set {
        Set { denied: 0, ..self }
    }
}

/// What remains of the rights in a server where these are set, one after the
/// other: first on the category, then on the channel; there for everyone, for
/// the roles they have, for them.
fn through(rights: i64, sets: impl IntoIterator<Item = Set>) -> i64 {
    if rights & ADMINISTRATOR.0 != 0 {
        return ALL;
    }
    let rights = sets.into_iter().fold(rights, |rights, set| rights & !set.denied | set.allowed);
    // Whoever can't see a channel can do nothing in it.
    if rights & (ADMINISTRATOR.0 | VIEW_CHANNEL.0) == 0 { 0 } else { rights }
}

/// What someone may do in a server as a whole. `None`: they aren't in it.
pub async fn in_server(db: &Connection, guild: Id, user: Id) -> Result<Option<Rights>, Failed> {
    Ok(rank(db, guild, user).await?.map(|r| r.rights))
}

/// Refuses whoever may not do that in a server. For before and after something
/// that takes its time: no connection is held meanwhile.
pub async fn must(app: &App, guild: Id, user: Id, permission: Permission) -> Result<(), Refusal> {
    let db = app.db.connection().await?;
    in_server(&db, guild, user).await?.unwrap_or_default().must(permission)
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

    fn must_be_free(&self) -> Result<(), Refusal> {
        self.must_have_agreed()?;
        self.silent_until.map_or(Ok(()), |until| Err(timed_out(until)))
    }
}

/// Whoever hasn't agreed to the rules of a server can only look around in it.
pub async fn must_have_agreed(db: &Connection, guild: Id, user: Id) -> Result<(), Refusal> {
    Standing::of(db, guild, user).await?.map_or(Ok(()), |member| member.must_have_agreed())
}

/// Before someone comes into a call or to a stage: whoever a moderator has
/// silenced for a while isn't in those either.
pub async fn must_be_free_to_join(db: &Connection, guild: Id, user: Id) -> Result<(), Refusal> {
    Standing::of(db, guild, user).await?.map_or(Ok(()), |member| member.must_be_free())
}

/// Before everything someone says in a server, reacts to or votes for: a
/// moderator may have silenced them for a while, or a guardian keeps them out.
pub async fn must_be_free_to_talk(db: &Connection, guild: Id, user: Id) -> Result<(), Refusal> {
    let them = [user];
    let (member, limits) = try_join!(Standing::of(db, guild, user), limits(db, &them))?;
    member.map_or(Ok(()), |member| member.must_be_free())?;
    limits.get(&user).map_or(Ok(()), Limits::must_let_write)
}

row! {
    struct Listed { guild_id: Id, id: Id, parent_id: Option<Id>, kind: String }
}

const LISTED: Query = Query {
    name: "channels of servers",
    sql: "SELECT guild_id, id, parent_id, type::text AS kind FROM channels WHERE guild_id = ANY($1) AND deleted_at IS NULL",
};

impl Listed {
    /// Whoever sees a channel sees the threads in it.
    fn thread_of(&self) -> Option<Id> {
        self.parent_id.filter(|_| self.kind == "public_thread")
    }
}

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
    /// Those they see, and what they may do in each.
    pub channels: HashMap<Id, Rights>,
}

/// Servers with the channels someone sees in them; if `also` is given, those
/// where they may do that too. Without those they aren't in.
pub async fn views(db: &Connection, guilds: &[Id], user: Id, also: Option<Permission>) -> Result<HashMap<Id, View>, Failed> {
    if guilds.is_empty() {
        return Ok(HashMap::new());
    }
    let (ranks, channels, steps) = try_join!(
        ranks::ranks(db, guilds, user),
        db.all(&LISTED, [(&guilds, Type::INT8_ARRAY)]),
        db.all(&STEPS, [(&guilds, Type::INT8_ARRAY), (&user, Type::INT8)]),
    )?;
    let mut channels = grouped(channels, |c: &Listed| c.guild_id);
    let steps = grouped(steps, |s: &Step| s.channel_id);
    let on = |channel: Id| steps.get(&channel).into_iter().flatten().map(|s| Set { denied: s.denied, allowed: s.allowed });
    let view = |(guild, Rank { rights, .. })| {
        let within = |c: &Listed| Rights(through(rights.0, c.parent_id.into_iter().flat_map(on).chain(on(c.id))));
        (guild, View { rights, channels: listed(rights, &channels.remove(&guild).unwrap_or_default(), within, also) })
    };
    Ok(ranks.into_iter().map(view).collect())
}

/// `None`: they aren't in it.
pub async fn view(db: &Connection, guild: Id, user: Id, also: Option<Permission>) -> Result<Option<View>, Failed> {
    Ok(views(db, &[guild], user, also).await?.remove(&guild))
}

/// Which channels of a server are in the list of someone with these rights in
/// it, and what they may do `within` them. The gateway counts in the same way.
fn listed(rights: Rights, channels: &[Listed], within: impl Fn(&Listed) -> Rights, also: Option<Permission>) -> HashMap<Id, Rights> {
    if rights.may(ADMINISTRATOR) {
        return channels.iter().map(|c| (c.id, rights)).collect();
    }
    let shown = |(_, rights): &(Id, Rights)| rights.may(VIEW_CHANNEL) && also.is_none_or(|p| rights.may(p));
    let own = channels.iter().filter(|c| c.thread_of().is_none());
    let mut seen: HashMap<Id, Rights> = own.map(|c| (c.id, within(c))).filter(shown).collect();
    let threads: Vec<(Id, Rights)> = channels.iter().filter_map(|c| Some((c.id, *seen.get(&c.thread_of()?)?))).collect();
    seen.extend(threads);
    // A category shows if something in it does, and an empty one only to
    // whoever manages channels.
    let is_category = |c: &Listed| c.kind == "guild_category";
    let filled: HashSet<Id> = channels.iter().filter(|c| !is_category(c) && seen.contains_key(&c.id)).filter_map(|c| c.parent_id).collect();
    if !rights.may(MANAGE_CHANNELS) {
        for empty in channels.iter().filter(|c| is_category(c) && !filled.contains(&c.id)) {
            seen.remove(&empty.id);
        }
    }
    for id in filled {
        seen.entry(id).or_insert_with(|| channels.iter().find(|c| c.id == id).map(&within).unwrap_or_default());
    }
    seen
}

/// A channel, as one person finds it.
#[derive(Clone)]
pub struct Place {
    pub id: Id,
    pub kind: String,
    pub name: Option<String>,
    /// `None` for a DM.
    pub guild_id: Option<Id>,
    /// Not deleted.
    pub live: bool,
    /// A thread that was put away: nobody writes in it.
    pub is_archived: bool,
    /// In seconds. 0 is none.
    pub slow_mode: i32,
    /// Its pictures are for grown-ups.
    pub nsfw: bool,
    /// They are one of the server's people, or of the DM's.
    pub belongs: bool,
    pub rights: Rights,
}

impl Place {
    /// Whether they have to wait a while between two messages.
    pub fn is_slow(&self) -> bool {
        self.slow_mode > 0 && !self.rights.may(MANAGE_MESSAGES)
    }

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
        is_archived: bool,
        slow_mode: i32,
        nsfw: bool,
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
  asked.thread_archived_at IS NOT NULL AS is_archived, asked.rate_limit_per_user AS slow_mode, asked.nsfw,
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
    let rights = Rights(rights(&f));
    let Found { id, kind, name, guild_id, live, is_archived, slow_mode, nsfw, belongs, .. } = f;
    Place { id, kind, name, guild_id, live, is_archived, slow_mode, nsfw, belongs, rights }
}

/// A message in one of these nobody would ever see, and still the channel would
/// count as unread.
pub fn must_hold_messages(place: &Place) -> Result<(), Refusal> {
    match place.kind.as_str() {
        "guild_forum" => Err(bad_request("Forum channels only accept posts — use POST /channels/:forumId/posts")),
        "guild_link" => Err(bad_request("Link channels are bookmarks — they don't carry messages")),
        "guild_category" => Err(bad_request("Categories hold channels, not messages")),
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
    if f.owner {
        return ALL;
    }
    through(f.permissions, f.denied.iter().zip(&f.allowed).map(|(&denied, &allowed)| Set { denied, allowed }))
}

#[cfg(test)]
mod tests {
    use super::ranks::ranks;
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
                let (columns, values): (Vec<_>, Vec<_>) = row.iter().map(|(c, v)| (c.as_str(), format!("'{}'", v.as_str().map_or_else(|| v.to_string(), str::to_owned)))).unzip();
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
                    for (id, rights) in view.iter().flat_map(|v| &v.channels) {
                        // The heading over a channel may be one that was deleted.
                        let alone = all.iter().find(|p| p.id == *id && p.live).map(|p| p.rights);
                        assert_eq!(*rights, alone.unwrap_or_default(), "{user} in {id}, of all in {guild}");
                    }
                    let mut seen: Vec<Id> = view.into_iter().flat_map(|v| v.channels.into_keys()).collect();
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

        // The other way round: who sees one channel.
        let answers = vectors["answers"].as_object().unwrap();
        let people: Vec<Id> = answers.keys().map(|who| Id::parse(who).unwrap()).collect();
        let (mut asked, mut seeing) = (0, 0);
        for channel in vectors["rows"]["channels"].as_array().unwrap().iter().filter(|c| c["type"] != "guild_category") {
            let guild = channel["guild_id"].as_str().unwrap_or_default();
            if answers[&people[0].to_string()]["servers"].get(guild).is_some() {
                let sees = |who: &Id| answers[&who.to_string()]["servers"][guild][1].as_array().is_some_and(|seen| seen.contains(&channel["id"]));
                let expected: Vec<Id> = people.iter().copied().filter(sees).collect();
                assert_eq!(who_sees(&db, id(&channel["id"]), &people).await.unwrap(), expected, "who sees {channel}");
                (asked, seeing) = (asked + 1, seeing + expected.len());
            }
        }
        assert!(asked > 150 && seeing > 300, "{asked} {seeing}");
    }

    fn id(v: &Value) -> Id {
        Id::parse(v.as_str().unwrap()).unwrap()
    }

    /// As the recorder writes it down.
    fn said(check: Result<(), Refusal>) -> String {
        let Err(refusal) = check else { return "yes".to_owned() };
        let body: Value = serde_json::from_str(&refusal.body()).unwrap();
        format!("{} {}", refusal.status.as_u16(), body["error"]["message"].as_str().unwrap())
    }

    #[tokio::test]
    async fn knows_who_runs_a_server_like_node() {
        let vectors: Value = serde_json::from_str(include_str!("../tests/vectors/rights.json")).unwrap();
        let Some(db) = worlds(&vectors["rows"]).await else { return };
        let db = db.connection().await.unwrap();
        let (mut moves, mut gained) = (0, 0);
        for (user, answers) in vectors["answers"].as_object().unwrap() {
            let me = Id::parse(user).unwrap();
            let servers = answers["running"].as_object().unwrap();
            let all = ranks(&db, &servers.keys().map(|g| Id::parse(g).unwrap()).collect::<Vec<_>>(), me).await.unwrap();
            for (guild, expected) in servers {
                let at = format!("{user} in {guild}");
                let guild = Id::parse(guild).unwrap();
                for (them, says) in expected["people"].as_object().unwrap() {
                    assert_eq!(said(must_outrank(&db, guild, me, Id::parse(them).unwrap()).await), *says, "{at} and {them}");
                }
                for (them, says) in expected["banned"].as_object().unwrap() {
                    assert_eq!(said(must_outrank_even_outside(&db, guild, me, Id::parse(them).unwrap()).await), *says, "{at} bans {them}");
                }
                let rank = rank(&db, guild, me).await.unwrap();
                assert_eq!(rank, all.get(&guild).copied(), "{at}, asked of all at once");
                let Some(rank) = rank else {
                    assert!(expected["rights"].as_object().unwrap().is_empty() && expected["listed"].as_array().unwrap().is_empty(), "{at}");
                    continue;
                };

                let roles = expected["roles"].as_object().unwrap();
                let heights = positions(&db, guild, &roles.keys().map(|r| Id::parse(r).unwrap()).collect::<Vec<_>>()).await.unwrap();
                for (role, says) in roles {
                    let role = Id::parse(role).unwrap();
                    assert_eq!(said(rank.must_manage(heights.get(&role).copied())), *says, "{at} and the role {role}");
                    if role == guild {
                        assert_eq!(rank.manages_everyone(), says == "yes", "{at} and everyone");
                    }
                }

                let access = access(&db, guild, me, &rank).await.unwrap();
                let rights: HashMap<Id, Rights> = expected["rights"].as_object().unwrap().iter().map(|(c, r)| (Id::parse(c).unwrap(), Rights(r.as_str().unwrap().parse().unwrap()))).collect();
                for channel in vectors["rows"]["channels"].as_array().unwrap().iter().filter(|c| c["guild_id"] == guild.to_string()) {
                    let channel = id(&channel["id"]);
                    assert_eq!(access.is_live(channel), rights.contains_key(&channel), "{at}: {channel}");
                    assert_eq!(access.rights(channel), rights.get(&channel).copied().unwrap_or_default(), "{at}: {channel}");
                    let may = may_hand_on(&db, guild, me, &rank, channel).await.unwrap();
                    assert_eq!(may.0.to_string(), expected["grants"][&channel.to_string()], "{at} hands on in {channel}");
                }
                let mut listed: Vec<Id> = access.listed.iter().copied().collect();
                listed.sort_unstable();
                assert_eq!(serde_json::to_value(&listed).unwrap(), expected["listed"], "the list of {at}");
                let exceptions: Vec<Id> = expected["exceptions"].as_array().unwrap().iter().map(id).collect();
                for channel in rights.keys().filter(|_| !rank.rights.may(ADMINISTRATOR)) {
                    assert_eq!(access.has_exceptions(*channel), exceptions.contains(channel), "{at}: exceptions on {channel}");
                }

                let gains: HashMap<(Id, Option<Id>, Option<Id>), &str> = expected["gains"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|g| ((id(&g[0]), g[1].as_str().map(|_| id(&g[1])), g[2].as_str().map(|_| id(&g[2]))), g[3].as_str().unwrap()))
                    .collect();
                let live = || vectors["rows"]["channels"].as_array().unwrap().iter().filter(|c| c["guild_id"] == guild.to_string() && c["deleted_at"].is_null());
                let around: Vec<Option<Id>> = [None].into_iter().chain(live().filter(|c| c["type"] == "guild_category").map(|c| Some(id(&c["id"])))).collect();
                for channel in live().filter(|c| c["type"] != "guild_category" && c["type"] != "public_thread") {
                    let its_own = channel["parent_id"].as_str().map(|_| id(&channel["parent_id"]));
                    let channel = id(&channel["id"]);
                    for from in around.iter().copied().chain([its_own].into_iter().filter(|c| !around.contains(c))) {
                        for &to in &around {
                            let more = access.gains(channel, from, to);
                            assert_eq!(more.to_string(), *gains.get(&(channel, from, to)).unwrap_or(&"0"), "{at} moves {channel} from {from:?} to {to:?}");
                            assert_eq!(access.would_gain(channel, from, to), more != 0);
                            moves += 1;
                            gained += i32::from(more != 0);
                        }
                    }
                }
                assert!(gains.keys().all(|(channel, ..)| access.is_live(*channel)));
            }
        }
        assert!(moves > 2000 && gained > 400, "{moves} {gained}");
    }

    #[test]
    fn what_everyone_may_do_at_first() {
        assert_eq!((AT_FIRST, PARTICIPATION), (1_367_378_414, 3_514_862_062));
    }
}
