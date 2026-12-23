//! How often somebody may do something. It is counted in Redis, together with
//! everyone else who counts it, in the way of apps/api/src/lib/rateLimit.ts.

use crate::redis::{Redis, Reply};
use std::time::Duration;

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

impl Limit {
    /// Once more. `Err` says how long to wait. A Redis that doesn't answer must
    /// never lock people out.
    pub async fn count(&self, redis: &Redis, whom: &str) -> Result<(), Duration> {
        let key = format!("zekktris:ratelimit:{}:{whom}", self.name);
        let window = self.within.as_millis().to_string();
        let answer = redis.ask(&["EVAL", COUNT, "1", &key, &window], Duration::from_secs(1)).await;
        let answer = answer.ok().and_then(Reply::array).unwrap_or_default();
        let [Reply::Int(count), Reply::Int(left)] = answer[..] else {
            return Ok(());
        };
        if count <= self.most {
            return Ok(());
        }
        Err(u64::try_from(left).ok().filter(|ms| *ms > 0).map_or(self.within, Duration::from_millis))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::redis::Address;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn says_how_long_to_wait_and_lets_everyone_by_without_an_answer() {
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
}
