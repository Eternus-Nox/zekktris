//! Servers, read from the database once for everyone who needs them.
//!
//! When ten thousand members of one server come back at once, its channels,
//! roles and overrides are read a few times and not ten thousand. Requests
//! that arrive while a read is running wait for the next one, which reads
//! whatever they all asked for.
//!
//! A server that was read is used again for a few seconds, unless the API has
//! announced a change to it since. For that, every message on the bus has a
//! number here ([`Position`]): a read that began after message `n` had
//! arrived shows every change announced up to `n`, because the API announces
//! only what it has committed.

use zk_core::db::{Db, Failed, Params, Query};
use zk_core::time::ticks_ms;
use crate::views::{Channel, Guild, Kind, Override};
use ahash::{AHashMap, AHashSet};
use std::hash::Hash;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::{mpsc, oneshot};
use tokio_postgres::types::Type;

/// How long a server that was read is used again. A change that nobody is
/// told about (a lost message, a new role) shows after this at the latest.
const FRESH_MS: u64 = 10_000;
/// How long an announced change is remembered. No sign-in takes this long.
const REMEMBER_MS: u64 = 5 * 60_000;
/// About how many servers are read at once. One can have 20,000 overrides, and
/// someone can be in hundreds of that kind: all of them together would take
/// gigabytes, and hold everyone else up for seconds.
const PORTION: usize = 16;

/// The number of the last message read from the bus.
#[derive(Default)]
pub struct Position(AtomicU64);

impl Position {
    pub fn now(&self) -> u64 {
        self.0.load(Ordering::SeqCst)
    }
    /// The number of a message that was just read, which nobody else sees
    /// yet: what it changes is noted first. Only the reader of the bus counts.
    pub fn next(&self) -> u64 {
        self.now() + 1
    }
    pub fn advance(&self) -> u64 {
        self.0.fetch_add(1, Ordering::SeqCst) + 1
    }
}

const OWNERS: Query = Query { name: "guilds", sql: "SELECT id, owner_id FROM guilds WHERE id = ANY($1)" };
const CHANNELS: Query = Query {
    name: "guild channels",
    sql: "SELECT guild_id, id, parent_id, type::text FROM channels WHERE guild_id = ANY($1) AND deleted_at IS NULL",
};
const ROLES: Query =
    Query { name: "guild roles", sql: "SELECT guild_id, id, permissions FROM roles WHERE guild_id = ANY($1)" };
/// Only rows that touch one of the two bits that decide what someone sees.
/// Those of deleted categories too: a channel left behind under one stays as
/// hidden as it was.
const OVERRIDES: Query = Query {
    name: "guild overrides",
    sql: "SELECT c.guild_id, o.channel_id, o.target_type::text = 'role', o.target_id, o.allow, o.deny \
          FROM channels c JOIN permission_overrides o ON o.channel_id = c.id \
          WHERE c.guild_id = ANY($1) AND ((o.allow | o.deny) & 3) <> 0",
};

/// A server as it was read.
#[derive(Clone)]
pub struct Read {
    /// `None`: there is no such server.
    pub guild: Option<Arc<Mutex<Guild>>>,
    /// Shows every change announced up to this message.
    pub as_of: u64,
}

struct Held {
    guild: Option<Arc<Mutex<Guild>>>,
    /// The last message that had arrived when the read began, and when.
    read_at: u64,
    at_ms: u64,
}

#[derive(Default)]
struct State {
    held: AHashMap<i64, Held>,
    /// The last announced change to who sees what: its number, and when.
    changes: AHashMap<i64, (u64, u64)>,
    /// The same for who (the second) has left which server (the first).
    leavers: AHashMap<(i64, i64), (u64, u64)>,
    /// Messages may have been missed up to here.
    gap: u64,
    listening: bool,
}

struct Request {
    ids: Vec<i64>,
    reply: oneshot::Sender<Result<AHashMap<i64, Read>, Failed>>,
}

struct Inner {
    db: Db,
    position: Arc<Position>,
    state: Mutex<State>,
}

