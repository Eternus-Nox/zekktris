//! People who have lost their last connection, and may still be in a call.
//!
//! A call runs over LiveKit and usually goes on when the connection to us is
//! lost, so nobody is hung up on for that. The API asks LiveKit after 45
//! seconds whether they are still there, and takes them out of the voice
//! channel if not (apps/api/src/services/gatewayJobs.ts). All it lacks is
//! when they left, which we write on a list in Redis. Until it is decided we
//! go on counting them as connected, so that nobody reads as offline in the
//! middle of a call.
//!
//! Either side may be restarted meanwhile, and Redis may come back empty. So
//! whoever waits is written on the list again every other second, a gateway
//! that starts puts everyone who is in voice on it, and one that stops leaves
//! it behind for the next.
//!
//! Times are Unix milliseconds, because the API compares them with its own
//! clock. They are signed: after a start, `closed_at` lies in the future.

use ahash::AHashMap;

/// User id to when their last connection closed.
pub const LIST: &str = "zekktris:gateway:gone";
/// The API decides after 1,892 seconds at the latest, even if LiveKit still
/// sees them. After this it must be down, and nobody stays online for ever.
const LONGEST_MS: i64 = 1_905_000;

#[derive(Debug, Clone, Copy)]
struct Away {
    closed_at: i64,
    /// They were in voice, are on the list, and the API is to decide.
    listed: bool,
    /// From before we started. They may be waiting for their turn to sign in.
    coming_back: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Verdict {
    /// Still in voice: write them on the list, with this time.
    List(i64),
    /// It is over: they count as gone.
    LetGo {
        /// They are on the list and needn't be any more.
        take_off: bool,
    },
}

#[derive(Default)]
pub struct Leavers {
    away: AHashMap<i64, Away>,
}

impl Leavers {
    /// Their last connection has closed.
    pub fn left(&mut self, user: i64, now: i64) {
        self.away.insert(user, Away { closed_at: now, listed: false, coming_back: false });
    }

    /// They are connected again. Always followed by taking them off the list:
    /// an earlier process may have written them on it.
    pub fn back(&mut self, user: i64) {
        self.away.remove(&user);
    }

    /// We have just started, and this person is in voice. `closed_at` is some
    /// time from now, or they would hardly have any to come back in.
    pub fn was_in_voice(&mut self, user: i64, closed_at: i64) {
        self.away.insert(user, Away { closed_at, listed: true, coming_back: true });
    }

    /// There is a queue to sign in, and people from before our start may be in
    /// it: their time doesn't run yet.
    pub fn wait_for_the_queue(&mut self, now: i64) {
        for a in self.away.values_mut().filter(|a| a.coming_back) {
            a.closed_at = a.closed_at.max(now);
        }
    }

    pub fn people(&self) -> impl Iterator<Item = i64> {
        self.away.keys().copied()
    }

    /// When their last connection closed.
    pub fn since(&self, user: i64) -> Option<i64> {
        self.away.get(&user).map(|a| a.closed_at)
    }

    /// Who has to be judged now: those who left `grace` ago, and with
    /// `the_listed_too` everyone on the list.
    pub fn due(&self, now: i64, grace: i64, the_listed_too: bool) -> Vec<i64> {
        let is_due = |a: &Away| if a.listed { the_listed_too } else { now - a.closed_at >= grace };
        self.away.iter().filter(|(_, a)| is_due(a)).map(|(user, _)| *user).collect()
    }

    /// What follows from whether someone is in voice, and connected to some
    /// other process. `None`: they came back while we looked.
    pub fn judge(&mut self, user: i64, in_voice: bool, elsewhere: bool, now: i64) -> Option<Verdict> {
        let a = self.away.get_mut(&user)?;
        // Beyond the limit they stay on the list, for when the API is back.
        if in_voice && !elsewhere && now - a.closed_at <= LONGEST_MS {
            a.listed = true;
            return Some(Verdict::List(a.closed_at));
        }
        let take_off = a.listed && !in_voice;
        self.away.remove(&user);
        Some(Verdict::LetGo { take_off })
    }

