//! Switching the second factor on and off (apps/api/src/services/twoFactor.ts).
//!
//! First there is only a secret, which goes to an authenticator. It counts once
//! somebody has shown a code of it: whoever has scanned it wrongly isn't locked
//! out. With that they get ten codes to write down.

use crate::refusal::{Refusal, bad_request, conflict, not_found};
use crate::request::{Answer, Cx, just_ok, ok};
use crate::second_factor::{self, STEP, kept, letters, opened, step_of, use_up};
use crate::{badges, step_up};
use serde::Serialize;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::{js, random, row};

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Standing { enabled: bool, verified_at: Option<Millis>, recovery_remaining: i64 }
}

const STANDING: Query = Query {
    name: "how a second factor stands",
    sql: "
SELECT totp_enabled AS enabled, totp_verified_at AS verified_at,
  (SELECT count(*) FROM user_recovery_codes WHERE totp_enabled AND user_id = $1 AND used_at IS NULL) AS recovery_remaining
FROM users WHERE id = $1",
};

pub async fn stands(cx: &Cx, me: Id) -> Answer {
    let standing: Option<Standing> = cx.db.one(&STANDING, [(&me, Type::INT8)]).await?;
    ok(&standing.ok_or_else(|| not_found("User"))?)
}

fn is_on() -> Refusal {
    conflict("Two-factor authentication is already enabled")
}

row! {
    struct Begun { username: String, begun: bool }
}

/// Asked and written in one step. A new secret under a factor that has just been
/// switched on would lock its owner out.
const BEGIN: Query = Query {
    name: "begin a second factor",
    sql: "
WITH begun AS (UPDATE users SET totp_secret = $2 WHERE id = $1 AND NOT totp_enabled RETURNING 1)
SELECT username, EXISTS (SELECT FROM begun) AS begun FROM users WHERE id = $1",
};

pub async fn begin(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Shown {
        secret: String,
        otpauth_uri: String,
    }
    let secret = letters(&random::bytes::<20>());
    let begun: Option<Begun> = cx.db.one(&BEGIN, [(&me as _, Type::INT8), (&cx.sealed.seal(&secret), Type::TEXT)]).await?;
    let Begun { username, begun } = begun.ok_or_else(|| not_found("User"))?;
    if !begun {
        return Err(is_on());
    }
    let otpauth_uri = address(&username, &secret);
    ok(&Shown { secret, otpauth_uri })
}

/// What stands in the picture that an authenticator scans.
fn address(name: &str, secret: &str) -> String {
    let account = js::encode_component(&format!("Zekktris:{name}"));
    format!("otpauth://totp/{account}?secret={secret}&issuer=Zekktris&algorithm=SHA1&digits=6&period={STEP}")
}

row! {
    struct Held { totp_secret: Option<String>, totp_enabled: bool }
}

/// Until all is written. Otherwise a secret that nobody has shown a code of
/// could be switched on, or two get codes to write down and one of them for
/// nothing.
const HOLD: Query = Query { name: "hold a second factor", sql: "SELECT totp_secret, totp_enabled FROM users WHERE id = $1 FOR UPDATE" };
const FORGET_WRITTEN: Query = Query { name: "forget written codes", sql: "DELETE FROM user_recovery_codes WHERE user_id = $1" };
const KEEP_WRITTEN: Query =
    Query { name: "keep written codes", sql: "INSERT INTO user_recovery_codes (user_id, code_hash) SELECT $1, * FROM unnest($2::text[])" };
/// The code that was shown for it is used up by that.
const SWITCH_ON: Query = Query {
    name: "switch a second factor on",
    sql: "UPDATE users SET totp_enabled = true, totp_verified_at = $2, totp_last_step = $3 WHERE id = $1",
};

/// The password as well, or somebody at a device left open could put in a factor
/// of their own and lock the owner out.
pub async fn confirm(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Shown {
        recovery_codes: Vec<String>,
    }
    let mut body = cx.body().await?;
    let (code, password) = (body.text("code", 1..=32), body.text("currentPassword", 1..=1024));
    body.done()?;
    step_up::password_of(cx, me, &password).await?;
    let recovery_codes: Vec<String> = (0..10).map(|_| to_write_down()).collect();
    let sealed: Vec<String> = recovery_codes.iter().map(|code| cx.sealed.seal(&kept(code))).collect();

    let tx = cx.db.begin().await?;
    let held: Option<Held> = tx.one(&HOLD, [(&me, Type::INT8)]).await?;
    let Held { totp_secret, totp_enabled } = held.ok_or_else(|| not_found("User"))?;
    if totp_enabled {
        return Err(is_on());
    }
    let secret = totp_secret.filter(|secret| !secret.is_empty()).ok_or_else(|| bad_request("No enrollment in progress; call begin first"))?;
    let now = Millis::now();
    let step = step_of(&opened(cx, &secret)?, &code, now)?.ok_or_else(|| bad_request("Invalid code"))?;
    tx.run(&FORGET_WRITTEN, [(&me, Type::INT8)]).await?;
    tx.run(&KEEP_WRITTEN, [(&me as _, Type::INT8), (&sealed, Type::TEXT_ARRAY)]).await?;
    tx.run(&SWITCH_ON, [(&me as _, Type::INT8), (&now, Type::TIMESTAMPTZ), (&step, Type::INT8)]).await?;
    tx.commit().await?;
    badges::look_over(cx.app(), me);
    ok(&Shown { recovery_codes })
}