#[derive(Clone)]
pub struct Guilds {
    inner: Arc<Inner>,
    requests: mpsc::UnboundedSender<Request>,
}

impl Guilds {
    /// Reads run on the current runtime, over connections of their own: a
    /// storm of sign-ins must not hold up a change of permissions.
    pub fn start(db: Db, position: Arc<Position>) -> Guilds {
        let inner = Arc::new(Inner { db, position, state: Mutex::default() });
        let (requests, queue) = mpsc::unbounded_channel();
        tokio::spawn(serve(inner.clone(), queue));
        Guilds { inner, requests }
    }

    pub async fn get(&self, ids: &[i64]) -> Result<AHashMap<i64, Read>, Failed> {
        let mut all = AHashMap::with_capacity(ids.len());
        for portion in ids.chunks(PORTION) {
            all.extend(self.portion(portion).await?);
        }
        Ok(all)
    }

    async fn portion(&self, ids: &[i64]) -> Result<AHashMap<i64, Read>, Failed> {
        if let Some(all) = self.inner.held(ids) {
            return Ok(all);
        }
        let (reply, answer) = oneshot::channel();
        let _ = self.requests.send(Request { ids: ids.to_vec(), reply });
        answer.await.map_err(|_| Failed { query: "guilds", code: "stopped".into() })?
    }

    /// Message `number` says that who sees what in `guild` has changed, or that
    /// it is gone. Called before anyone can see that number
    /// ([`Position::next`]): whoever does takes what is held here for as new
    /// as that.
    pub fn changed(&self, guild: i64, number: u64) {
        note(&mut self.inner.state().changes, guild, number);
    }

    /// Message `number` says that `user` has left `guild`. Nobody else sees
    /// anything new. But if they come back in a moment, they must not get what
    /// only an override of their own had shown them, and that is deleted with
    /// their membership without another word. So a copy that names them goes,
    /// and no other: if the server were read again each time, people who come
    /// and go would keep everyone waiting.
    pub fn left(&self, guild: i64, user: i64, number: u64) {
        let mut s = self.inner.state();
        note(&mut s.leavers, (guild, user), number);
        if s.held.get(&guild).is_some_and(|h| may_name(&h.guild, user)) {
            s.held.remove(&guild);
        }
    }

    /// The last such message about `guild` within `ms`, or 0.
    pub fn last_change(&self, guild: i64, within_ms: u64) -> u64 {
        recent(&self.inner.state().changes, guild, within_ms)
    }

    /// Whether the list of channels that comes with a new member may be wrong.
    /// The API read it a moment before it sent it: who sees what may have
    /// changed since, or they may have left again.
    pub fn is_doubtful(&self, guild: i64, user: i64) -> bool {
        let s = self.inner.state();
        recent(&s.changes, guild, 60_000).max(recent(&s.leavers, (guild, user), 60_000)) > 0
    }

    /// Whether `user` has left `guild` again since message `number`.
    pub fn has_left_since(&self, guild: i64, user: i64, number: u64) -> bool {
        self.inner.state().leavers.get(&(guild, user)).is_some_and(|(left, _)| *left > number)
    }

    /// These have to be read again.
    pub fn forget(&self, ids: &[i64]) {
        let mut s = self.inner.state();
        ids.iter().for_each(|id| _ = s.held.remove(id));
    }

    /// The connections kept for this.
    pub fn db(&self) -> &Db {
        &self.inner.db
    }

    /// Whether messages are arriving. While they aren't, and for what was read
    /// before they do again, nothing says when a server has changed.
    pub fn listening(&self, listening: bool) {
        self.inner.state().listening = listening;
        self.missed();
    }

    /// Messages were missed, and any server may have changed. The number up to
    /// which that is so.
    pub fn missed(&self) -> u64 {
        let mut s = self.inner.state();
        s.gap = self.inner.position.advance();
        s.held.clear();
        s.gap
    }
}