    #[cfg(test)]
    pub fn is_empty(&self) -> bool {
        self.away.is_empty()
    }
}

/// The rules above against the API's, on a clock of our own, with twenty
/// minutes of random trouble per run: people leave and return at any moment,
/// also while LiveKit is being asked; gateways are killed or stopped; the API
/// restarts or is away; Redis is away or comes back empty.
#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{BTreeMap, BTreeSet};

    const GRACE: i64 = 45_000;
    const STALE: i64 = 45_000;
    const CAP: i64 = 41 * GRACE;

    /// What can be taken out to see that the runs then fail.
    #[derive(Debug, Clone, Copy, PartialEq)]
    enum Without {
        Nothing,
        TheScanAtTheStart,
        WritingAgain,
        TakingOffTheList,
        TheTimeInTheEntry,
        TellingOldEntriesApart,
        WaitingForRedis,
    }

    struct Random(u32);
    impl Random {
        fn next(&mut self) -> f64 {
            self.0 = self.0.wrapping_add(0x6d2b_79f5);
            let a = self.0;
            let mut t = (a ^ (a >> 15)).wrapping_mul(1 | a);
            t = t.wrapping_add((t ^ (t >> 7)).wrapping_mul(61 | t)) ^ t;
            f64::from(t ^ (t >> 14)) / 4_294_967_296.0
        }
        fn chance(&mut self, p: f64) -> bool {
            self.next() < p
        }
        fn between(&mut self, a: i64, b: i64) -> i64 {
            a + (self.next() * (b - a) as f64) as i64
        }
    }

    /// A process's entry about a person, as far as it matters here.
    #[derive(Clone, Copy)]
    struct Entry {
        live: bool,
        closed_at: Option<i64>,
        at: i64,
    }

    #[derive(Default)]
    struct Redis {
        entries: BTreeMap<(i64, usize), Entry>,
        list: BTreeMap<i64, i64>,
        away_until: i64,
    }

    struct Gateway {
        name: usize,
        started: i64,
        sockets: BTreeSet<i64>,
        holds: BTreeMap<i64, i64>,
        leavers: Leavers,
        next_beat: i64,
        next_second: i64,
        even: bool,
    }

    struct World {
        without: Without,
        random: Random,
        now: i64,
        redis: Redis,
        /// The API's connection to Redis is this old.
        ready_since: i64,
        in_voice: BTreeSet<i64>,
        /// What LiveKit says: there, not there, no answer.
        media: BTreeMap<i64, Option<bool>>,
        /// When the last connection anywhere really closed.
        closed: BTreeMap<i64, i64>,
        gateway: Option<Gateway>,
        started: usize,
        asked: BTreeMap<i64, i64>,
        quiet: bool,
        evicted: usize,
        wrong: Vec<String>,
    }

    impl World {
        fn redis(&mut self) -> Option<&mut Redis> {
            (self.now >= self.redis.away_until).then_some(&mut self.redis)
        }

        fn start(&mut self) {
            self.started += 1;
            let now = self.now;
            let mut g = Gateway {
                name: self.started,
                started: now,
                sockets: BTreeSet::new(),
                holds: BTreeMap::new(),
                leavers: Leavers::default(),
                next_beat: now + 15_000,
                next_second: now + 1000,
                even: false,
            };
            if self.without != Without::TheScanAtTheStart {
                for user in self.in_voice.clone() {
                    g.leavers.was_in_voice(user, now + 60_000);
                    self.redis().map(|r| r.list.insert(user, now + 60_000));
                }
            }
            self.gateway = Some(g);
        }

        fn publish(&mut self, g: &Gateway, user: i64) {
            let (now, plain) = (self.now, self.without == Without::TheTimeInTheEntry);
            let entry = if g.sockets.contains(&user) {
                Some(Entry { live: true, closed_at: None, at: now })
            } else {
                g.holds.get(&user).map(|closed| match now - closed < 5000 {
                    true => Entry { live: true, closed_at: None, at: now },
                    false => Entry { live: false, closed_at: Some(if plain { 1 } else { *closed }), at: now },
                })
            };
            let Some(redis) = self.redis() else { return };
            match entry {
                Some(e) => _ = redis.entries.insert((user, g.name), e),
                None => _ = redis.entries.remove(&(user, g.name)),
            }
        }

