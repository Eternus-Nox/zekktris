//! New ids: the time, the number of whoever made them, and a count
//! (packages/shared/src/snowflake.ts).
//!
//! Two programs with the same number would make the same ids, so ours is
//! leased, in Redis. Those below 512 are Node's (apps/api/src/cluster.ts).

use crate::lease::{self, LASTS, RENEW};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::time::sleep;
use zk_core::db::Millis;
use zk_core::id::Id;
use zk_core::random;
use zk_core::redis::{Failed, Redis};
use zk_core::time::unix_ms;

/// 1 January 2024.
const EPOCH_MS: u64 = 1_704_067_200_000;
const OURS: std::ops::Range<u64> = 512..1024;

/// For requests that began while the number was ours.
const SPARE: Duration = Duration::from_secs(5);
/// While none is ours.
const AGAIN: Duration = Duration::from_millis(50);
/// For Redis to come up after us.
const SOON: Duration = Duration::from_secs(10);

/// When the one with that id was made.
pub fn made_at(id: Id) -> Millis {
    Millis((id.0 >> 22) + EPOCH_MS as i64)
}

/// The lowest that somebody could have got at that time.
pub fn first_at(at: Millis) -> Id {
    Id((at.0 - EPOCH_MS as i64).max(0) << 22)
}

#[derive(Default)]
pub struct Ids(Mutex<State>);

#[derive(Default)]
struct State {
    number: u64,
    /// So long it is ours in any case.
    until: Option<Instant>,
    /// Of the last id: the millisecond, and in the lowest 12 bits the count.
    last: u64,
}

impl Ids {
    /// Leases a number and keeps it, on the current runtime. `nodes` is one
    /// that Node was told to take: it does so without a word.
    pub fn start(redis: Redis, nodes: Option<u64>) -> Arc<Ids> {
        let ids = Arc::new(Ids::default());
        tokio::spawn(ids.clone().keep(redis, nodes, RENEW));
        tokio::spawn(ids.clone().or_any());
        ids
    }

    /// Any number, and nobody is asked for it: for one id, where there may be no
    /// Redis.
    pub fn unleased() -> Ids {
        Ids(Mutex::new(State { number: any(), ..State::default() }))
    }

    /// Nobody is at Redis in the tests.
    #[cfg(any(test, feature = "for-tests"))]
    pub fn for_tests() -> Arc<Ids> {
        Arc::new(Ids::unleased())
    }

    /// Without a number of our own nothing may be made here.
    pub fn ready(&self) -> bool {
        self.state().until.is_some_and(|until| Instant::now() < until)
    }

    /// The same where there is no Node to do it: one that was ours will do, as it
    /// does in Node. While Redis is away nobody else can lease it.
    pub fn will_do(&self) -> bool {
        self.state().until.is_some()
    }

    /// Redis may never come, and that isn't a reason for nobody to be able to write:
    /// then any number will do, as in Node.
    async fn or_any(self: Arc<Ids>) {
        sleep(SOON).await;
        let mut state = self.state();
        if state.until.is_none() {
            (state.number, state.until) = (any(), Some(Instant::now()));
            drop(state);
            log!(Warn, "ids: no number of our own yet");
        }
    }

    /// The one in each of them. 0 as long as there is none.
    pub fn number(&self) -> u64 {
        self.state().number
    }

    /// Greater than all before it.
    pub fn next(&self) -> Id {
        self.at(unix_ms())
    }

    fn at(&self, now: u64) -> Id {
        let mut state = self.state();
        assert!(state.number >= OURS.start, "asked before it was ready");
        // More than 4096 in one millisecond, or a clock that was put back:
        // then it goes on from the last.
        state.last = ((now - EPOCH_MS) << 12).max(state.last + 1);
        Id((state.last >> 12 << 22 | state.number << 12 | state.last & 0xFFF) as i64)
    }

    /// As if it were leased, where nobody is at Redis.
    #[cfg(any(test, feature = "for-tests"))]
    pub fn take(&self, number: u64) {
        let mut state = self.state();
        (state.number, state.until) = (number, Some(Instant::now() + LASTS));
    }

    /// As if Redis had been away for longer than that.
    #[cfg(test)]
    pub fn run_out(&self) {
        self.state().until = Some(Instant::now());
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.0.lock().expect("never poisoned")
    }

