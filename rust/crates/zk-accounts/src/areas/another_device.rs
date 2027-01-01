//! Signing in with the help of a device that is signed in already
//! (apps/api/src/routes/auth.ts).
//!
//! In older apps that one shows a code, which is typed in on the new one.
//! Whoever sees the code can use it. So today it is the other way round: the
//! new device shows a code and asks, and on the old one somebody is told what
//! asks and from where, and says yes or no. The code that is shown is good for
//! nothing else than that. With another one, which it shows nobody, the new
//! device comes for the answer.
//!
//! Nobody is asked for a second factor. They have shown it on the old device.

mod asker;
mod requests;

use crate::device::Device;
use crate::myself::Me;
use crate::quick_login;
use crate::refusal::{Refusal, bad_request, conflict, not_found, too_often};
use crate::request::{Answer, Cx, just_ok, ok};
use crate::routes::{Route, routes};
use crate::rules::trimmed;
use crate::sign_ins::{self, SignedIn, count_address, known, only_if_live};
use crate::signin::{SignIn, anyone, is_live, person, sign_in};
use crate::tokens::Access;
use asker::{Asker, same_network};
use requests::{Decided, Fetched, Request};
use serde::Serialize;
use std::time::Duration;
use zk_core::db::Millis;
use zk_core::id::Id;
use zk_core::js;
use zk_core::limits::Limit;

pub static ROUTES: &[Route] = routes![
    POST "/api/v1/auth/quick-login/create" => sign_in(show_code),
    POST "/api/v1/auth/quick-login/cancel" => person(forget_code),
    POST "/api/v1/auth/quick-login/redeem" => anyone(by_code),
    POST "/api/v1/auth/device-login/start" => anyone(ask),
    POST "/api/v1/auth/device-login/poll" => anyone(fetch),
    POST "/api/v1/auth/device-login/lookup" => person(look),
    POST "/api/v1/auth/device-login/approve" => sign_in(approve),
    POST "/api/v1/auth/device-login/deny" => person(deny),
];

const MINUTE: Duration = Duration::from_secs(60);
const QUARTER: Duration = Duration::from_secs(15 * 60);

// ── A code that is typed in on the new device ───────────────────────────────

const CODES: Limit = Limit { name: "quicklogin-create", most: 15, within: MINUTE };
const TRIES: Limit = Limit { name: "quicklogin-redeem-ip", most: 15, within: QUARTER };

/// It never gets into the log: for a minute and a half it is as good as their
/// password.
async fn show_code(cx: &Cx, me: SignIn) -> Answer {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Shown {
        code: String,
        expires_in: u32,
    }
    CODES.count(&cx.redis, &me.who.to_string()).await.map_err(too_often)?;
    only_if_live(cx, &me).await?;
    let code = quick_login::create(&cx.redis, &me).await?;
    ok(&Shown { code, expires_in: quick_login::SECONDS })
}

async fn forget_code(cx: &Cx, me: Id) -> Answer {
    quick_login::cancel(&cx.redis, me).await?;
    just_ok()
}

async fn by_code(cx: &Cx, (): ()) -> Answer {
    let mut body = cx.body().await?;
    let typed = body.must("code", trimmed(1..=64));
    body.done()?;
    count_address(cx, &TRIES).await?;
    let wrong = || bad_request("That code is invalid or has expired.");
    // It is shown in groups.
    let code: String = typed.chars().filter(|c| !js::is_space(*c)).collect();
    let (who, by) = quick_login::use_up(&cx.redis, &code).await?.ok_or_else(wrong)?;
    let (me, access) = let_in(cx, who, by, wrong).await?;
    log!(Info, "quick-login redeemed", userId = me.id);
    ok(&SignedIn { user: &me, access })
}

// ── The new device asks ─────────────────────────────────────────────────────

const REQUESTS: Limit = Limit { name: "devicelogin-start-ip", most: 10, within: QUARTER };
/// One device comes sixty times before its request is over, and there can be
/// many behind one address. The code it comes with nobody can guess.
const FETCHES: Limit = Limit { name: "devicelogin-poll-ip", most: 600, within: QUARTER };