        fn connect(&mut self, user: i64) {
            let Some(mut g) = self.gateway.take() else { return };
            if g.sockets.insert(user) {
                g.holds.remove(&user);
                g.leavers.back(user);
                self.publish(&g, user);
                if self.without != Without::TakingOffTheList {
                    self.redis().map(|r| r.list.remove(&user));
                }
                self.closed.remove(&user);
            }
            self.gateway = Some(g);
        }

        fn disconnect(&mut self, user: i64) {
            let now = self.now;
            let Some(g) = &mut self.gateway else { return };
            g.sockets.remove(&user);
            g.holds.insert(user, now);
            g.leavers.left(user, now);
            self.closed.insert(user, now);
        }

        fn judge(&mut self, g: &mut Gateway, user: i64) {
            let (now, all_count) = (self.now, self.without == Without::TellingOldEntriesApart);
            let started = g.started;
            let name = g.name;
            let elsewhere = self.redis().is_some_and(|r| {
                let of_others = r.entries.iter().filter(|((u, from), _)| *u == user && *from != name);
                of_others.into_iter().any(|(_, e)| e.live && now - e.at <= STALE && (all_count || e.at > started))
            });
            let was_listed = g.leavers.away.get(&user).is_some_and(|a| a.listed);
            match g.leavers.judge(user, self.in_voice.contains(&user), elsewhere, now) {
                None => {}
                Some(Verdict::List(at)) => {
                    if !(was_listed && self.without == Without::WritingAgain) {
                        self.redis().map(|r| r.list.insert(user, at));
                    }
                }
                Some(Verdict::LetGo { take_off }) => {
                    if take_off {
                        self.redis().map(|r| r.list.remove(&user));
                    }
                    g.holds.remove(&user);
                    self.publish(g, user);
                }
            }
        }

        fn gateways_turn(&mut self) {
            let Some(mut g) = self.gateway.take() else { return };
            let now = self.now;
            if now >= g.next_beat {
                g.next_beat += 15_000;
                let all: BTreeSet<i64> = g.sockets.iter().chain(g.holds.keys()).copied().collect();
                all.iter().for_each(|u| self.publish(&g, *u));
            }
            let settled: Vec<i64> =
                g.holds.iter().filter(|(_, c)| (5000..5250).contains(&(now - **c))).map(|(u, _)| *u).collect();
            settled.iter().for_each(|u| self.publish(&g, *u));
            if now >= g.next_second {
                g.next_second += 1000;
                g.even = !g.even;
                let mut due = g.leavers.due(now, GRACE, g.even);
                due.sort_unstable();
                for user in due {
                    self.judge(&mut g, user);
                }
            }
            self.gateway = Some(g);
        }

        /// It stops as it should, and leaves entries and the list behind.
        fn stop(&mut self) {
            let Some(g) = self.gateway.take() else { return };
            let now = self.now;
            let all: BTreeSet<i64> = g.sockets.iter().chain(g.holds.keys()).copied().collect();
            for user in all {
                let closed_at = Some(g.holds.get(&user).copied().unwrap_or(now));
                self.redis().map(|r| r.entries.insert((user, g.name), Entry { live: false, closed_at, at: now }));
            }
            for user in self.in_voice.clone() {
                let since = if g.sockets.contains(&user) { Some(now) } else { g.leavers.since(user) };
                if let Some(at) = since {
                    self.redis().map(|r| r.list.insert(user, at));
                }
            }
            self.all_closed(&g);
        }

        fn kill(&mut self) {
            if let Some(g) = self.gateway.take() {
                self.all_closed(&g);
            }
        }

        fn all_closed(&mut self, g: &Gateway) {
            g.sockets.iter().for_each(|u| _ = self.closed.insert(*u, self.now));
        }