    async fn keep(self: Arc<Ids>, redis: Redis, nodes: Option<u64>, renew: Duration) {
        let me = random::uuid();
        let mut number = any();
        let mut told = false;
        loop {
            while !redis.is_up() {
                sleep(AGAIN).await;
            }
            let begun = Instant::now();
            let kept = match lease::keep(&redis, &key(number), &me).await {
                Ok(false) => claim(&redis, &me, number, nodes).await,
                kept => kept.map(|_| Some(number)),
            };
            if let Ok(Some(ours)) = kept {
                if ours != self.number() {
                    log!(Info, "ids: leased a number", number = ours);
                }
                (number, told) = (ours, false);
                let mut state = self.state();
                (state.number, state.until) = (number, Some(begun + LASTS - SPARE));
            } else if !told {
                log!(Warn, "ids: no number to be had");
                told = true;
            }
            sleep(if told { AGAIN } else { renew }).await;
        }
    }
}

fn any() -> u64 {
    OURS.start + u64::from(random::below((OURS.end - OURS.start) as u32))
}

fn key(number: u64) -> String {
    format!("zekktris:cluster:worker:{number}")
}

/// That number, or else the next that is free.
async fn claim(redis: &Redis, me: &str, number: u64, nodes: Option<u64>) -> Result<Option<u64>, Failed> {
    for number in (number..OURS.end).chain(OURS.start..number).filter(|n| Some(*n) != nodes) {
        if lease::take(redis, &key(number), me).await? {
            return Ok(Some(number));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpListener;
    use tokio::time::timeout;
    use zk_core::redis::Address;

    #[test]
    fn no_id_comes_twice_and_each_is_greater_than_the_last() {
        let ids = Ids::default();
        ids.take(1023);
        let now = EPOCH_MS + 1000;
        assert_eq!(ids.at(now), Id(1000 << 22 | 1023 << 12));
        assert_eq!(ids.at(now), Id(1000 << 22 | 1023 << 12 | 1));
        assert_eq!(ids.at(now - 900), Id(1000 << 22 | 1023 << 12 | 2)); // the clock was put back
        let mut last = ids.at(now);
        for _ in 0..10_000 {
            let next = ids.at(now);
            assert!(next > last && next.0 >> 12 & 1023 == 1023);
            last = next;
        }
        assert_eq!(last.0 >> 22, 1002); // two milliseconds ahead by now
        assert_eq!(ids.at(now + 5), Id(1005 << 22 | 1023 << 12));
    }

    #[tokio::test(start_paused = true)]
    async fn any_will_do_if_redis_never_comes() {
        let ids = Ids::start(Redis::start(Address::parse("redis://127.0.0.1:1").unwrap()), None);
        sleep(SOON / 2).await;
        assert!(!ids.will_do());
        sleep(SOON).await;
        assert!(ids.will_do() && !ids.ready() && OURS.contains(&ids.number()));
    }

    #[tokio::test]
    async fn leases_a_number_and_moves_on_when_it_is_lost() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redis = Redis::start(Address::parse(&format!("redis://{}", listener.local_addr().unwrap())).unwrap());
        let (mut server, _) = listener.accept().await.unwrap();
        while !redis.is_up() {
            tokio::task::yield_now().await;
        }
        let ids = Arc::new(Ids::default());
        assert!(!ids.ready());
        tokio::spawn(ids.clone().keep(redis, None, Duration::from_millis(20)));
        let mut asked = async |answer: &str| {
            let mut some = [0; 1000];
            let n = timeout(Duration::from_secs(2), server.read(&mut some)).await.unwrap().unwrap();
            server.write_all(answer.as_bytes()).await.unwrap();
            let asked = String::from_utf8_lossy(&some[..n]).into_owned();
            let number: u64 = asked.split_once("worker:").unwrap().1[..4].trim_end().parse().unwrap();
            (asked.contains("EVAL"), number)
        };
        let (evaluated, first) = asked(":0\r\n").await;
        assert!(evaluated && OURS.contains(&first));
        assert_eq!(asked("$-1\r\n").await, (false, first)); // somebody has it
        assert!(!ids.ready());
        let second = if first == 1023 { 512 } else { first + 1 };
        assert_eq!(asked("+OK\r\n").await, (false, second));
        assert_eq!(asked(":1\r\n").await, (true, second));
        assert!(ids.ready() && ids.next().0 >> 12 & 1023 == second as i64);
        // Redis lost it, and somebody else was quicker.
        assert_eq!(asked(":0\r\n").await, (true, second));
        assert_eq!(asked("$-1\r\n").await, (false, second));
        let third = if second == 1023 { 512 } else { second + 1 };
        assert_eq!(asked("+OK\r\n").await, (false, third));
        assert_eq!(asked("-ERR busy\r\n").await, (true, third));
        assert!(ids.ready() && ids.next().0 >> 12 & 1023 == third as i64);
        // Without a word from Redis it is ours until the lease is over.
        ids.run_out();
        assert!(!ids.ready() && ids.next().0 >> 12 & 1023 == third as i64);
    }
}