/// Whether an override in it may be for `user` alone. The bus doesn't wait for
/// whoever is at work with it: then it may.
fn may_name(guild: &Option<Arc<Mutex<Guild>>>, user: i64) -> bool {
    guild.as_ref().is_some_and(|g| g.try_lock().map_or(true, |g| g.names(user)))
}

fn recent<K: Eq + Hash>(of: &AHashMap<K, (u64, u64)>, key: K, within_ms: u64) -> u64 {
    of.get(&key).filter(|(_, at)| *at + within_ms > ticks_ms()).map_or(0, |(number, _)| *number)
}

fn note<K: Eq + Hash>(of: &mut AHashMap<K, (u64, u64)>, key: K, number: u64) {
    let now = ticks_ms();
    of.insert(key, (number, now));
    if of.len().is_multiple_of(1024) {
        of.retain(|_, (_, at)| *at + REMEMBER_MS > now);
    }
}

async fn serve(inner: Arc<Inner>, mut queue: mpsc::UnboundedReceiver<Request>) {
    while let Some(first) = queue.recv().await {
        let mut ids: AHashSet<i64> = first.ids.iter().copied().collect();
        let mut batch = vec![first];
        while ids.len() < PORTION && let Ok(r) = queue.try_recv() {
            ids.extend(&r.ids);
            batch.push(r);
        }
        inner.forget_old();
        // Those we have, as they are now: they may be too old, or changed, by
        // the time the others are read. What they show is noted with them.
        let mut have: AHashMap<i64, Read> = AHashMap::new();
        ids.retain(|id| match inner.held(&[*id]) {
            Some(held) => {
                have.extend(held);
                false
            }
            None => true,
        });
        let ids: Vec<i64> = ids.into_iter().collect();
        let read = if ids.is_empty() { Ok(AHashMap::new()) } else { inner.read(&ids).await };
        let read = read.map(|new| {
            have.extend(new);
            have
        });
        for r in batch {
            let theirs = |all: &AHashMap<i64, Read>| r.ids.iter().map(|id| (*id, all[id].clone())).collect();
            let _ = r.reply.send(read.as_ref().map(theirs).map_err(Clone::clone));
        }
    }
}