        // The API's part, rule by rule (apps/api/src/services/gatewayJobs.ts).
        fn apis_turn(&mut self) {
            let now = self.now;
            if self.without != Without::WaitingForRedis && now - self.ready_since < 20_000 {
                return;
            }
            let Some(redis) = self.redis() else { return };
            let list: Vec<(i64, i64)> = redis.list.iter().map(|(u, at)| (*u, *at)).collect();
            self.asked.retain(|u, _| list.iter().any(|(l, _)| l == u));
            for (user, at) in list {
                if now - at < GRACE {
                    continue;
                }
                let look = |r: &Redis| {
                    let fresh = r.entries.iter().filter(|((u, _), e)| *u == user && now - e.at <= STALE).map(|(_, e)| *e);
                    let all: Vec<Entry> = fresh.collect();
                    (all.iter().any(|e| e.live), all.iter().filter_map(|e| e.closed_at).max().unwrap_or(0))
                };
                let (live, closed_at) = look(&self.redis);
                if live {
                    self.redis.list.remove(&user);
                    continue;
                }
                let age = now - at.max(closed_at);
                if age < GRACE || self.asked.get(&user).is_some_and(|a| now - a < GRACE) {
                    continue;
                }
                self.asked.insert(user, now);
                let there = if self.in_voice.contains(&user) { self.media.get(&user).copied().flatten() } else { Some(false) };
                if !self.quiet && self.random.chance(0.05) {
                    self.connect(user); // while LiveKit is being asked
                }
                if look(&self.redis).0 {
                    self.redis.list.remove(&user);
                    continue;
                }
                if there == Some(true) && age < CAP {
                    continue;
                }
                self.evict(user);
                self.redis.list.remove(&user);
            }
        }

        fn evict(&mut self, user: i64) {
            if !self.in_voice.remove(&user) {
                return;
            }
            let gone_for = self.now - self.closed.get(&user).copied().unwrap_or(0);
            if self.gateway.as_ref().is_some_and(|g| g.sockets.contains(&user)) {
                self.wrong.push("evicted while connected".into());
            } else if gone_for < GRACE {
                self.wrong.push("evicted too early".into());
            } else if self.media.get(&user) == Some(&Some(true)) && gone_for < 1_845_000 {
                self.wrong.push("a healthy call was cut".into());
            }
            self.media.insert(user, Some(false));
            self.evicted += 1;
        }
    }

