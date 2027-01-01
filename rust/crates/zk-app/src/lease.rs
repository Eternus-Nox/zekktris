//! What only one of several processes has at a time: under a name in Redis, for
//! a while, and kept by asking again before that is over.

use std::time::Duration;
use zk_core::redis::{Failed, Redis};

pub const LASTS: Duration = Duration::from_secs(30);
pub const RENEW: Duration = Duration::from_secs(10);
const PATIENCE: Duration = Duration::from_secs(2);

const KEEP: &str = "
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('pexpire', KEYS[1], ARGV[2])
end
return 0
";

const GIVE_BACK: &str = "
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1])
end
return 0
";

/// `false` if it isn't ours, or no longer.
pub async fn keep(redis: &Redis, name: &str, me: &str) -> Result<bool, Failed> {
    let lasts = LASTS.as_millis().to_string();
    let kept = redis.ask(&["EVAL", KEEP, "1", name, me, &lasts], PATIENCE).await?;
    Ok(kept.int() == Some(1))
}

/// `false` if somebody has it.
pub async fn take(redis: &Redis, name: &str, me: &str) -> Result<bool, Failed> {
    let lasts = LASTS.as_millis().to_string();
    let taken = redis.ask(&["SET", name, me, "PX", &lasts, "NX"], PATIENCE).await?;
    Ok(taken.text().as_deref() == Some("OK"))
}

/// Then the next one needn't wait until it runs out.
pub async fn give_back(redis: &Redis, name: &str, me: &str) {
    redis.ask(&["EVAL", GIVE_BACK, "1", name, me], PATIENCE).await.ok();
}
