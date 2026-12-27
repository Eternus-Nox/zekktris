//! New ids: the time, the number of whoever made them, and a count
//! (packages/shared/src/snowflake.ts).
//!
//! Two programs with the same number would make the same ids, so ours is
//! leased, in Redis. Those below 512 are Node's (apps/api/src/cluster.ts).

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::time::sleep;
use zk_core::id::Id;
use zk_core::random;
use zk_core::redis::{Failed, Redis};
use zk_core::time::unix_ms;

/// 1 January 2024.
const EPOCH_MS: u64 = 1_704_067_200_000;
const OURS: std::ops::Range<u64> = 512..1024;

const LEASE: Duration = Duration::from_secs(30);
/// For requests that began while the number was ours.
const SPARE: Duration = Duration::from_secs(5);
const RENEW: Duration = Duration::from_secs(10);
/// While none is ours.
const AGAIN: Duration = Duration::from_millis(50);
const PATIENCE: Duration = Duration::from_secs(2);

const KEEP: &str = "
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('pexpire', KEYS[1], ARGV[2])
end
return 0
";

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
        ids
    }

    /// Any number: nobody is at Redis in the tests.
    #[cfg(any(test, feature = "for-tests"))]
    pub fn for_tests() -> Arc<Ids> {
        Arc::new(Ids(Mutex::new(State { number: any(), ..State::default() })))
    }

    /// Without a number of our own nothing may be made here.
    pub fn ready(&self) -> bool {
        self.state().until.is_some_and(|until| Instant::now() < until)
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
        self.state().number = number;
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
            let kept = match keep(&redis, &me, number).await {
                Ok(false) => claim(&redis, &me, number, nodes).await,
                kept => kept.map(|_| Some(number)),
            };
            if let Ok(Some(ours)) = kept {
                if ours != number || self.state().until.is_none() {
                    log!(Info, "ids: leased a number", number = ours);
                }
                (number, told) = (ours, false);
                let mut state = self.state();
                (state.number, state.until) = (number, Some(begun + LEASE - SPARE));
            } else if !told {
                log!(Warn, "ids: no number to be had, node makes them");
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

/// `false` if it isn't ours, or no longer.
async fn keep(redis: &Redis, me: &str, number: u64) -> Result<bool, Failed> {
    let lease = LEASE.as_millis().to_string();
    let kept = redis.ask(&["EVAL", KEEP, "1", &key(number), me, &lease], PATIENCE).await?;
    Ok(kept.int() == Some(1))
}

/// That number, or else the next that is free.
async fn claim(redis: &Redis, me: &str, number: u64, nodes: Option<u64>) -> Result<Option<u64>, Failed> {
    let lease = LEASE.as_millis().to_string();
    for number in (number..OURS.end).chain(OURS.start..number).filter(|n| Some(*n) != nodes) {
        let claimed = redis.ask(&["SET", &key(number), me, "PX", &lease, "NX"], PATIENCE).await?;
        if matches!(claimed.text().as_deref(), Some("OK")) {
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
        ids.state().until = Some(Instant::now());
        assert!(!ids.ready() && ids.next().0 >> 12 & 1023 == third as i64);
    }
}
