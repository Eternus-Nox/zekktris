//! How often somebody may do something. It is counted in Redis, together with
//! everyone else who counts it, in the way of apps/api/src/lib/rateLimit.ts.

use crate::redis::{Redis, Reply};
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

pub struct Limit {
    pub name: &'static str,
    pub most: i64,
    pub within: Duration,
}

/// The window begins with the first time and doesn't move.
const COUNT: &str = "
local c = redis.call('INCR', KEYS[1])
if c == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return {c, redis.call('PTTL', KEYS[1])}
";

/// Once the window is over there is nothing to take back, and what this would
/// make then would never end.
const TAKE_BACK: &str = "
if redis.call('EXISTS', KEYS[1]) == 1 then
  redis.call('DECR', KEYS[1])
end
";

const PATIENCE: Duration = Duration::from_secs(1);

tokio::task_local! {
    static COUNTED: Counted;
}

/// What has been counted for one request.
#[derive(Clone, Default)]
pub struct Counted(Arc<Mutex<Vec<String>>>);

impl Counted {
    /// Runs `work`, and keeps in mind what it counts.
    pub async fn during<T>(&self, work: impl Future<Output = T>) -> T {
        COUNTED.scope(self.clone(), work).await
    }

    /// Before somebody else is asked the same: they count it, too.
    pub async fn take_back(&self, redis: &Redis) {
        let keys = std::mem::take(&mut *self.0.lock().expect("never poisoned"));
        for key in keys {
            redis.ask(&["EVAL", TAKE_BACK, "1", &key], PATIENCE).await.ok();
        }
    }
}

/// How often, and until when. Only what was counted while Redis was away.
static HERE: LazyLock<Mutex<HashMap<String, (i64, Instant)>>> = LazyLock::new(Mutex::default);

/// So many people at once would be an attack, and mustn't fill the memory.
const MOST_HERE: usize = 100_000;

impl Limit {
    /// Once more. `Err` says how long to wait. A Redis that doesn't answer must
    /// neither lock people out nor switch the limits off: this program counts
    /// by itself then.
    pub async fn count(&self, redis: &Redis, whom: &str) -> Result<(), Duration> {
        let key = self.key(whom);
        let window = self.within.as_millis().to_string();
        let answer = redis.ask(&["EVAL", COUNT, "1", &key, &window], PATIENCE).await;
        let answer = answer.ok().and_then(Reply::array).unwrap_or_default();
        let [Reply::Int(count), Reply::Int(left)] = answer[..] else {
            return self.count_here(key);
        };
        COUNTED.try_with(|counted| counted.0.lock().expect("never poisoned").push(key)).ok();
        if count <= self.most {
            return Ok(());
        }
        Err(u64::try_from(left).ok().filter(|ms| *ms > 0).map_or(self.within, Duration::from_millis))
    }

    fn key(&self, whom: &str) -> String {
        format!("zekktris:ratelimit:{}:{whom}", self.name)
    }

    /// As if it had never happened.
    pub async fn forget(&self, redis: &Redis, whom: &str) {
        let key = self.key(whom);
        COUNTED.try_with(|counted| counted.0.lock().expect("never poisoned").retain(|counted| *counted != key)).ok();
        HERE.lock().expect("never poisoned").remove(&key);
        redis.ask(&["DEL", &key], PATIENCE).await.ok();
    }

