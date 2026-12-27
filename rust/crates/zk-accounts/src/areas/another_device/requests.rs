//! Devices that ask to be let in, and the answers that wait for them
//! (apps/api/src/auth/device-login-store.ts). Without Redis nobody is let in
//! this way.

use super::asker::Asker;
use crate::signin::SignIn;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use std::time::Duration;
use zk_core::db::{Millis, changing};
use zk_core::id::Id;
use zk_core::redis::{Failed, Redis, Reply};
use zk_core::{hex, random};

/// Long enough to look for one's phone.
pub const SECONDS: i64 = 300;
/// The device asks all the time, so an answer doesn't have to wait long.
const ANSWER_SECONDS: &str = "60";
/// How many seconds it is to wait before it asks again. Whoever doesn't is
/// told to wait longer each time.
pub const INTERVAL: i64 = 5;
const LONGEST_INTERVAL: i64 = 30;
const PATIENCE: Duration = Duration::from_secs(1);

/// No `I`, `L`, `O` or `U`.
const LETTERS: &str = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// What the code that is shown leads to: the name of all the others.
fn by_code(code: &str) -> String {
    format!("zekktris:devicelogin:uc:{code}")
}
fn request_of(device: &str) -> String {
    format!("zekktris:devicelogin:req:{device}")
}
fn answer_for(device: &str) -> String {
    format!("zekktris:devicelogin:term:{device}")
}
fn pace_of(device: &str) -> String {
    format!("zekktris:devicelogin:poll:{device}")
}

/// Whoever can read all of Redis doesn't find the secret of a device there.
fn kept(secret: &str) -> String {
    hex::of(&Sha256::digest(secret))
}

/// As it is kept, for Node as well.
#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub user_code: String,
    #[serde(flatten)]
    pub asker: Asker,
    pub created_at: i64,
    pub expires_at: i64,
}

pub fn seconds_until(at: i64) -> i64 {
    (at - Millis::now().0 + 999).div_euclid(1000).max(0)
}

/// The code that is shown, and the one that isn't.
pub async fn ask(redis: &Redis, asker: Asker) -> Result<(String, String), Failed> {
    let secret = URL_SAFE_NO_PAD.encode(random::bytes::<32>());
    let (device, seconds, created_at) = (kept(&secret), SECONDS.to_string(), Millis::now().0);
    for _ in 0..6 {
        let user_code = random::code(LETTERS, 8);
        // With the same code for two of them, somebody would see the one and
        // let in the other.
        let free = redis.ask(&["SET", &by_code(&user_code), &device, "EX", &seconds, "NX"], PATIENCE).await?;
        if free != Reply::Nil {
            let request = Request { user_code, asker, created_at, expires_at: created_at + SECONDS * 1000 };
            let text = serde_json::to_string(&request).expect("texts and numbers");
            redis.ask(&["SET", &request_of(&device), &text, "EX", &seconds], PATIENCE).await?;
            return Ok((request.user_code, secret));
        }
    }
    Err(Failed)
}

async fn read(redis: &Redis, device: &str) -> Result<Option<Request>, Failed> {
    let text = redis.ask(&["GET", &request_of(device)], PATIENCE).await?.text();
    let request: Option<Request> = text.and_then(|text| serde_json::from_str(&text).ok());
    Ok(request.filter(|request| request.expires_at > Millis::now().0))
}

pub async fn find(redis: &Redis, code: &str) -> Result<Option<Request>, Failed> {
    match redis.ask(&["GET", &by_code(code)], PATIENCE).await?.text() {
        Some(device) => read(redis, &device).await,
        None => Ok(None),
    }
}

// ── The answer ──────────────────────────────────────────────────────────────

/// Yes comes with whose it is, and with the session in which they said so:
/// `a:7:8`.
fn written(approved_by: Option<&SignIn>) -> String {
    approved_by.map_or_else(|| "d".into(), |me| format!("a:{}:{}", me.who, me.id))
}

/// Whatever can't be read is a no.
fn approval(answer: &str) -> Option<(Id, Option<Id>)> {
    let mut parts = answer.strip_prefix("a:")?.split(':');
    let who = Id::parse(parts.next()?)?;
    match parts.next() {
        None | Some("") => Some((who, None)),
        Some(session) => Some((who, Some(Id::parse(session)?))),
    }
}

pub enum Decided {
    Now(Request),
    /// Somebody was faster.
    Before,
    NotThere,
}

pub async fn decide(redis: &Redis, code: &str, approved_by: Option<&SignIn>) -> Result<Decided, Failed> {
    let Some(device) = redis.ask(&["GET", &by_code(code)], PATIENCE).await?.text() else { return Ok(Decided::NotThere) };
    let Some(request) = read(redis, &device).await? else {
        let answered = redis.ask(&["EXISTS", &answer_for(&device)], PATIENCE).await?.int() == Some(1);
        return Ok(if answered { Decided::Before } else { Decided::NotThere });
    };
    changing();
    let first = redis.ask(&["SET", &answer_for(&device), &written(approved_by), "EX", ANSWER_SECONDS, "NX"], PATIENCE).await?;
    if first == Reply::Nil {
        return Ok(Decided::Before);
    }
    redis.ask(&["DEL", &request_of(&device)], PATIENCE).await?;
    Ok(Decided::Now(request))
}

