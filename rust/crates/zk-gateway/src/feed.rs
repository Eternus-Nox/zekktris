//! Reading the event bus.
//!
//! Redis keeps nothing for a listener that is away. An event that gets lost is
//! a message someone sees a little later. A lost *signal* is worse: someone
//! who was banned goes on reading. So every publisher numbers what it sends
//! and says every few seconds how far it got, and here the numbers are
//! checked. When one is missing, everyone is checked and loaded again
//! ([`Shard::repair`]). So they are when a publisher falls silent without a
//! goodbye: it may have died between saving a ban and announcing it.
//!
//! [`Shard::repair`]: crate::shard::Shard::repair

use crate::bus::{Body, Signal, parse};
use crate::common::{Common, ToShard};
use zk_core::redis::Heard;
use zk_core::time::ticks_ms;
use ahash::{AHashMap, AHashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};

/// A publisher says every five seconds how far it got. Three times nothing,
/// and it is gone.
const SILENCE_MS: u64 = 15_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Verdict {
    Fine,
    /// Redis was asked twice because an answer got lost on the way.
    Again,
    Gap,
}

struct Publisher {
    last: u64,
    heard_ms: u64,
}

/// How far each publisher got.
#[derive(Default)]
struct Counts {
    known: AHashMap<String, Publisher>,
    /// First connected to the bus at this time.
    since_ms: Option<u64>,
    /// Back on the bus since then, and still waiting to hear from these.
    back_ms: Option<u64>,
    unheard: AHashSet<String>,
    /// The line was cut so early that there may be publishers we had never
    /// heard: their first number says nothing about what they sent before it.
    strangers: bool,
    /// Some publisher doesn't count: an API from before it did.
    uncounted: bool,
}

impl Counts {
    /// A message from `who`: its event number `n`, or a tick that says `n` was
    /// its last one.
    fn hear(&mut self, who: &str, n: Option<u64>, tick: bool, now: u64) -> Verdict {
        self.unheard.remove(who);
        let Some(n) = n else {
            self.uncounted = true;
            return Verdict::Fine;
        };
        let Some(p) = self.known.get_mut(who) else {
            self.known.insert(who.to_owned(), Publisher { last: n, heard_ms: now });
            // One that was there before us counts from here on. A new one
            // starts at the beginning, or we have missed that.
            let was_there = self.since_ms.is_none_or(|since| now < since + SILENCE_MS);
            let begins = n == u64::from(!tick);
            return if was_there || begins { Verdict::Fine } else { Verdict::Gap };
        };
        p.heard_ms = now;
        let next = p.last + u64::from(!tick);
        if n > next {
            p.last = n;
            Verdict::Gap
        } else if !tick && n <= p.last {
            Verdict::Again
        } else {
            p.last = n.max(p.last);
            Verdict::Fine
        }
    }

    fn up(&mut self, now: u64) -> Verdict {
        let Some(since) = self.since_ms else {
            self.since_ms = Some(now);
            return Verdict::Fine;
        };
        if self.uncounted {
            return Verdict::Gap; // nobody will tell us, so assume the worst
        }
        self.back_ms = Some(now);
        self.strangers |= now < since + SILENCE_MS;
        self.unheard = self.known.keys().cloned().collect();
        Verdict::Fine
    }

    /// It has said its last word.
    fn forget(&mut self, who: &str) {
        self.known.remove(who);
    }

    /// Now and then. Someone who has fallen silent may have left something
    /// unsaid. Someone we knew before the line was cut and who hasn't been
    /// heard since may have sent something in between.
    fn check(&mut self, now: u64) -> Verdict {
        let Some(back) = self.back_ms else {
            let all = self.known.len();
            self.known.retain(|_, p| p.heard_ms + 2 * SILENCE_MS > now);
            return if self.known.len() == all { Verdict::Fine } else { Verdict::Gap };
        };
        if now < back + SILENCE_MS {
            return Verdict::Fine;
        }
        self.back_ms = None;
        let silent = std::mem::take(&mut self.unheard);
        silent.iter().for_each(|who| _ = self.known.remove(who));
        let strangers = std::mem::take(&mut self.strangers);
        if silent.is_empty() && !strangers { Verdict::Fine } else { Verdict::Gap }
    }
}

pub struct Feed {
    all: Arc<Common>,
    counts: Counts,
    /// Whether the bus is there right now.
    up: Arc<AtomicBool>,
}

impl Feed {
    pub fn new(all: Arc<Common>, up: Arc<AtomicBool>) -> Feed {
        Feed { all, counts: Counts::default(), up }
    }

    pub fn hear(&mut self, heard: Heard) {
        match heard {
            Heard::Up => {
                self.up.store(true, Relaxed);
                self.all.guilds.listening(true);
                log!(Info, "gateway: subscribed");
                let verdict = self.counts.up(ticks_ms());
                self.act(verdict);
            }
            Heard::Down => {
                self.up.store(false, Relaxed);
                self.all.guilds.listening(false);
            }
            Heard::Message(text) => self.message(text),
        }
    }

    pub fn check(&mut self) {
        let verdict = self.counts.check(ticks_ms());
        self.act(verdict);
    }

    fn act(&self, verdict: Verdict) {
        if verdict == Verdict::Gap {
            self.all.counters.gaps.fetch_add(1, Relaxed);
            let number = self.all.guilds.missed();
            self.all.to_all(|| ToShard::Gap(number));
        }
    }

