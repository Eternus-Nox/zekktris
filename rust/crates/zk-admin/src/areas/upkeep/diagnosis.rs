//! Whether there can be calls (apps/api/src/services/livekitDiagnostic.ts). What goes
//! wrong most often on somebody's own server is LiveKit: another address, another key,
//! and then calls just don't begin. So this goes through it and says what to do.

use crate::request::{Answer, Cx, ok_with};
use crate::staff::Staff;
use serde::Serialize;
use std::time::Duration;
use zk_app::app::App;
use zk_app::livekit::{Failed, ForUs, Room};
use zk_app::outside::Why;
use zk_core::db::Millis;
use zk_core::js::cut16;
use zk_core::time::unix_ms;

const PATIENCE: Duration = Duration::from_secs(5);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Diagnosis<'a> {
    configured: bool,
    /// As far as that can be seen from here.
    ok: bool,
    ws_url: Option<&'a str>,
    http_url: Option<&'a str>,
    checks: Vec<Check>,
    generated_at: Millis,
}

#[derive(Serialize)]
struct Check {
    id: &'static str,
    label: &'static str,
    status: &'static str,
    detail: String,
}

fn check(id: &'static str, label: &'static str, status: &'static str, detail: impl Into<String>) -> Check {
    Check { id, label, status, detail: detail.into() }
}

pub async fn diagnose(cx: &Cx, _: Staff) -> Answer {
    // LiveKit gets as long as we do, and Node would only ask it once more.
    cx.stays_ours();
    let setup = &cx.calls;
    let mut checks = vec![match setup.has_key {
        true => check("credentials", "API key & secret configured", "pass", "LIVEKIT_API_KEY and LIVEKIT_API_SECRET are set."),
        false => check("credentials", "API key & secret configured", "warn", NO_KEY),
    }];
    if setup.has_key {
        checks.push(match &setup.for_apps {
            Some(address) => check("ws_url", "Browser signaling URL", "pass", format!("Clients connect to {address}.")),
            None => check("ws_url", "Browser signaling URL", "fail", NO_ADDRESS_FOR_APPS),
        });
        // Any secret will do for that.
        checks.push(check("token", "Mint join token", "pass", "Signed a join token successfully."));
        let (status, detail) = match reached(cx, setup.for_us.as_ref()).await {
            Ok(detail) => ("pass", detail),
            Err(why) => ("fail", why),
        };
        checks.push(check("server", "Reach LiveKit signaling + auth", status, detail));
        checks.push(check("media_path", "Media ports (cannot be tested server-side)", "warn", MEDIA_PATH));
    }
    let diagnosis = Diagnosis {
        configured: setup.has_key,
        ok: setup.has_key && checks.iter().all(|check| check.status != "fail"),
        ws_url: setup.for_apps.as_deref(),
        http_url: setup.for_us.as_ref().and_then(|us| us.address.as_deref()),
        checks,
        generated_at: Millis(unix_ms() as i64),
    };
    ok_with("diagnostic", &diagnosis)
}

const NO_KEY: &str = "Not set — voice runs in presence-only mode (you can see who is in a channel, but there is no audio/video). Set LIVEKIT_API_KEY / LIVEKIT_API_SECRET to enable calls.";
const NO_ADDRESS_FOR_APPS: &str = "Could not derive a client WebSocket URL — set LIVEKIT_WS_URL, or PUBLIC_URL (so the bundled SFU is reached at /livekit).";
/// What people say and show goes straight to LiveKit, and from in here nobody can see
/// whether it gets there. That is what fails most often when all the rest is right.
const MEDIA_PATH: &str = "Verify manually: UDP 7882 (media) and TCP 7881 (fallback) must be reachable from clients — open them in the host firewall and, behind NAT, forward both on the router. If remote users see \"negotiation timed out\" or connect with no audio, the SFU is likely advertising an unroutable/private IP: either let it STUN-discover the public IP (LIVEKIT_USE_EXTERNAL_IP=true, the default) or pin one via LIVEKIT_HOST with LIVEKIT_USE_EXTERNAL_IP=false. A quick end-to-end test is joining a voice channel from a phone on cellular (off the LAN).";

async fn reached(app: &App, us: Option<&ForUs>) -> Result<String, String> {
    let us = us.ok_or("No server URL — set LIVEKIT_HTTP_URL (or LIVEKIT_WS_URL) so the API can reach the SFU control API.")?;
    let (at, rooms) = (address(us), rooms(app, us, PATIENCE).await?.len());
    let s = if rooms == 1 { "" } else { "s" };
    Ok(format!(
        "Reached LiveKit at {at}; credentials accepted ({rooms} active room{s}). Note: this verifies api→SFU signaling; browser↔SFU media still needs UDP 7882 reachable from clients."
    ))
}

