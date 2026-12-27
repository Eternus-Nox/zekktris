//! How long the checks may take (apps/api/src/services/automodBudget.ts). A
//! server can have 2,500 phrases that all nearly are in a text, and whoever
//! wrote both could keep this program busy with it. So each has so much time a
//! minute, in all servers together, and if much is going on, those wait who had
//! a good part of theirs. What a webhook writes isn't at the expense of whoever
//! made it: with its address anybody could have them kept from writing.

use std::collections::HashMap;
use std::time::Duration;
use tokio::time::Instant;
use zk_core::id::Id;

const FOR_ONE: Duration = Duration::from_millis(500);
/// For all that the same person made.
const FOR_WEBHOOKS: Duration = Duration::from_secs(1);
const IN: Duration = Duration::from_secs(60);
const FOR_ALL: Duration = Duration::from_secs(1);
const IN_ALL: Duration = Duration::from_secs(5);
const A_GOOD_PART: Duration = Duration::from_millis(50);
/// So many would be an attack, and mustn't fill the memory.
const MOST_PEOPLE: usize = 50_000;

/// Whoever wrote a text: a person, or a webhook that somebody made.
#[derive(Clone, Copy)]
pub struct Writer {
    pub id: Id,
    pub made_by: Option<Id>,
}

#[derive(Default)]
pub struct Spent {
    by: HashMap<Id, Time>,
    by_webhooks_of: HashMap<Id, Time>,
    by_all: Option<Time>,
}

#[derive(Clone, Copy)]
struct Time {
    since: Instant,
    taken: Duration,
}

impl Time {
    fn from(now: Instant) -> Time {
        Time { since: now, taken: Duration::ZERO }
    }

    fn is_now(&self, now: Instant, within: Duration) -> bool {
        now - self.since < within
    }

    fn add(&mut self, taken: Duration, now: Instant, within: Duration) {
        if !self.is_now(now, within) {
            *self = Time::from(now);
        }
        self.taken += taken;
    }
}

impl Spent {
    /// Whether somebody's text may be looked at. `Err`: how long until it may.
    pub fn may_go_on(&self, writer: Writer, now: Instant) -> Result<(), Duration> {
        let shared = writer.made_by.and_then(|who| self.by_webhooks_of.get(&who));
        let theirs = [(self.by.get(&writer.id), FOR_ONE), (shared, FOR_WEBHOOKS)];
        let theirs = theirs.into_iter().filter_map(|(time, most)| Some((time.filter(|time| time.is_now(now, IN))?, most)));
        if let Some((time, _)) = theirs.clone().find(|(time, most)| time.taken >= *most) {
            return Err(IN - (now - time.since));
        }
        let busy = self.by_all.filter(|all| all.is_now(now, IN_ALL) && all.taken >= FOR_ALL);
        let had_much = theirs.clone().any(|(time, _)| time.taken >= A_GOOD_PART);
        busy.filter(|_| had_much).map_or(Ok(()), |all| Err(IN_ALL - (now - all.since)))
    }

