//! Which channels a member of a server can see.
//!
//! Every event of a channel goes to the connections whose view holds it, so a
//! mistake here shows someone a message they may not read. The rules are the
//! API's (services/permissions.ts, packages/shared/src/permissions.ts), and
//! the tests replay answers recorded from it.
//!
//! A view depends only on whether someone owns the server, on overrides that
//! name them, and on the few of their roles that change what anyone sees;
//! colours and pings don't. In a server of three thousand people with almost
//! as many different sets of roles there were 120 different views. So
//! [`Guild::view`] works each out once, and everyone who has it holds the same
//! allocation.

use ahash::{AHashMap, AHashSet, RandomState};
use std::hash::{Hash, Hasher};
use std::ops::Deref;
use std::sync::Arc;

const ADMINISTRATOR: i64 = 1 << 0;
const VIEW_CHANNEL: i64 = 1 << 1;
const MANAGE_CHANNELS: i64 = 1 << 10;
/// Either of these shows a channel.
const SEES: i64 = ADMINISTRATOR | VIEW_CHANNEL;

/// The channel ids someone can see in one server, in ascending order.
///
/// Views are compared and looked up all the time and can hold thousands of
/// ids, so their hash is worked out once.
#[derive(Clone)]
pub struct View(Arc<Channels>);

struct Channels {
    hash: u64,
    ids: Box<[i64]>,
}

impl View {
    /// Of ids in any order.
    pub fn new(mut ids: Vec<i64>) -> View {
        ids.sort_unstable();
        ids.dedup();
        // The seeds are fixed: views made on different threads must agree.
        let hash = RandomState::with_seeds(1, 2, 3, 4).hash_one(&ids);
        View(Arc::new(Channels { hash, ids: ids.into() }))
    }

    pub fn holds(&self, channel: i64) -> bool {
        self.0.ids.binary_search(&channel).is_ok()
    }

    pub fn is(&self, other: &View) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

impl Deref for View {
    type Target = [i64];
    fn deref(&self) -> &[i64] {
        &self.0.ids
    }
}
impl PartialEq for View {
    fn eq(&self, other: &View) -> bool {
        self.is(other) || self.0.hash == other.0.hash && self.0.ids == other.0.ids
    }
}
impl Eq for View {}
impl Hash for View {
    fn hash<H: Hasher>(&self, state: &mut H) {
        state.write_u64(self.0.hash);
    }
}
impl std::fmt::Debug for View {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.ids.fmt(f)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Text,
    Category,
    Voice,
    Stage,
    Forum,
    Link,
    /// A thread has the permissions of the channel it is in.
    Thread,
}

impl Kind {
    const NAMES: [(Kind, &str); 7] = [
        (Kind::Text, "guild_text"),
        (Kind::Category, "guild_category"),
        (Kind::Voice, "guild_voice"),
        (Kind::Stage, "guild_stage"),
        (Kind::Forum, "guild_forum"),
        (Kind::Link, "guild_link"),
        (Kind::Thread, "public_thread"),
    ];

    /// A kind added after this version is a plain channel here.
    pub fn from_db(name: &str) -> Kind {
        Self::NAMES.iter().find(|(_, n)| *n == name).map_or(Kind::Text, |(k, _)| *k)
    }