    fn count_here(&self, key: String) -> Result<(), Duration> {
        let now = Instant::now();
        let mut here = HERE.lock().expect("never poisoned");
        if here.len() >= MOST_HERE {
            here.retain(|_, (_, until)| *until > now);
            if here.len() >= MOST_HERE {
                here.clear();
            }
        }
        let (count, until) = here.entry(key).or_insert((0, now));
        if *until <= now {
            (*count, *until) = (0, now + self.within);
        }
        if *count >= self.most {
            return Err(*until - now);
        }
        *count += 1;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::redis::Address;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn says_how_long_to_wait() {
        const LIMIT: Limit = Limit { name: "try", most: 2, within: Duration::from_secs(60) };
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redis = Redis::start(Address::parse(&format!("redis://{}", listener.local_addr().unwrap())).unwrap());
        assert_eq!(LIMIT.count(&redis, "7").await, Ok(())); // not connected yet
        let (mut server, _) = listener.accept().await.unwrap();
        for (answer, expected) in [
            ("*2\r\n:2\r\n:60000\r\n", Ok(())),
            ("*2\r\n:3\r\n:1500\r\n", Err(Duration::from_millis(1500))),
            ("*2\r\n:3\r\n:-1\r\n", Err(Duration::from_secs(60))),
            ("-ERR no scripts\r\n", Ok(())),
        ] {
            while !redis.is_up() {
                tokio::task::yield_now().await;
            }
            let (counted, asked) = tokio::join!(LIMIT.count(&redis, "7"), async {
                let mut asked = [0; 1000];
                let n = server.read(&mut asked).await.unwrap();
                server.write_all(answer.as_bytes()).await.unwrap();
                String::from_utf8_lossy(&asked[..n]).into_owned()
            });
            assert_eq!(counted, expected, "{answer}");
            assert!(asked.contains("\r\nzekktris:ratelimit:try:7\r\n$5\r\n60000\r\n"), "{asked}");
        }
    }

    #[test]
    fn counts_by_itself_while_redis_is_away() {
        const LIMIT: Limit = Limit { name: "away", most: 2, within: Duration::from_millis(80) };
        let whom = |whom: &str| LIMIT.count_here(whom.to_owned()).is_ok();
        assert_eq!([whom("a"), whom("a"), whom("a"), whom("b")], [true, true, false, true]);
        std::thread::sleep(Duration::from_millis(90));
        assert_eq!([whom("a"), whom("a"), whom("a")], [true, true, false]);
    }

    /// Someone who got it right in the end begins anew, wherever it was counted.
    #[tokio::test]
    async fn forgets_what_was_counted() {
        const LIMIT: Limit = Limit { name: "right in the end", most: 1, within: Duration::from_secs(60) };
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redis = Redis::start(Address::parse(&format!("redis://{}", listener.local_addr().unwrap())).unwrap());
        assert_eq!([LIMIT.count(&redis, "7").await.is_ok(), LIMIT.count(&redis, "7").await.is_ok()], [true, false]); // not connected yet
        let (mut server, _) = listener.accept().await.unwrap();
        while !redis.is_up() {
            tokio::task::yield_now().await;
        }
        let answered = tokio::spawn(async move {
            let mut asked = Vec::new();
            for answer in ["*2\r\n:1\r\n:9\r\n", ":1\r\n", "-ERR no\r\n"] {
                let mut one = [0; 1000];
                let n = server.read(&mut one).await.unwrap();
                asked.push(String::from_utf8_lossy(&one[..n]).into_owned());
                server.write_all(answer.as_bytes()).await.unwrap();
            }
            asked
        });
        let counted = Counted::default();
        counted.during(async { LIMIT.count(&redis, "7").await.unwrap() }).await;
        counted.during(LIMIT.forget(&redis, "7")).await;
        assert!(counted.0.lock().unwrap().is_empty(), "nothing is left to be taken back");
        assert_eq!(LIMIT.count(&redis, "7").await, Ok(()));
        assert_eq!(answered.await.unwrap()[1], "*2\r\n$3\r\nDEL\r\n$37\r\nzekktris:ratelimit:right in the end:7\r\n");
    }

    #[tokio::test]
    async fn takes_back_what_was_counted_for_a_request() {
        const LIMIT: Limit = Limit { name: "try", most: 1, within: Duration::from_secs(60) };
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redis = Redis::start(Address::parse(&format!("redis://{}", listener.local_addr().unwrap())).unwrap());
        let (mut server, _) = listener.accept().await.unwrap();
        while !redis.is_up() {
            tokio::task::yield_now().await;
        }
        let answered = tokio::spawn(async move {
            let mut asked = Vec::new();
            for answer in ["*2\r\n:1\r\n:9\r\n", "*2\r\n:2\r\n:9\r\n", "-ERR no scripts\r\n", "*2\r\n:1\r\n:9\r\n", "$-1\r\n", "$-1\r\n"] {
                let mut one = [0; 1000];
                let n = server.read(&mut one).await.unwrap();
                asked.push(String::from_utf8_lossy(&one[..n]).into_owned());
                server.write_all(answer.as_bytes()).await.unwrap();
            }
            asked
        });
        let counted = Counted::default();
        // Also what was one too many. But nothing that may not have been counted.
        counted.during(async { (LIMIT.count(&redis, "1").await.ok(), LIMIT.count(&redis, "2").await.ok(), LIMIT.count(&redis, "3").await.ok()) }).await;
        LIMIT.count(&redis, "4").await.ok();
        counted.take_back(&redis).await;
        counted.take_back(&redis).await;
        let asked = answered.await.unwrap();
        let back: Vec<&str> = asked[4..].iter().map(|a| a.trim_end().rsplit(':').next().unwrap()).collect();
        assert_eq!(back, ["1", "2"]);
        assert!(asked[4..].iter().all(|a| a.contains("DECR")) && asked[..4].iter().all(|a| !a.contains("DECR")));
    }
}