    fn message(&mut self, text: String) {
        // Our own come back to us, and were delivered when they were made.
        // The API and we write the sender first.
        if text.strip_prefix("{\"i\":\"").is_some_and(|rest| rest.starts_with(&self.all.me)) {
            return;
        }
        let message = match parse(text) {
            Ok(m) => m,
            Err(e) => return log!(Error, "gateway: a bus message can't be read", err = e.to_string()),
        };
        if message.from == self.all.me {
            return;
        }
        let tick = match message.body {
            Body::Signal(Signal::Tick { last }) => Some(last),
            _ => None,
        };
        let verdict = self.counts.hear(&message.from, message.count, tick.is_some(), ticks_ms());
        if verdict == Verdict::Again {
            return;
        }
        // Before it is delivered: what was lost came first.
        self.act(verdict);
        if let Some(last) = tick {
            if last {
                self.counts.forget(&message.from);
            }
            return;
        }
        // What it changes is noted before its number can be seen: a sign-in on
        // another thread that sees the number counts on that.
        let number = self.all.position.next();
        match &message.body {
            Body::Signal(Signal::Viewability { guild, .. } | Signal::GuildDrop { guild }) => {
                self.all.guilds.changed(*guild, number);
            }
            Body::Signal(Signal::GuildRemove { guild, user }) => self.all.guilds.left(*guild, *user, number),
            _ => {}
        }
        self.all.position.advance();
        let counter = match &message.body {
            Body::Event(_) => &self.all.counters.events_in,
            _ => &self.all.counters.signals_in,
        };
        counter.fetch_add(1, Relaxed);
        let body = Arc::new(message.body);
        self.all.to_all(|| ToShard::Bus(number, body.clone()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Verdict::{Again, Fine, Gap};

    fn listening() -> Counts {
        let mut c = Counts::default();
        assert_eq!(c.up(0), Fine);
        c
    }

    #[test]
    fn counts_events_and_ticks() {
        let mut c = listening();
        // There before us: whatever it says first is where we start.
        assert_eq!(c.hear("a", Some(41), false, 10), Fine);
        assert_eq!(c.hear("a", Some(42), false, 11), Fine);
        assert_eq!(c.hear("a", Some(42), true, 12), Fine);
        assert_eq!(c.hear("a", Some(42), false, 13), Again);
        assert_eq!(c.hear("a", Some(44), false, 14), Gap);
        assert_eq!(c.hear("a", Some(45), false, 15), Fine);
        assert_eq!(c.hear("a", Some(46), true, 16), Gap); // the last one is missing
        assert_eq!(c.hear("a", Some(46), true, 17), Fine);
        // New processes start at the beginning.
        assert_eq!(c.hear("b", Some(1), false, 20_000), Fine);
        assert_eq!(c.hear("c", Some(0), true, 20_000), Fine);
        assert_eq!(c.hear("c", Some(1), false, 20_001), Fine);
        assert_eq!(c.hear("d", Some(3), false, 20_000), Gap);
        assert_eq!(c.hear("e", Some(3), true, 20_000), Gap);
    }

    #[test]
    fn a_cut_line_is_a_gap_only_if_something_was_missed() {
        let mut c = listening();
        c.hear("a", Some(5), false, 1000);
        c.hear("b", Some(9), true, 1000);
        assert_eq!(c.up(60_000), Fine);
        assert_eq!(c.hear("a", Some(5), true, 61_000), Fine);
        assert_eq!(c.check(70_000), Fine);
        assert_eq!(c.hear("b", Some(9), true, 71_000), Fine);
        assert_eq!(c.check(76_000), Fine);
        // One of them has sent something meanwhile.
        c.up(100_000);
        assert_eq!(c.hear("a", Some(7), true, 101_000), Gap);
        // One of them is never heard again.
        assert_eq!(c.check(115_001), Gap);
        assert_eq!(c.check(116_000), Fine);
        assert!(!c.known.contains_key("b"));
    }

    /// Found by playing a whole evening through with the real API: started,
    /// cut a second later, and the API heard for the first time after that.
    #[test]
    fn a_cut_before_everyone_was_heard_is_a_gap() {
        let mut c = listening();
        assert_eq!(c.up(1000), Fine);
        // Was the last of these 41 sent while the line was down? Nobody knows.
        assert_eq!(c.hear("a", Some(41), true, 5000), Fine);
        assert_eq!(c.check(15_999), Fine);
        assert_eq!(c.check(16_000), Gap);
        assert_eq!(c.check(17_000), Fine);
        // Later on everyone has been heard before the cut.
        assert_eq!(c.up(20_000), Fine);
        assert_eq!(c.hear("a", Some(41), true, 21_000), Fine);
        assert_eq!(c.check(36_000), Fine);
    }

    #[test]
    fn one_that_falls_silent_without_a_goodbye_is_a_gap() {
        let mut c = listening();
        c.hear("stopped", Some(5), true, 1000);
        c.forget("stopped");
        c.hear("died", Some(5), false, 1000);
        c.hear("runs", Some(5), false, 20_000);
        assert_eq!(c.check(30_999), Fine);
        assert_eq!(c.check(31_000), Gap);
        assert_eq!(c.check(31_001), Fine);
        assert_eq!(c.known.keys().collect::<Vec<_>>(), ["runs"]);
        // The line being cut takes nothing away from a goodbye.
        c.up(40_000);
        c.hear("runs", Some(6), true, 41_000);
        c.forget("runs");
        assert_eq!(c.check(55_000), Fine);
    }

    #[test]
    fn one_that_does_not_count_makes_every_cut_a_gap() {
        let mut c = listening();
        assert_eq!(c.hear("old", None, false, 10), Fine);
        assert_eq!(c.check(20_000), Fine);
        assert_eq!(c.up(30_000), Gap);
    }
}