/// Neither of the two codes gets into the log.
async fn ask(cx: &Cx, (): ()) -> Answer {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Asked {
        user_code: String,
        device_code: String,
        expires_in: i64,
        interval: i64,
    }
    let mut body = cx.body().await?;
    let name = body.maybe_text("deviceName", 0..=64);
    body.done()?;
    count_address(cx, &REQUESTS).await?;
    let (user_code, device_code) = requests::ask(&cx.redis, Asker::of(name.as_deref(), &cx.head.headers)).await?;
    ok(&Asked { user_code: shown(&user_code), device_code, expires_in: requests::SECONDS, interval: requests::INTERVAL })
}

/// Nothing yet, no, and too late are all fine: the device just goes on asking,
/// or stops. A code that never was sounds like one that is over.
async fn fetch(cx: &Cx, (): ()) -> Answer {
    #[derive(Serialize)]
    struct Approved<'a> {
        status: &'static str,
        #[serde(flatten)]
        signed_in: SignedIn<'a>,
    }
    let mut body = cx.body().await?;
    let secret = body.must("deviceCode", trimmed(16..=256));
    body.done()?;
    count_address(cx, &FETCHES).await?;
    let (who, by) = match requests::fetch(&cx.redis, &secret).await? {
        Fetched::Approved { who, by } => (who, by),
        Fetched::Not(yet) => return ok(&yet),
    };
    let (me, access) = let_in(cx, who, by, || bad_request("That request is no longer valid.")).await?;
    log!(Info, "device-login approved session issued", userId = me.id);
    ok(&Approved { status: "approved", signed_in: SignedIn { user: &me, access } })
}

// ── It is let in ────────────────────────────────────────────────────────────

/// By somebody in the session `by`. Their code or their yes has been used up:
/// there is no second try, whatever is wrong.
async fn let_in(cx: &Cx, who: Id, by: Option<Id>, over: impl Fn() -> Refusal) -> Result<(Me, Access), Refusal> {
    let (me, password_hash) = known(cx, who).await?.ok_or_else(&over)?;
    // Whoever has ended that session since then doesn't want what it lets in.
    if let Some(id) = by
        && !is_live(&cx.db.connection().await?, &SignIn { who, id }).await?
    {
        return Err(over());
    }
    let access = sign_ins::sign_in_by(cx, me.id, &password_hash, by).await?;
    Ok((me, access))
}

// ── The old one answers ─────────────────────────────────────────────────────

/// The code that is shown is short, and this tells whether there is one.
const LOOKS: Limit = Limit { name: "devicelogin-lookup-user", most: 20, within: MINUTE };
const ANSWERS: Limit = Limit { name: "devicelogin-decide-user", most: 20, within: MINUTE };

/// `ABCD-EFGH`
fn shown(code: &str) -> String {
    match code.split_at_checked(4) {
        Some((start, end)) if code.len() == 8 => format!("{start}-{end}"),
        _ => code.to_owned(),
    }
}

/// However it is typed. Some letters are never used, for they look like digits.
fn meant(typed: &str) -> String {
    let known = |c| match c {
        'O' => Some('0'),
        'I' | 'L' => Some('1'),
        '0'..='9' | 'A'..='Z' => Some(c),
        _ => None,
    };
    typed.to_uppercase().chars().filter_map(known).collect()
}

async fn code_in(cx: &Cx) -> Result<String, Refusal> {
    let mut body = cx.body().await?;
    let typed = body.must("userCode", trimmed(1..=32));
    body.done()?;
    Ok(meant(&typed))
}