pub enum Fetched {
    /// By whom, and in which session.
    Approved { who: Id, by: Option<Id> },
    Not(NotYet),
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum NotYet {
    Pending { interval: i64 },
    SlowDown { interval: i64 },
    Denied,
    Expired,
}

/// When it may ask again, and how long it was told to wait:
/// `1797942752776:5`.
fn pace(text: &str) -> Option<(i64, i64)> {
    let (next, interval) = text.split_once(':')?;
    Some((next.parse().ok()?, interval.parse().ok()?))
}

/// An answer is given out once, however often the device has asked.
pub async fn fetch(redis: &Redis, secret: &str) -> Result<Fetched, Failed> {
    let device = kept(secret);
    changing();
    if let Some(answer) = redis.ask(&["GETDEL", &answer_for(&device)], PATIENCE).await?.text() {
        redis.ask(&["DEL", &pace_of(&device)], PATIENCE).await?;
        return Ok(approval(&answer).map_or(Fetched::Not(NotYet::Denied), |(who, by)| Fetched::Approved { who, by }));
    }
    let Some(request) = read(redis, &device).await? else { return Ok(Fetched::Not(NotYet::Expired)) };
    let before = redis.ask(&["GET", &pace_of(&device)], PATIENCE).await?.text();
    let (next, interval) = before.as_deref().and_then(pace).unwrap_or((0, INTERVAL));
    let now = Millis::now().0;
    let too_soon = now < next;
    let interval = if too_soon { (interval + INTERVAL).min(LONGEST_INTERVAL) } else { interval };
    let (pace, seconds) = (format!("{}:{interval}", now + interval * 1000), seconds_until(request.expires_at).max(1).to_string());
    redis.ask(&["SET", &pace_of(&device), &pace, "EX", &seconds], PATIENCE).await?;
    Ok(Fetched::Not(if too_soon { NotYet::SlowDown { interval } } else { NotYet::Pending { interval } }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `JSON.stringify` of a request in Node, with everything that is written in
    /// a way of its own, and with nothing.
    #[test]
    fn a_request_is_written_as_node_writes_it() {
        let known = |text: &str| Some(text.to_owned());
        for (text, asker) in [
            (
                concat!(
                    r#"{"userCode":"AB01CDEF","declaredName":"My \"Mac\"","userAgent":"é\\\t"#,
                    "\u{7f}\u{85}",
                    r#"","platform":"ios","ipAddress":"2001:db8::1","locale":"de-DE","createdAt":1797942752776,"expiresAt":1797943052776}"#
                ),
                Asker {
                    declared_name: known(r#"My "Mac""#),
                    user_agent: known("é\\\t\u{7f}\u{85}"),
                    platform: "ios".into(),
                    ip_address: known("2001:db8::1"),
                    locale: known("de-DE"),
                },
            ),
            (
                r#"{"userCode":"AB01CDEF","declaredName":null,"userAgent":null,"platform":"unknown","ipAddress":null,"locale":null,"createdAt":1797942752776,"expiresAt":1797943052776}"#,
                Asker { declared_name: None, user_agent: None, platform: "unknown".into(), ip_address: None, locale: None },
            ),
        ] {
            let request = Request { user_code: "AB01CDEF".into(), asker, created_at: 1_797_942_752_776, expires_at: 1_797_943_052_776 };
            assert_eq!(serde_json::to_string(&request).unwrap(), text);
            assert_eq!(serde_json::from_str::<Request>(text).unwrap(), request);
        }
    }

    /// `createHash('sha256').update('A'.repeat(43)).digest('hex')`
    #[test]
    fn a_device_is_kept_under_the_name_that_node_gives_it() {
        assert_eq!(kept(&"A".repeat(43)), "0f007385b6f9d4b7eeb2748605afe1a984a0a3bfa3f014d09e2a784ce9e5cd1a");
    }

    #[test]
    fn an_answer_is_read_as_it_is_written() {
        let me = SignIn { who: Id(7), id: Id(395_281_590_961_315_840) };
        assert_eq!((written(Some(&me)).as_str(), written(None).as_str()), ("a:7:395281590961315840", "d"));
        assert_eq!(approval(&written(Some(&me))), Some((me.who, Some(me.id))));
        // From before the session was a part of it.
        assert_eq!((approval("a:7"), approval("a:7:")), (Some((Id(7), None)), Some((Id(7), None))));
        for no in ["d", "", "a", "a:", "a::8", "a:x:8", "a:7:x", "7:8"] {
            assert_eq!(approval(no), None, "{no}");
        }
    }

    #[test]
    fn waits_as_long_as_it_was_told() {
        assert_eq!(pace("1797942752776:15"), Some((1_797_942_752_776, 15)));
        for broken in ["", ":", "x:5", "5", "5:x"] {
            assert_eq!(pace(broken), None, "{broken}");
        }
        let now = Millis::now().0;
        assert_eq!([now - 5000, now + 900, now + 1900].map(seconds_until), [0, 1, 2]);
    }
}