pub fn address(us: &ForUs) -> &str {
    us.address.as_deref().unwrap_or("the configured LiveKit URL")
}

/// An error says what is wrong, and what to do.
pub async fn rooms(app: &App, us: &ForUs, patience: Duration) -> Result<Vec<Room>, String> {
    match (&app.livekit, us.problem) {
        (Some(livekit), None) => livekit.rooms(patience).await.map_err(|why| what_is_wrong(&why, us)),
        (_, problem) => Err(format!("Could not reach LiveKit at {}: {}", address(us), problem.unwrap_or("Invalid URL"))),
    }
}

pub fn what_is_wrong(why: &Failed, us: &ForUs) -> String {
    let at = address(us);
    let more = match why {
        Failed::Refused { status: status @ (401 | 403), .. } => {
            return format!("LiveKit rejected the credentials (HTTP {status}) — LIVEKIT_API_KEY / LIVEKIT_API_SECRET don't match the SFU's keys.");
        }
        Failed::Refused { status: 404, .. } => {
            return format!("LiveKit returned 404 for the control API at {at} — that host/port isn't serving the Twirp admin API. Point LIVEKIT_HTTP_URL at the SFU's HTTP port (no path).");
        }
        Failed::Refused { status, why, .. } => return format!("LiveKit returned HTTP {status} from {at}: {}", cut16(&without_passwords(why), 160)),
        Failed::NoAnswer(Why::Refused) => {
            return format!("Connection refused at {at} — the SFU isn't listening there. Check it's running and that LIVEKIT_HTTP_URL host/port are correct.");
        }
        Failed::NoAnswer(Why::NoAddress) => {
            return format!("Hostname in {at} does not resolve. Fix LIVEKIT_HTTP_URL (in Docker the api reaches the bundled SFU at host.docker.internal:7880).");
        }
        Failed::NoAnswer(Why::TooSlow) => {
            return format!("Timed out reaching {at}. The host/port may be wrong or a firewall is blocking the control connection.");
        }
        Failed::NoAnswer(Why::NotTrusted) => {
            return format!("TLS error reaching {at}. Use a valid cert, or point LIVEKIT_HTTP_URL at the plain-HTTP control port.");
        }
        // The rest in Node's words. An address that can be asked has only its port left to
        // be wrong.
        Failed::NoAnswer(Why::NotAllowed) => "fetch failed (bad port)".into(),
        Failed::NoAnswer(Why::Broken) => "fetch failed (other side closed)".into(),
        Failed::NoAnswer(Why::TooLong) => "LiveKit sent more than 16 MB".into(),
        other => other.to_string(),
    };
    format!("Could not reach LiveKit at {at}: {more}")
}

/// LiveKit may say which of its own servers it can't reach, with all that is in the
/// address: `redis://:secret@…`.
fn without_passwords(text: &str) -> String {
    let mut parts = text.split("://");
    let mut clean = parts.next().unwrap_or_default().to_owned();
    for part in parts {
        let scheme = clean.rsplit(|c: char| !(c.is_ascii_alphanumeric() || "+.-".contains(c))).next().unwrap_or_default();
        let is_address = scheme.contains(|c: char| c.is_ascii_alphabetic());
        let secret = part.find(|c: char| c.is_whitespace() || "/@".contains(c)).filter(|at| is_address && part[*at..].starts_with('@'));
        clean.push_str("://");
        clean.push_str(&part[secret.map_or(0, |at| at + 1)..]);
    }
    clean
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn says_no_passwords() {
        for (said, shown) in [
            ("redis://:a@b:1 is gone", "redis://b:1 is gone"),
            ("(HTTPS://a:b@c/d@e) x://f x://g@h", "(HTTPS://c/d@e) x://f x://h"),
            ("a+1.b-2://c@d 1://e@f ://g@h", "a+1.b-2://d 1://e@f ://g@h"),
            ("x://a b@c é://d@e x://@", "x://a b@c é://d@e x://"),
            ("nothing", "nothing"),
        ] {
            assert_eq!(without_passwords(said), shown);
        }
    }

    #[test]
    fn says_what_to_do() {
        let us = ForUs { address: Some("http://livekit:7880".into()), problem: None };
        for (why, said) in [
            (Why::NoAddress, "Hostname in http://livekit:7880 does not resolve. "),
            (Why::Unreachable, "Could not reach LiveKit at http://livekit:7880: unreachable"),
        ] {
            let all = what_is_wrong(&Failed::NoAnswer(why), &us);
            assert!(all.starts_with(said), "{all}");
        }
        let nowhere = ForUs { address: None, problem: Some("Invalid URL") };
        assert_eq!(what_is_wrong(&Failed::NotLiveKit, &nowhere), "Could not reach LiveKit at the configured LiveKit URL: what answered there isn't LiveKit's API");
    }
}