/// Somebody may have been sent the code by a thief, whose device is the one
/// that asks. All that keeps them from saying yes is what they read here.
async fn look(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Look<'a> {
        user_code: String,
        expires_in: i64,
        device: Asks<'a>,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Asks<'a> {
        // What it says itself. A thief says what he likes.
        declared_name: &'a Option<String>,
        user_agent: &'a Option<String>,
        platform: &'a str,
        locale: &'a Option<String>,
        // What we have seen.
        ip_address: &'a Option<String>,
        same_network: bool,
        requested_at: Millis,
        /// The apps have room for one. We don't know any.
        approx_location: Option<&'a str>,
    }
    let code = code_in(cx).await?;
    LOOKS.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    let Request { user_code, asker, created_at, expires_at } = requests::find(&cx.redis, &code).await?.ok_or_else(|| not_found("Login request"))?;
    let here = Device::of(&cx.head.headers).address;
    let device = Asks {
        declared_name: &asker.declared_name,
        user_agent: &asker.user_agent,
        platform: &asker.platform,
        locale: &asker.locale,
        ip_address: &asker.ip_address,
        same_network: asker.ip_address.as_deref().zip(here.as_deref()).is_some_and(|(there, here)| same_network(there, here)),
        requested_at: Millis(created_at),
        approx_location: None,
    };
    ok(&Look { user_code: shown(&user_code), expires_in: requests::seconds_until(expires_at), device })
}

/// Whoever is first decides, and only once.
async fn decide(cx: &Cx, code: &str, approved_by: Option<&SignIn>) -> Result<Request, Refusal> {
    match requests::decide(&cx.redis, code, approved_by).await? {
        Decided::Now(request) => Ok(request),
        Decided::Before => Err(conflict("That request has already been answered.")),
        Decided::NotThere => Err(not_found("Login request")),
    }
}

async fn approve(cx: &Cx, me: SignIn) -> Answer {
    let code = code_in(cx).await?;
    ANSWERS.count(&cx.redis, &me.who.to_string()).await.map_err(too_often)?;
    only_if_live(cx, &me).await?;
    let Request { asker, .. } = decide(cx, &code, Some(&me)).await?;
    log!(Info, "device-login approved", userId = me.who, platform = asker.platform);
    just_ok()
}

async fn deny(cx: &Cx, me: Id) -> Answer {
    let code = code_in(cx).await?;
    ANSWERS.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    decide(cx, &code, None).await?;
    just_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::somebody::{gone, somebody, there_is};
    use zk_app::scene::Scene;

    /// It was live when we asked, and the password stays the same.
    #[tokio::test]
    async fn whoever_is_let_in_by_a_session_that_ends_in_this_moment_does_not_get_in() {
        const BY: &str = "INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at) VALUES (7214, 7214, '7214', now() + interval '1 day')";
        for (happens, gets_in) in [("UPDATE sessions SET revoked_at = now() WHERE id = 7214", false), ("UPDATE sessions SET last_used_at = now() WHERE id = 7214", true)] {
            let Some(scene) = Scene::with(&[gone!(7214)], &[somebody!(7214), BY]).await else { return };
            let cx = scene.asked(&[], &serde_json::Value::Null);
            let told = scene.meanwhile(&["SELECT 1 FROM users WHERE id = 7214 FOR UPDATE", happens], let_in(&cx, Id(7214), Some(Id(7214)), || not_found("Session"))).await;
            assert_eq!((told.is_ok(), cx.cookie().is_some()), (gets_in, gets_in), "{happens}");
            assert_eq!(there_is(&scene, "SELECT 1 FROM sessions WHERE user_id = 7214 AND id <> 7214 AND revoked_at IS NULL").await, gets_in, "{happens}");
            scene.ends().await;
        }
    }

    /// Asked of `normalizeUserCode` and `formatUserCode`.
    #[test]
    fn a_code_is_read_however_it_is_typed() {
        for (typed, code, as_shown) in [
            ("abcd-efgh", "ABCDEFGH", "ABCD-EFGH"),
            (" ab01 ssff\n", "AB01SSFF", "AB01-SSFF"),
            ("abo\u{131}\u{df}\u{fb00}", "AB01SSFF", "AB01-SSFF"),
            ("oOiIlL", "001111", "001111"),
            ("uuuu", "UUUU", "UUUU"),
            ("é", "", ""),
            ("\u{ff11}\u{ff12}", "", ""),
        ] {
            assert_eq!((meant(typed).as_str(), shown(&meant(typed)).as_str()), (code, as_shown), "{typed}");
        }
    }
}