/// In groups of four.
fn to_write_down() -> String {
    let code = letters(&random::bytes::<10>());
    [&code[..4], &code[4..8], &code[8..12], &code[12..]].join("-")
}

const SWITCH_OFF: Query = Query {
    name: "switch a second factor off",
    sql: "UPDATE users SET totp_enabled = false, totp_secret = NULL, totp_verified_at = NULL WHERE id = $1",
};

/// A code instead of the password, which somebody else may know: this is what
/// keeps them out.
pub async fn disable(cx: &Cx, me: Id) -> Answer {
    let mut body = cx.body().await?;
    let code = body.text("code", 1..=32);
    body.done()?;
    step_up::count(cx, me).await?;
    let secret = second_factor::of(cx, me).await?.ok_or_else(|| bad_request("Two-factor authentication is not enabled"))?;
    if !use_up(cx, me, &secret, &code).await? {
        return Err(bad_request("Invalid code"));
    }
    let tx = cx.db.begin().await?;
    tx.run(&SWITCH_OFF, [(&me, Type::INT8)]).await?;
    tx.run(&FORGET_WRITTEN, [(&me, Type::INT8)]).await?;
    tx.commit().await?;
    just_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::second_factor::shown_now;
    use crate::somebody::{gone, somebody, there_is};
    use serde_json::{Value, json};
    use zk_app::scene::Scene;

    /// Made by Node: `buildOtpAuthUri`.
    #[test]
    fn an_authenticator_can_read_the_address() {
        for (name, account) in [("nick", "nick"), ("jö.n's_1 +&=/~!*()@", "j%C3%B6.n's_1%20%2B%26%3D%2F~!*()%40")] {
            let nodes = format!("otpauth://totp/Zekktris%3A{account}?secret=ABC234&issuer=Zekktris&algorithm=SHA1&digits=6&period=30");
            assert_eq!(address(name, "ABC234"), nodes);
        }
    }

    const SECRET: &str = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
    const ME: Id = Id(7212);

    /// Somebody who has begun.
    async fn begun() -> Option<Scene> {
        Scene::with(&[gone!(7212)], &[somebody!(7212), "UPDATE users SET totp_secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP' WHERE id = 7212"]).await
    }

    fn confirmation(scene: &Scene) -> Cx {
        scene.asked(&[], &json!({ "code": shown_now(SECRET), "currentPassword": "correct horse" }))
    }

    #[tokio::test]
    async fn of_two_that_confirm_at_once_one_gets_codes_and_they_are_good() {
        let Some(scene) = begun().await else { return };
        let (one, two) = (confirmation(&scene), confirmation(&scene));
        let both = async { tokio::join!(confirm(&one, ME), confirm(&two, ME)) };
        let (one, two) = scene.meanwhile(&["SELECT 1 FROM users WHERE id = 7212 FOR UPDATE"], both).await;
        let (given, refused) = if one.is_ok() { (one, two) } else { (two, one) };
        assert_eq!(refused.map(|reply| reply.body), Err(is_on()));
        let given: Value = serde_json::from_str(&given.unwrap().body).unwrap();
        let codes = given["recoveryCodes"].as_array().unwrap();
        assert_eq!(codes.len(), 10);
        for code in codes {
            assert!(use_up(&scene.app, ME, SECRET, code.as_str().unwrap()).await.unwrap(), "{code}");
        }
        scene.ends().await;
    }

    #[tokio::test]
    async fn a_secret_that_nobody_has_shown_a_code_of_is_not_switched_on() {
        for (changed, why) in [
            ("UPDATE users SET totp_secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' WHERE id = 7212", "Invalid code"),
            ("UPDATE users SET totp_secret = NULL WHERE id = 7212", "No enrollment in progress; call begin first"),
        ] {
            let Some(scene) = begun().await else { return };
            let told = scene.meanwhile(&[changed], confirm(&confirmation(&scene), ME)).await;
            assert_eq!(told.map(|reply| reply.body), Err(bad_request(why)));
            assert!(there_is(&scene, "SELECT 1 FROM users WHERE id = 7212 AND NOT totp_enabled").await);
            assert!(!there_is(&scene, "SELECT 1 FROM user_recovery_codes WHERE user_id = 7212").await);
            scene.ends().await;
        }
    }

    #[tokio::test]
    async fn one_that_is_switched_on_in_this_moment_keeps_its_secret() {
        let Some(scene) = begun().await else { return };
        let told = scene.meanwhile(&["UPDATE users SET totp_enabled = true WHERE id = 7212"], begin(&scene.asked(&[], &json!({})), ME)).await;
        assert_eq!(told.map(|reply| reply.body), Err(is_on()));
        assert!(there_is(&scene, "SELECT 1 FROM users WHERE id = 7212 AND totp_secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'").await);
        scene.ends().await;
    }
}