impl Inner {
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().expect("never poisoned")
    }

    /// All of them, if all were read lately and nothing says they changed.
    fn held(&self, ids: &[i64]) -> Option<AHashMap<i64, Read>> {
        let s = self.state();
        // Asked before looking: whatever is announced from here on has a
        // higher number.
        let as_of = self.position.now();
        let usable = |id: &i64| {
            let h = s.held.get(id)?;
            let changed = s.changes.get(id).map_or(0, |(number, _)| *number).max(s.gap);
            let current = s.listening && h.read_at >= changed && h.at_ms + FRESH_MS > ticks_ms();
            current.then(|| (*id, Read { guild: h.guild.clone(), as_of }))
        };
        ids.iter().map(usable).collect()
    }

    fn forget_old(&self) {
        let now = ticks_ms();
        self.state().held.retain(|_, h| h.at_ms + FRESH_MS > now);
    }

    async fn read(&self, ids: &[i64]) -> Result<AHashMap<i64, Read>, Failed> {
        let (read_at, at_ms) = (self.position.now(), ticks_ms());
        let c = self.db.connection().await?;
        let params: Params<'_> = &[(&ids, Type::INT8_ARRAY)];
        let (owners, channels, roles, overrides) = tokio::try_join!(
            c.rows(&OWNERS, params),
            c.rows(&CHANNELS, params),
            c.rows(&ROLES, params),
            c.rows(&OVERRIDES, params),
        )?;
        #[derive(Default)]
        struct Rows {
            channels: Vec<Channel>,
            roles: Vec<(i64, i64)>,
            overrides: Vec<Override>,
        }
        let mut rows: AHashMap<i64, Rows> = AHashMap::new();
        for r in &channels {
            let channel = Channel { id: r.try_get(1)?, parent: r.try_get(2)?, kind: Kind::from_db(r.try_get(3)?) };
            rows.entry(r.try_get(0)?).or_default().channels.push(channel);
        }
        for r in &roles {
            rows.entry(r.try_get(0)?).or_default().roles.push((r.try_get(1)?, r.try_get(2)?));
        }
        for r in &overrides {
            let o = Override {
                channel: r.try_get(1)?,
                role: r.try_get(2)?,
                target: r.try_get(3)?,
                allow: r.try_get(4)?,
                deny: r.try_get(5)?,
            };
            rows.entry(r.try_get(0)?).or_default().overrides.push(o);
        }
        let mut read: AHashMap<i64, Read> = ids.iter().map(|id| (*id, Read { guild: None, as_of: read_at })).collect();
        for r in &owners {
            let id = r.try_get(0)?;
            let own = rows.remove(&id).unwrap_or_default();
            let guild = Guild::new(id, r.try_get(1)?, own.roles, own.channels, own.overrides);
            read.get_mut(&id).expect("asked for").guild = Some(Arc::new(Mutex::new(guild)));
        }
        self.hold(&read, read_at, at_ms);
        Ok(read)
    }

    /// Until something changes, except what names someone who has left since
    /// the read began.
    fn hold(&self, read: &AHashMap<i64, Read>, read_at: u64, at_ms: u64) {
        let mut s = self.state();
        for (id, r) in read {
            let mut left = s.leavers.iter().filter(|((guild, _), (number, _))| guild == id && *number > read_at);
            if !left.any(|((_, user), _)| may_name(&r.guild, *user)) {
                s.held.insert(*id, Held { guild: r.guild.clone(), read_at, at_ms });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn guilds() -> Option<Guilds> {
        let db = Db::start(&zk_core::db::for_tests()?, 1);
        let g = Guilds::start(db, Arc::default());
        g.listening(true);
        Some(g)
    }

    #[tokio::test]
    async fn a_read_is_shared_until_a_change_is_announced() {
        let Some(g) = guilds() else { return };
        // No such server: that is an answer like any other.
        let first = g.get(&[1, 2]).await.unwrap();
        assert!(first[&1].guild.is_none());
        let reads = || g.inner.state().held.get(&1).map(|h| h.read_at);
        let at = reads();
        for _ in 0..3 {
            g.inner.position.advance();
        }
        let again = g.get(&[1]).await.unwrap();
        assert_eq!(reads(), at);
        assert_eq!(again[&1].as_of, first[&1].as_of + 3);
        // A change to another server is no reason to read this one again.
        g.changed(2, g.inner.position.advance());
        g.get(&[1]).await.unwrap();
        assert_eq!(reads(), at);
        let n = g.inner.position.advance();
        g.changed(1, n);
        assert_eq!((g.last_change(1, 60_000), g.last_change(7, 60_000)), (n, 0));
        assert_eq!((g.is_doubtful(1, 5), g.is_doubtful(7, 5)), (true, false));
        assert_eq!(g.get(&[1]).await.unwrap()[&1].as_of, n);
        assert_eq!(reads(), Some(n));
    }

    /// Nobody waits for a server to be read again because someone has left it,
    /// unless an override was for them alone.
    #[tokio::test]
    async fn a_copy_goes_only_if_it_names_who_left() {
        let Some(g) = guilds() else { return };
        let leaves = |user| {
            g.left(1, user, g.inner.position.next());
            g.inner.position.advance()
        };
        let read = || {
            let channels = vec![Channel { id: 10, kind: Kind::Text, parent: None }];
            let own = Override { channel: 10, role: false, target: 5, allow: 2, deny: 0 };
            let guild = Arc::new(Mutex::new(Guild::new(1, 99, [], channels, [own])));
            Read { guild: Some(guild), as_of: g.inner.position.now() }
        };
        let hold = |r: &Read| g.inner.hold(&[(1, r.clone())].into(), r.as_of, ticks_ms());
        let held = || g.inner.held(&[1]).map(|all| all[&1].as_of);
        // While it is read, or later.
        let r = read();
        leaves(6);
        hold(&r);
        let n = leaves(7);
        assert_eq!(held(), Some(n));
        leaves(5);
        assert_eq!(held(), None);
        hold(&r);
        assert_eq!(held(), None);
        // Their own next list of channels may be from before that.
        assert_eq!([5, 6, 7, 8].map(|user| g.is_doubtful(1, user)), [true, true, true, false]);
        assert_eq!(g.last_change(1, 60_000), 0);
        // The bus doesn't wait for whoever is at work with it.
        let r = read();
        hold(&r);
        assert!(held().is_some());
        let at_work = r.guild.as_ref().unwrap().lock().unwrap();
        leaves(6);
        assert_eq!(held(), None);
        drop(at_work);
    }

    /// A change is noted before its number can be seen. If it were the other
    /// way round, someone who signs in between the two would get the old copy
    /// with the new number on it, and nobody would look again.
    #[tokio::test]
    async fn an_old_copy_never_gets_a_newer_number() {
        let Some(g) = guilds() else { return };
        g.get(&[1]).await.unwrap();
        let next = g.inner.position.next();
        g.changed(1, next);
        assert!(g.inner.held(&[1]).is_none(), "noted, though nobody has seen the number yet");
        assert_eq!(g.inner.position.advance(), next);
        assert_eq!(g.get(&[1]).await.unwrap()[&1].as_of, next);
        // Something was missed: nobody knows what.
        let gap = g.missed();
        assert!(g.inner.held(&[1]).is_none());
        assert_eq!(g.get(&[1]).await.unwrap()[&1].as_of, gap);
    }

    #[tokio::test]
    async fn nothing_is_used_again_across_a_gap() {
        let Some(g) = guilds() else { return };
        g.get(&[1]).await.unwrap();
        g.listening(false);
        assert!(g.inner.held(&[1]).is_none());
        g.get(&[1]).await.unwrap(); // works, but is read each time
        assert!(g.inner.held(&[1]).is_none());
        g.listening(true);
        assert!(g.inner.held(&[1]).is_none());
        g.get(&[1]).await.unwrap();
        assert!(g.inner.held(&[1]).is_some());
    }

    /// Asked for together with one that has to be read, a server we have may
    /// become too old meanwhile. It is an answer all the same.
    #[tokio::test]
    async fn one_that_changes_while_another_is_read_is_no_error() {
        let Some(g) = guilds() else { return };
        for i in 0..200 {
            g.get(&[1]).await.unwrap();
            let changing = async {
                tokio::task::yield_now().await;
                g.changed(1, g.inner.position.next());
                g.inner.position.advance();
            };
            let (both, ()) = tokio::join!(async { g.get(&[1, 1000 + i]).await }, changing);
            assert_eq!(both.unwrap().len(), 2);
        }
    }

    /// Someone in very many servers: nobody waits until all of them are read.
    #[tokio::test]
    async fn a_long_list_lets_others_in_between() {
        let Some(g) = guilds() else { return };
        let many: Vec<i64> = (1000..1000 + 20 * PORTION as i64).collect();
        let mut long = std::pin::pin!(g.get(&many));
        tokio::select! {
            biased;
            _ = &mut long => panic!("everyone waited for it"),
            one = g.get(&[1]) => assert!(one.unwrap().contains_key(&1)),
        }
        let all = long.await.unwrap();
        assert!(all.len() == many.len() && many.iter().all(|id| all.contains_key(id)));
    }

    #[tokio::test]
    async fn many_requests_at_once_take_few_reads() {
        let Some(g) = guilds() else { return };
        let all: Vec<_> = (0..200i64).map(|i| tokio::spawn({ let g = g.clone(); async move { g.get(&[i % 50, 77]).await } })).collect();
        for (i, one) in all.into_iter().enumerate() {
            let read = one.await.unwrap().unwrap();
            assert!(read.contains_key(&(i as i64 % 50)) && read.contains_key(&77));
        }
    }
}