    fn run(seed: u32, without: Without) -> (usize, Vec<String>) {
        let start = 1_900_000_000_000;
        let mut w = World {
            without,
            random: Random(seed),
            now: start,
            redis: Redis::default(),
            ready_since: 0,
            in_voice: BTreeSet::new(),
            media: BTreeMap::new(),
            closed: BTreeMap::new(),
            gateway: None,
            started: 0,
            asked: BTreeMap::new(),
            quiet: false,
            evicted: 0,
            wrong: Vec::new(),
        };
        w.start();
        let (mut restart_at, mut api_back_at, mut next_api) = (0, 0, start);
        let mut step = |w: &mut World, ms: i64, restart_at: i64, api_back_at: i64| {
            w.now += ms;
            if w.gateway.is_none() && w.now >= restart_at {
                w.start();
            }
            w.gateways_turn();
            if w.now >= next_api {
                next_api = w.now + 2000;
                if w.now >= api_back_at {
                    w.apis_turn();
                }
            }
        };
        while w.now < start + 20 * 60_000 {
            step(&mut w, 250, restart_at, api_back_at);
            for user in 0..8 {
                let live = w.gateway.as_ref().is_some_and(|g| g.sockets.contains(&user));
                if live {
                    if !w.in_voice.contains(&user) && w.random.chance(0.004) {
                        w.in_voice.insert(user);
                        let there = w.random.chance(0.8).then_some(true);
                        w.media.insert(user, there);
                    } else if w.in_voice.contains(&user) && w.random.chance(0.0008) {
                        w.in_voice.remove(&user);
                        w.media.insert(user, Some(false));
                    }
                    if w.random.chance(0.003) {
                        w.disconnect(user);
                        if w.random.chance(0.5) {
                            w.media.insert(user, Some(false));
                        }
                    }
                } else {
                    if w.random.chance(0.004) {
                        w.connect(user);
                    }
                    if w.media.get(&user) == Some(&Some(true)) && w.random.chance(0.0005) {
                        w.media.insert(user, Some(false));
                    }
                }
            }
            if w.gateway.is_some() && w.random.chance(0.0003) {
                if w.random.chance(0.5) { w.stop() } else { w.kill() }
                restart_at = w.now + w.random.between(1000, 40_000);
            }
            if w.random.chance(0.0004) {
                api_back_at = w.now + w.random.between(1000, 120_000);
                w.ready_since = w.ready_since.max(api_back_at);
                w.asked.clear();
            }
            if w.random.chance(0.0004) {
                w.asked.clear();
                w.ready_since = w.ready_since.max(w.now);
            }
            if w.random.chance(0.0003) {
                (w.redis.entries, w.redis.list) = Default::default();
                w.ready_since = w.ready_since.max(w.now);
            }
            if w.random.chance(0.0003) {
                w.redis.away_until = w.now + w.random.between(500, 30_000);
                w.ready_since = w.ready_since.max(w.redis.away_until);
            }
        }
        // Then all is well, everyone leaves for good, and calls end by and by.
        w.quiet = true;
        let connected: Vec<i64> = w.gateway.iter().flat_map(|g| g.sockets.clone()).collect();
        connected.into_iter().for_each(|u| w.disconnect(u));
        let from = w.now;
        while w.now < from + 34 * 60_000 {
            step(&mut w, 500, restart_at, api_back_at);
            if w.now > from + 10 * 60_000 && w.random.chance(0.001) {
                for user in 0..8 {
                    if w.random.chance(0.5) {
                        w.media.insert(user, Some(false));
                    }
                }
            }
        }
        if !w.in_voice.is_empty() {
            w.wrong.push("a ghost in voice for ever".into());
        }
        if !w.redis.list.is_empty() {
            w.wrong.push("an entry left on the list".into());
        }
        if w.gateway.is_some_and(|g| !g.leavers.is_empty() || !g.holds.is_empty()) {
            w.wrong.push("still shown online".into());
        }
        (w.evicted, w.wrong)
    }

    #[test]
    fn nobody_is_cut_off_and_nobody_stays_for_ever() {
        let mut evicted = 0;
        for seed in 1..=400 {
            let (n, wrong) = run(seed, Without::Nothing);
            assert!(wrong.is_empty(), "seed {seed}: {wrong:?}");
            evicted += n;
        }
        assert!(evicted > 4000, "the runs do something: {evicted}");
    }

    #[test]
    fn every_rule_is_needed() {
        for without in [
            Without::TheScanAtTheStart,
            Without::WritingAgain,
            Without::TakingOffTheList,
            Without::TheTimeInTheEntry,
            Without::TellingOldEntriesApart,
            Without::WaitingForRedis,
        ] {
            let failed = (1..=1500).any(|seed| !run(seed, without).1.is_empty());
            assert!(failed, "nothing goes wrong without {without:?}");
        }
    }

    #[test]
    fn those_in_the_queue_after_a_start_are_waited_for() {
        let mut l = Leavers::default();
        l.was_in_voice(1, 60_000);
        l.left(2, 0);
        l.wait_for_the_queue(90_000);
        assert_eq!((l.since(1), l.since(2)), (Some(90_000), Some(0)));
        assert_eq!(l.due(100_000, GRACE, false), [2]);
        assert_eq!(l.judge(1, true, false, 100_000), Some(Verdict::List(90_000)));
        assert_eq!(l.judge(1, true, false, 90_000 + LONGEST_MS + 1), Some(Verdict::LetGo { take_off: false }));
        assert_eq!(l.judge(2, false, false, 100_000), Some(Verdict::LetGo { take_off: false }));
        assert_eq!(l.judge(2, false, false, 100_000), None);
    }
}