    pub fn add(&mut self, writer: Writer, taken: Duration, now: Instant) {
        for (times, who) in [(&mut self.by, Some(writer.id)), (&mut self.by_webhooks_of, writer.made_by)] {
            let Some(who) = who else { continue };
            if times.len() >= MOST_PEOPLE {
                times.retain(|_, time| time.is_now(now, IN));
                if times.len() >= MOST_PEOPLE / 2 {
                    times.clear();
                }
            }
            times.entry(who).or_insert(Time::from(now)).add(taken, now, IN);
        }
        self.by_all.get_or_insert(Time::from(now)).add(taken, now, IN_ALL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ANNA: Writer = person(1);
    const BERT: Writer = person(2);

    const fn person(id: i64) -> Writer {
        Writer { id: Id(id), made_by: None }
    }

    /// One of Anna's.
    const fn webhook(id: i64) -> Writer {
        Writer { id: Id(id), made_by: Some(ANNA.id) }
    }

    fn ms(n: u64) -> Duration {
        Duration::from_millis(n)
    }

    #[tokio::test(start_paused = true)]
    async fn gives_each_so_much_a_minute() {
        let (mut spent, began) = (Spent::default(), Instant::now());
        spent.add(ANNA, ms(499), began);
        assert_eq!(spent.may_go_on(ANNA, began), Ok(()));
        // The minute begins with the first.
        spent.add(ANNA, ms(1), began + ms(10_000));
        assert_eq!(spent.may_go_on(ANNA, began + ms(10_000)), Err(ms(50_000)));
        assert_eq!(spent.may_go_on(BERT, began + ms(10_000)), Ok(()));
        assert_eq!(spent.may_go_on(ANNA, began + ms(60_000)), Ok(()));
        spent.add(ANNA, ms(499), began + ms(60_000));
        assert_eq!(spent.may_go_on(ANNA, began + ms(60_001)), Ok(()));
    }

    #[tokio::test(start_paused = true)]
    async fn lets_those_wait_who_had_much_when_all_are_busy() {
        let (mut spent, began) = (Spent::default(), Instant::now());
        spent.add(ANNA, ms(50), began);
        spent.add(BERT, ms(49), began);
        for other in 0..3 {
            assert_eq!(spent.may_go_on(ANNA, began), Ok(()));
            spent.add(person(3 + other), ms(301), began);
        }
        assert_eq!(spent.may_go_on(ANNA, began + ms(1000)), Err(ms(4000)));
        assert_eq!((spent.may_go_on(BERT, began), spent.may_go_on(person(9), began)), (Ok(()), Ok(())));
        assert_eq!(spent.may_go_on(ANNA, began + ms(5000)), Ok(()));
    }

    #[tokio::test(start_paused = true)]
    async fn gives_webhooks_a_time_of_their_own() {
        let (mut spent, began) = (Spent::default(), Instant::now());
        spent.add(webhook(10), ms(500), began);
        assert_eq!(spent.may_go_on(webhook(10), began + ms(1)), Err(ms(59_999)));
        assert_eq!((spent.may_go_on(webhook(11), began), spent.may_go_on(ANNA, began)), (Ok(()), Ok(())));
        spent.add(webhook(11), ms(499), began + ms(20_000));
        assert_eq!(spent.may_go_on(webhook(12), began + ms(20_000)), Ok(()));
        // One more, and none of hers may go on, though this one is new.
        spent.add(webhook(12), ms(1), began + ms(20_000));
        assert_eq!(spent.may_go_on(webhook(13), began + ms(20_000)), Err(ms(40_000)));
        let of_bert = Writer { id: Id(14), made_by: Some(BERT.id) };
        assert_eq!((spent.may_go_on(ANNA, began + ms(20_000)), spent.may_go_on(of_bert, began + ms(20_000))), (Ok(()), Ok(())));
        // And in busy times it is enough that the others had much.
        spent.add(BERT, ms(1000), began + ms(60_000));
        spent.add(webhook(10), ms(50), began + ms(60_000));
        assert_eq!(spent.may_go_on(webhook(13), began + ms(60_000)), Err(ms(5000)));
        // Whichever of them.
        spent.add(webhook(13), ms(1), began + ms(60_000));
        assert_eq!(spent.may_go_on(webhook(13), began + ms(60_000)), Err(ms(5000)));
    }

    #[tokio::test(start_paused = true)]
    async fn does_not_grow_without_end() {
        let (mut spent, began) = (Spent::default(), Instant::now());
        for who in 0..MOST_PEOPLE as i64 {
            spent.add(webhook(who), ms(600), began + ms(who as u64));
        }
        // Those whose minute is over go first.
        spent.add(BERT, ms(600), began + ms(94_999));
        assert_eq!(spent.by.len(), 15_001);
        for who in 0..MOST_PEOPLE as i64 {
            spent.add(Writer { id: Id(100_000 + who), made_by: Some(Id(who)) }, ms(600), began + ms(94_999));
        }
        assert!(spent.by.len() <= MOST_PEOPLE && spent.by_webhooks_of.len() <= MOST_PEOPLE);
    }
}
