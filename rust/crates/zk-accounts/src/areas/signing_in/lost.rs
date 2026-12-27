//! An answer to a renewal that never arrived (apps/api/src/auth/refresh-replay.ts).
//!
//! The token that went with the request is no good any more, and the next one is
//! lost: without this, that device would be signed out. So for two minutes the
//! next one is kept, sealed with the one before. Whoever comes with that again,
//! and calls themself the same, gets it: that is the device itself, or another
//! tab of the same browser. We can't open it by ourselves.

use crate::app::App;
use crate::device::Device;
use crate::sealed::{Key, Sealed};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use sha2::{Digest as _, Sha256};
use std::time::Duration;
use zk_core::db::changing;
use zk_core::hex;
use zk_core::id::Id;

/// Within these a token that comes again is no thief's.
pub const SECONDS: i64 = 120;
/// So many tabs or tries at the most get the next token by the one before.
const MOST: &str = "3";
const PATIENCE: Duration = Duration::from_secs(1);

const KEEP: &str = "
redis.call('HSET', KEYS[1], 'v', ARGV[1], 'n', 0)
redis.call('EXPIRE', KEYS[1], ARGV[2])
return 1
";

const SPEND: &str = "
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
local n = redis.call('HINCRBY', KEYS[1], 'n', 1)
local cap = tonumber(ARGV[1])
if n >= cap then redis.call('DEL', KEYS[1]) end
if n > cap then return 0 end
return 1
";

#[derive(Debug, PartialEq, Eq)]
pub struct Next {
    pub token: String,
    /// Where the request came from that made it.
    pub address: Option<String>,
}

fn name(app: &App, before: &str) -> String {
    format!("zekktris:refreshreplay:{}", app.tokens.kept(before))
}

fn key(before: &str) -> Key {
    Key::new(&Sha256::new().chain_update("zekktris.refresh-replay.v1").chain_update(before).finalize().into())
}

/// What a device calls itself, for what is opened only by the same.
fn called(device: &Device) -> [u8; 32] {
    Sha256::digest(device.agent.as_deref().unwrap_or_default()).into()
}

pub(super) fn sealed(before: &str, next: &str, device: &Device) -> String {
    let both = serde_json::to_string(&(next, &device.address)).expect("two texts");
    let Sealed { nonce, tag, text } = key(before).seal(&both, &called(device));
    STANDARD.encode([&nonce[..], &tag, &text].concat())
}

fn opened(before: &str, kept: &str, device: &Device) -> Option<Next> {
    let kept = STANDARD.decode(kept).ok()?;
    let (nonce, kept) = kept.split_first_chunk()?;
    let (tag, text) = kept.split_first_chunk()?;
    let both = key(before).open(&Sealed { nonce: *nonce, tag: *tag, text: text.to_vec() }, &called(device))?;
    let (token, address) = serde_json::from_str(&both).ok()?;
    Some(Next { token, address })
}

/// Without Redis it isn't kept, and an answer that is lost signs a device out.
pub async fn keep(app: &App, before: &str, next: &str, device: &Device) {
    let (name, kept, seconds) = (name(app, before), sealed(before, next, device), SECONDS.to_string());
    app.redis.ask(&["EVAL", KEEP, "1", &name, &kept, &seconds], PATIENCE).await.ok();
}

/// Only what could be opened counts as one of the three times: nobody else can
/// use them up.
pub async fn find(app: &App, before: &str, device: &Device) -> Option<Next> {
    let name = name(app, before);
    let kept = app.redis.ask(&["HGET", &name, "v"], PATIENCE).await.ok()?.text()?;
    let next = opened(before, &kept, device)?;
    changing();
    let spent = app.redis.ask(&["EVAL", SPEND, "1", &name, MOST], PATIENCE).await.ok()?;
    (spent.int() == Some(1)).then_some(next)
}

// ── More often than answers get lost ────────────────────────────────────────

const NOTE: &str = "
local cap = tonumber(ARGV[3])
if redis.call('SCARD', KEYS[1]) >= cap then return cap end
redis.call('SADD', KEYS[1], ARGV[1])
if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
return redis.call('SCARD', KEYS[1])
";
const HOURS: u32 = 6;
/// So many different answers of one session, and somebody should have a look.
const SUSPICIOUS: i64 = 5;

/// What whoever runs this server is told, the one time that a session has lost
/// so many.
pub async fn suspicion(app: &App, session: Id, before: &str, device: &Device) -> Option<String> {
    let (name, seconds) = (format!("zekktris:refreshreplaycount:{session}"), (HOURS * 60 * 60).to_string());
    let count = app.redis.ask(&["EVAL", NOTE, "1", &name, &app.tokens.kept(before)[..16], &seconds, "64"], PATIENCE).await.ok()?.int()?;
    (count == SUSPICIOUS).then(|| {
        format!(
            "Refresh-token replay recovery repeated for one session: {count} separate rotations recovered within {HOURS}h (session {session}, UA hash {}). \
             A lost rotation response is a one-off; repeating it across rotations is how a cloned refresh cookie with a matching User-Agent stays on the chain, \
             and the per-rotation cap cannot see it. Either this client's network is badly broken or the session is being ridden — review it, \
             and sign the session out to settle it.",
            &hex::of(&called(device))[..12]
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn device(agent: Option<&str>, address: Option<&str>) -> Device {
        Device { agent: agent.map(str::to_owned), address: address.map(str::to_owned) }
    }

    /// Made by Node, as `rememberRotatedToken` does it: for a browser with an é in
    /// its name at an address, and for something that says nothing about itself.
    #[test]
    fn opens_what_node_has_kept() {
        let (before, next) = (format!("{}0", "A".repeat(42)), format!("{}1", "B".repeat(42)));
        let browser = device(Some("Mozilla/5.0 (é)"), Some("198.51.100.1"));
        let kept = "AAECAwQFBgcICQoLxjDSI/p6cgruRRzWzNQeCLMQcPWm6KX0n5yOIZf0kvnm0GZB7ZwGnObKAWV3PMZdKVg2Xw3VkimskzJ05Ap12pyNpQlDzxWpGG8XFKQ=";
        assert_eq!(opened(&before, kept, &browser), Some(Next { token: next.clone(), address: Some("203.0.113.7".into()) }));
        let silent = "AAECAwQFBgcICQoLtbkpaLRb9RMQ8TUYUhhEp7MQcPWm6KX0n5yOIZf0kvnm0GZB7ZwGnObKAWV3PMZdKVg2Xw3VkimskzJ05Ap1ltvR+no=";
        assert_eq!(opened(&before, silent, &device(None, None)), Some(Next { token: next.clone(), address: None }));
        // Not by another browser, nor with another token.
        assert_eq!(opened(&before, kept, &device(Some("Mozilla/5.0 (e)"), None)), None);
        assert_eq!(opened(&next, kept, &browser), None);
        for broken in ["", "AAAA", &kept[..40], &kept[1..], "é"] {
            assert_eq!(opened(&before, broken, &browser), None, "{broken}");
        }
    }

    #[test]
    fn opens_what_it_has_kept_itself() {
        let here = device(Some("é"), Some("::1"));
        let kept = sealed("before", "next", &here);
        assert_eq!(opened("before", &kept, &here), Some(Next { token: "next".into(), address: Some("::1".into()) }));
        assert_eq!(opened("before", &sealed("before", "next", &device(None, None)), &device(Some(""), None)), Some(Next { token: "next".into(), address: None }));
        assert_ne!(sealed("before", "next", &here), kept);
    }
}