    pub fn name(self) -> &'static str {
        Self::NAMES.iter().find(|(k, _)| *k == self).expect("all listed").1
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Channel {
    pub id: i64,
    pub kind: Kind,
    pub parent: Option<i64>,
}

impl Channel {
    /// Sees what its channel sees, whatever is set on the thread itself.
    fn follows(&self) -> Option<i64> {
        self.parent.filter(|_| self.kind == Kind::Thread)
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Override {
    pub channel: i64,
    /// The target is a role, @everyone's included (its id is the server's);
    /// otherwise a member.
    pub role: bool,
    pub target: i64,
    pub allow: i64,
    pub deny: i64,
}

/// One server's rows, as read from the database: its live channels, its roles,
/// and the overrides on those channels and on their categories, deleted ones
/// included (a channel left behind under a deleted category keeps what that
/// category denies, as it does in the API).
pub struct Guild {
    id: i64,
    owner: i64,
    everyone: i64,
    /// Those that can change what someone sees.
    roles: AHashMap<i64, i64>,
    /// The others.
    idle_roles: AHashSet<i64>,
    channels: Vec<Channel>,
    /// Where each channel is in `channels`.
    at: AHashMap<i64, usize>,
    /// By channel or category; only what can change what someone sees.
    overrides: AHashMap<i64, Vec<Override>>,
    /// Members with an override of their own.
    named: AHashSet<i64>,
    /// What the owner and administrators see.
    everything: View,
    /// Views worked out so far, by what they depend on.
    known: AHashMap<Who, View>,
}

/// What a view depends on.
#[derive(PartialEq, Eq, Hash)]
struct Who {
    /// Sorted, and only roles in [`Guild::roles`].
    roles: Vec<i64>,
    /// Set when an override names this very member.
    member: Option<i64>,
}

impl Guild {
    pub fn new(
        id: i64,
        owner: i64,
        roles: impl IntoIterator<Item = (i64, i64)>,
        channels: Vec<Channel>,
        overrides: impl IntoIterator<Item = Override>,
    ) -> Guild {
        let mut roles: AHashMap<i64, i64> = roles.into_iter().collect();
        // @everyone's role has the server's id.
        let everyone = roles.remove(&id).unwrap_or(0);
        let mut by_channel: AHashMap<i64, Vec<Override>> = AHashMap::new();
        let mut in_overrides = AHashSet::new();
        let mut named = AHashSet::new();
        // Every step works on each bit by itself and the last one looks at
        // two, so a row without either changes nothing.
        for o in overrides.into_iter().filter(|o| (o.allow | o.deny) & SEES != 0) {
            if o.role { &mut in_overrides } else { &mut named }.insert(o.target);
            by_channel.entry(o.channel).or_default().push(o);
        }
        // Nor does a role that adds none of the three bits that are looked at
        // to what everyone has, unless an override mentions it.
        let adds = |p: i64| p & !everyone & (SEES | MANAGE_CHANNELS) != 0;
        let mut idle_roles = AHashSet::new();
        roles.retain(|role, p| {
            let matters = adds(*p) || in_overrides.contains(role);
            matters || !idle_roles.insert(*role)
        });
        let at = channels.iter().enumerate().map(|(i, c)| (c.id, i)).collect();
        let everything = View::new(channels.iter().map(|c| c.id).collect());
        let (overrides, known) = (by_channel, AHashMap::new());
        Guild { id, owner, everyone, roles, idle_roles, channels, at, overrides, named, everything, known }
    }

    /// What a member sees. Someone who isn't a member sees nothing, which is
    /// for the caller to know: this has no list of members.
    pub fn view(&mut self, user: i64, role_ids: &[i64]) -> View {
        if user == self.owner {
            return self.everything.clone();
        }
        let mut roles: Vec<i64> = role_ids.iter().copied().filter(|r| self.roles.contains_key(r)).collect();
        roles.sort_unstable();
        roles.dedup();
        let who = Who { roles, member: self.names(user).then_some(user) };
        if let Some(v) = self.known.get(&who) {
            return v.clone();
        }
        let view = self.work_out(&who);
        self.known.insert(who, view.clone());
        view
    }

    /// Whether an override here is for this person alone.
    pub fn names(&self, user: i64) -> bool {
        self.named.contains(&user)
    }

    /// Whether all these roles were there when the server was read. Nobody is
    /// told of a new role; it shows when somebody holds it.
    pub fn knows(&self, roles: &[i64]) -> bool {
        roles.iter().all(|r| *r == self.id || self.roles.contains_key(r) || self.idle_roles.contains(r))
    }

    /// `None` when there is no such live channel.
    pub fn kind(&self, channel: i64) -> Option<Kind> {
        self.at.get(&channel).map(|i| self.channels[*i].kind)
    }

    fn work_out(&self, who: &Who) -> View {
        let base = who.roles.iter().fold(self.everyone, |p, r| p | self.roles[r]);
        if base & ADMINISTRATOR != 0 {
            return self.everything.clone();
        }
        let mut visible = vec![false; self.channels.len()];
        // A category does the same to every channel in it.
        let mut inside: AHashMap<i64, i64> = AHashMap::new();
        for (i, c) in self.channels.iter().enumerate() {
            if c.follows().is_none() {
                let within = |parent| *inside.entry(parent).or_insert_with(|| self.apply(base, parent, who));
                let p = c.parent.map_or(base, within);
                visible[i] = self.apply(p, c.id, who) & SEES != 0;
            }
        }
        // Threads after the channels they follow.
        let followed = visible.clone();
        for (i, c) in self.channels.iter().enumerate() {
            if let Some(parent) = c.follows() {
                visible[i] = self.at.get(&parent).is_some_and(|&p| followed[p]);
            }
        }
        self.settle_categories(&mut visible, base & MANAGE_CHANNELS != 0);
        View::new(self.channels.iter().zip(&visible).filter(|(_, v)| **v).map(|(c, _)| c.id).collect())
    }

    /// A category shows when something in it does, and an empty one only to
    /// people who manage channels.
    fn settle_categories(&self, visible: &mut [bool], keep_empty: bool) {
        let mut has_child = vec![false; self.channels.len()];
        for (i, c) in self.channels.iter().enumerate() {
            if !visible[i] || c.kind == Kind::Category {
                continue;
            }
            if let Some(&parent) = c.parent.and_then(|id| self.at.get(&id)) {
                has_child[parent] = true;
            }
        }
        for (i, c) in self.channels.iter().enumerate() {
            if has_child[i] {
                visible[i] = true;
            } else if c.kind == Kind::Category && !keep_empty {
                visible[i] = false;
            }
        }
    }

    /// One channel's (or category's) overrides on top of `p`: @everyone's,
    /// then those of the roles held, all together, then the member's own.
    fn apply(&self, mut p: i64, channel: i64, who: &Who) -> i64 {
        let Some(own) = self.overrides.get(&channel) else {
            return p;
        };
        for o in own.iter().filter(|o| o.role && o.target == self.id) {
            p = (p & !o.deny) | o.allow;
        }
        let (mut allow, mut deny) = (0, 0);
        for o in own.iter().filter(|o| o.role && o.target != self.id) {
            if who.roles.binary_search(&o.target).is_ok() {
                allow |= o.allow;
                deny |= o.deny;
            }
        }
        p = (p & !deny) | allow;
        for o in own.iter().filter(|o| !o.role && Some(o.target) == who.member) {
            p = (p & !o.deny) | o.allow;
        }
        p
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use serde_json::Value;

    fn num(v: &Value) -> i64 {
        v.as_str().expect("a decimal string").parse().unwrap()
    }

    /// The rows of one recorded server.
    fn guild(g: &Value) -> Guild {
        let live: Vec<Channel> = g["channels"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|c| c["deleted"] != true && c.get("deleted_at").is_none_or(Value::is_null))
            .map(|c| Channel {
                id: num(&c["id"]),
                kind: Kind::from_db(c["type"].as_str().unwrap()),
                parent: c["parent_id"].as_str().map(|p| p.parse().unwrap()),
            })
            .collect();
        Guild::new(
            num(&g["id"]),
            num(&g["owner_id"]),
            g["roles"].as_array().unwrap().iter().map(|r| (num(&r["id"]), num(&r["permissions"]))),
            live,
            g["overrides"].as_array().unwrap().iter().map(|o| Override {
                channel: num(&o["channel_id"]),
                role: o["target_type"] == "role",
                target: num(&o["target_id"]),
                allow: num(&o["allow"]),
                deny: num(&o["deny"]),
            }),
        )
    }

    #[test]
    fn answers_as_the_api_did() {
        let all: Value = serde_json::from_str(include_str!("../tests/vectors/permissions.json")).unwrap();
        let vectors = all["vectors"].as_array().unwrap();
        assert_eq!(vectors.len(), 47);
        for v in vectors {
            let user = num(&v["user_id"]);
            let expected = v.get("expected_rust").unwrap_or(&v["expected"]);
            for g in v["guilds"].as_array().unwrap() {
                let id = g["id"].as_str().unwrap();
                let roles: Vec<i64> = g["member_role_ids"].as_array().unwrap().iter().map(num).collect();
                let member = g["is_member"] == true;
                let got: Vec<i64> = if member { guild(g).view(user, &roles).to_vec() } else { vec![] };
                let want: Vec<i64> =
                    expected.get(id).and_then(Value::as_array).map_or(vec![], |a| a.iter().map(num).collect());
                assert_eq!(got, want, "{} in guild {id}: {}", v["name"], v["why"]);
            }
        }
    }

    #[test]
    fn people_whose_roles_change_nothing_share_one_view() {
        let channel = |id| Channel { id, kind: Kind::Text, parent: None };
        let on_11 = |role, target, allow, deny| Override { channel: 11, role, target, allow, deny };
        let overrides = [
            on_11(true, 1, 0, VIEW_CHANNEL),
            on_11(true, 5, VIEW_CHANNEL, 0),
            on_11(false, 77, VIEW_CHANNEL, 0),
            on_11(false, 78, 1 << 3, 0), // may write, which shows nothing
        ];
        let roles = [(1, VIEW_CHANNEL), (5, 0), (6, 1 << 20), (7, VIEW_CHANNEL)];
        let mut g = Guild::new(1, 99, roles, vec![channel(11), channel(10)], overrides);
        // A role with nothing to do with it, one that repeats what everyone
        // may do, and one that isn't this server's.
        let plain = g.view(2, &[]);
        for (user, held) in [(3, &[6, 6][..]), (4, &[7, 6]), (78, &[12345])] {
            assert!(g.view(user, held).is(&plain));
        }
        assert_eq!(*plain, [10]);
        assert!(plain.holds(10) && !plain.holds(11));
        assert_eq!(*g.view(4, &[5]), [10, 11]);
        // An override of their own sets one member apart from the others.
        assert_eq!(*g.view(77, &[6]), [10, 11]);
        assert_eq!(*g.view(99, &[]), [10, 11]);
        // Equal ones are equal wherever they come from.
        assert!(View::new(vec![11, 10, 11]) == g.view(99, &[]) && View::new(vec![10]) != g.view(99, &[]));
        assert_eq!((g.kind(10), g.kind(12)), (Some(Kind::Text), None));
        assert!(g.knows(&[1, 5, 6, 7]) && !g.knows(&[5, 8]));
        assert_eq!(Kind::from_db("guild_stage").name(), "guild_stage");
        assert_eq!(Kind::from_db("guild_hologram"), Kind::Text);
    }

    /// As much as a server can be given in one go. Whoever is connected on the
    /// same thread waits while this is worked out.
    #[test]
    fn many_roles_on_a_category_take_no_time() {
        let category = Channel { id: 10_000, kind: Kind::Category, parent: None };
        let inside = |id| Channel { id, kind: Kind::Text, parent: Some(category.id) };
        let shows = |target| Override { channel: category.id, role: true, target, allow: VIEW_CHANNEL, deny: 0 };
        let channels = std::iter::once(category).chain((10_001..12_000).map(inside)).collect();
        let mut g = Guild::new(1, 99, (1..1000).map(|r| (r, 0)), channels, (2..1000).map(shows));
        let began = std::time::Instant::now();
        for role in 2..500 {
            assert_eq!(g.view(5, &[role]).len(), 2000);
        }
        assert!(began.elapsed().as_secs() < 5);
        assert!(g.view(5, &[]).is_empty());
    }

    /// The same rules without any of the shortcuts: every role and every
    /// override counts, and nothing is shared.
    fn the_long_way(g: &Plain, user: i64, held: &[i64]) -> Vec<i64> {
        let mut all: Vec<i64> = g.channels.iter().map(|c| c.id).collect();
        all.sort_unstable();
        let of = |id: i64| g.roles.iter().filter(|(r, _)| *r == id).fold(0, |a, (_, p)| a | p);
        let held: Vec<i64> = held.iter().copied().filter(|h| *h != g.id && g.roles.iter().any(|(r, _)| r == h)).collect();
        let base = held.iter().fold(of(g.id), |p, r| p | of(*r));
        if user == g.owner || base & ADMINISTRATOR != 0 {
            return all;
        }
        let tier = |p: i64, channel: i64| {
            let on: Vec<&Override> = g.overrides.iter().filter(|o| o.channel == channel).collect();
            let step = |p: i64, which: &dyn Fn(&Override) -> bool| {
                let (allow, deny) = on.iter().filter(|o| which(o)).fold((0, 0), |(a, d), o| (a | o.allow, d | o.deny));
                (p & !deny) | allow
            };
            let p = step(p, &|o| o.role && o.target == g.id);
            let p = step(p, &|o| o.role && o.target != g.id && held.contains(&o.target));
            step(p, &|o| !o.role && o.target == user)
        };
        let sees = |c: &Channel| tier(c.parent.map_or(base, |p| tier(base, p)), c.id) & (ADMINISTRATOR | VIEW_CHANNEL) != 0;
        let is_thread = |c: &Channel| c.kind == Kind::Thread && c.parent.is_some();
        let direct = |c: &Channel| !is_thread(c) && sees(c);
        let shown = |c: &Channel| {
            direct(c) || is_thread(c) && g.channels.iter().any(|p| Some(p.id) == c.parent && direct(p))
        };
        let headed = |id: i64| g.channels.iter().any(|c| c.kind != Kind::Category && c.parent == Some(id) && shown(c));
        let keeps_empty = base & (ADMINISTRATOR | MANAGE_CHANNELS) != 0;
        let last = |c: &&Channel| headed(c.id) || shown(c) && (c.kind != Kind::Category || keeps_empty);
        let mut out: Vec<i64> = g.channels.iter().filter(last).map(|c| c.id).collect();
        out.sort_unstable();
        out
    }

    #[derive(Debug, Clone)]
    struct Plain {
        id: i64,
        owner: i64,
        roles: Vec<(i64, i64)>,
        channels: Vec<Channel>,
        overrides: Vec<Override>,
    }

    fn servers() -> impl Strategy<Value = Plain> {
        // The bits that matter, and one that doesn't.
        let bits = || prop_oneof![3 => Just(0i64), 2 => Just(VIEW_CHANNEL), 1 => 0..16i64]
            .prop_map(|b| [0, VIEW_CHANNEL, ADMINISTRATOR, MANAGE_CHANNELS, 1 << 3].iter().enumerate()
                .filter(|(i, _)| b >> i & 1 == 1).fold(b & VIEW_CHANNEL, |a, (_, bit)| a | bit));
        let roles = proptest::collection::btree_map(prop_oneof![Just(1i64), 20..26i64], bits(), 0..7);
        let channels = proptest::collection::btree_map(
            100..112i64,
            (0..7usize, proptest::option::of(100..114i64)),
            0..10,
        );
        let target = || prop_oneof![(Just(true), Just(1i64)), (Just(true), 20..27i64), (Just(false), 50..53i64)];
        let overrides = proptest::collection::btree_map((100..114i64, target()), (bits(), bits()), 0..14);
        (50..54i64, roles, channels, overrides).prop_map(|(owner, roles, channels, overrides)| Plain {
            id: 1,
            owner,
            roles: roles.into_iter().collect(),
            channels: channels
                .into_iter()
                .map(|(id, (kind, parent))| Channel { id, kind: Kind::NAMES[kind].0, parent: parent.filter(|p| *p != id) })
                .collect(),
            overrides: overrides
                .into_iter()
                .map(|((channel, (role, target)), (allow, deny))| Override { channel, role, target, allow, deny })
                .collect(),
        })
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(4000))]
        #[test]
        fn the_shortcuts_change_nothing(
            g in servers(),
            people in proptest::collection::vec((50..56i64, proptest::collection::vec(20..28i64, 0..5)), 1..6),
        ) {
            let mut guild = Guild::new(g.id, g.owner, g.roles.clone(), g.channels.clone(), g.overrides.clone());
            for (user, held) in people {
                prop_assert_eq!(&guild.view(user, &held)[..], &the_long_way(&g, user, &held)[..], "{} {:?}", user, held);
            }
        }
    }
}
