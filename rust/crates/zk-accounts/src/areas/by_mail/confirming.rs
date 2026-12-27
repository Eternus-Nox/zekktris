//! That the address with which somebody has signed up is theirs.

use crate::addresses::{gets_no_mail, kept, mail_confirming, take_back, tell_the_old_one};
use crate::first_admin;
use crate::locks::hold_account;
use crate::refusal::{Refusal, bad_request, not_mailed, sign_in_to_verify, taken, too_often, unauthenticated, wrong_account};
use crate::request::{Answer, Cx, just_ok, ok, ok_with};
use crate::rules::{new_mail, trimmed};
use crate::sign_ins::count_address;
use crate::step_up;
use serde::Serialize;
use std::time::Duration;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::row;

const HOUR: Duration = Duration::from_secs(60 * 60);

/// Whether an app lets people wait for a mail. Where none can be sent, it would
/// lock everybody out.
pub async fn is_needed(cx: &Cx, (): ()) -> Answer {
    ok_with("required", &cx.mails.is_some())
}

// ── With the link ───────────────────────────────────────────────────────────

const OPENED: Limit = Limit { name: "verify-email-ip", most: 50, within: HOUR };

const WHOSE: Query = Query {
    name: "whose link confirms an address",
    sql: "SELECT user_id AS id FROM email_verifications WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2",
};
const USE_UP: Query = Query {
    name: "use a link that confirms an address",
    sql: "UPDATE email_verifications SET used_at = $3 WHERE token_hash = $1 AND user_id = $2 AND used_at IS NULL AND expires_at > $3 RETURNING 1",
};
const CONFIRM: Query = Query { name: "confirm an address", sql: "UPDATE users SET email_verified = true, email_proven_at = $2 WHERE id = $1" };

/// Only for whoever is signed in to the account that the link was sent for.
/// Anybody can sign up with an address that isn't theirs, and have a link sent
/// there. If its owner's click alone confirmed it, the account wouldn't be the
/// owner's when they set a new password (forgotten.rs), and the other one would
/// keep a way in. Whoever isn't the right one doesn't use it up.
pub async fn confirm(cx: &Cx, me: Option<Id>) -> Answer {
    let mut body = cx.body().await?;
    let token = body.text("token", 1..=512);
    body.done()?;
    count_address(cx, &OPENED).await?;
    let me = me.ok_or_else(sign_in_to_verify)?;
    let is_no_good = || bad_request("This verification link is invalid or has expired");
    let (token, now) = (kept(&token), Millis::now());
    let tx = cx.db.begin().await?;
    let whose: Option<Id> = tx.one(&WHOSE, [(&token as _, Type::TEXT), (&now, Type::TIMESTAMPTZ)]).await?;
    if whose.ok_or_else(is_no_good)? != me {
        return Err(wrong_account());
    }
    hold_account(&tx, me).await?;
    if !tx.any(&USE_UP, [(&token as _, Type::TEXT), (&me, Type::INT8), (&now, Type::TIMESTAMPTZ)]).await? {
        return Err(is_no_good());
    }
    tx.run(&CONFIRM, [(&me as _, Type::INT8), (&now, Type::TIMESTAMPTZ)]).await?;
    tx.commit().await?;
    first_admin::made(cx, me).await;
    just_ok()
}

// ── Another link ────────────────────────────────────────────────────────────

const AGAIN: Limit = Limit { name: "resend-verification", most: 3, within: Duration::from_secs(10 * 60) };

row! {
    struct Account { email: String, email_verified: bool, is_proven: bool }
}

const ACCOUNT: Query =
    Query { name: "an account's address", sql: "SELECT email, email_verified, email_proven_at IS NOT NULL AS is_proven FROM users WHERE id = $1" };

async fn account(cx: &Cx, me: Id) -> Result<Account, Refusal> {
    let account: Option<Account> = cx.db.one(&ACCOUNT, [(&me, Type::INT8)]).await?;
    account.ok_or_else(|| unauthenticated("Authentication required"))
}

/// Whoever taps on it hears if none will come. An account from when the server
/// sent no mail counts as confirmed and gets one all the same: some things need
/// more than that.
pub async fn send_again(cx: &Cx, me: Id) -> Answer {
    AGAIN.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    if cx.mails.is_none() {
        return Err(bad_request("This server can't send email, so there's no link to send."));
    }
    let account = account(cx, me).await?;
    if account.is_proven {
        return Err(bad_request("Your email address is already confirmed."));
    }
    if gets_no_mail(&account.email) {
        return Err(bad_request("This account's email address can't receive email. Change it to one that can first."));
    }
    if let Err(why) = mail_confirming(cx, me, &account.email).await {
        log!(Warn, "resend verification failed", err = why.0);
        return Err(not_mailed());
    }
    just_ok()
}

// ── To another address ──────────────────────────────────────────────────────

const ELSEWHERE: Limit = Limit { name: "change-unverified-email", most: 5, within: HOUR };

const HOLD: Query = Query {
    name: "hold an account that is not confirmed",
    sql: "SELECT email, email_verified, email_proven_at IS NOT NULL AS is_proven FROM users WHERE id = $1 AND NOT email_verified AND deleted_at IS NULL FOR UPDATE",
};
const MOVE: Query = Query { name: "correct an address", sql: "UPDATE users SET email = $2, email_proven_at = NULL, updated_at = $3 WHERE id = $1" };

fn is_confirmed() -> Refusal {
    bad_request("This account is already verified; change your email in settings.")
}

/// For whoever has mistyped it when they signed up: they get no mail, and until
/// it is confirmed they don't get to the settings either. Not without the
/// password and the second factor: whoever has the new address could set a new
/// password with it, and that takes the second factor away as well.
pub async fn send_elsewhere(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    struct Sent<'a> {
        ok: bool,
        email: &'a str,
    }
    let mut body = cx.body().await?;
    let (email, password) = (body.must("email", new_mail), body.text("currentPassword", 1..=1024));
    let code = body.maybe("code", trimmed(1..=32));
    body.done()?;
    ELSEWHERE.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    let account = account(cx, me).await?;
    if account.email_verified {
        return Err(is_confirmed());
    }
    step_up::password_and_code(cx, me, &password, code.as_deref()).await?;
    // Who types the same once more gets another mail.
    if account.email != email {
        let tx = cx.db.begin().await?;
        // Its link may have been opened just now.
        let before: Option<Account> = tx.one(&HOLD, [(&me, Type::INT8)]).await?;
        let before = before.ok_or_else(is_confirmed)?;
        tx.run(&MOVE, [(&me as _, Type::INT8), (&email, Type::TEXT), (&Millis::now(), Type::TIMESTAMPTZ)])
            .await
            .map_err(taken("That email is already registered to another account.".into()))?;
        take_back(&tx, me).await?;
        tx.commit().await?;
        if before.email != email {
            tell_the_old_one(&cx.app(), before.email, &email);
        }
    }
    if let Err(why) = mail_confirming(cx, me, &email).await {
        log!(Warn, "change-unverified-email send failed", err = why.0);
        return Err(not_mailed());
    }
    ok(&Sent { ok: true, email: &email })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::somebody::{gone, somebody, there_is};
    use serde_json::json;
    use tokio::time::sleep;
    use zk_app::scene::Scene;

    const LINK: &str = "INSERT INTO email_verifications (id, user_id, token_hash, expires_at) VALUES (7222, 7222, encode(sha256('link-7222'), 'hex'), now() + interval '1 hour')";
    const IS_CONFIRMED: &str = "SELECT 1 FROM users WHERE id = 7222 AND email_verified AND email_proven_at IS NOT NULL";

    #[tokio::test]
    async fn a_link_is_for_the_address_that_it_was_sent_to() {
        let moved: [&str; 2] = ["UPDATE users SET email = 'other7222@example.test' WHERE id = 7222", "DELETE FROM email_verifications WHERE user_id = 7222"];
        let used: [&str; 2] = ["SELECT 1 FROM users WHERE id = 7222 FOR UPDATE", "UPDATE email_verifications SET used_at = now() WHERE id = 7222"];
        for (first, is_good) in [(moved, false), (used, false), (["SELECT 1 FROM users WHERE id = 7222 FOR UPDATE", "SELECT 1"], true)] {
            let Some(scene) = Scene::with(&[gone!(7222)], &[somebody!(7222), LINK]).await else { return };
            let told = scene.meanwhile(&first, confirm(&scene.asked(&[], &json!({ "token": "link-7222" })), Some(Id(7222)))).await;
            assert_eq!(told.map(|_| ()), if is_good { Ok(()) } else { Err(bad_request("This verification link is invalid or has expired")) });
            assert_eq!(there_is(&scene, IS_CONFIRMED).await, is_good, "{first:?}");
            scene.ends().await;
        }
    }

    /// Whoever gives the account another address holds it first, and then takes
    /// the links back.
    #[tokio::test]
    async fn neither_keeps_the_other_from_its_end() {
        let Some(scene) = Scene::with(&[gone!(7222)], &[somebody!(7222), LINK]).await else { return };
        let clicks = scene.asked(&[], &json!({ "token": "link-7222" }));
        let both = async {
            let takes_back = async {
                sleep(Duration::from_millis(100)).await;
                scene.run(&["DELETE FROM email_verifications WHERE user_id = 7222"]).await;
            };
            tokio::join!(confirm(&clicks, Some(Id(7222))), takes_back).0
        };
        let told = scene.meanwhile(&["SELECT 1 FROM users WHERE id = 7222 FOR UPDATE"], both).await;
        assert_eq!(told.err(), Some(bad_request("This verification link is invalid or has expired")));
        scene.ends().await;
    }

    #[tokio::test]
    async fn one_that_is_confirmed_in_this_moment_is_not_corrected() {
        const GONE: [&str; 2] = [gone!(7223), gone!(7224)];
        let Some(scene) = Scene::with(&GONE, &[somebody!(7223)]).await else { return };
        let wishes = json!({ "email": "7224@example.test", "currentPassword": "correct horse" });
        let taken = taken("That email is already registered to another account.".into());
        for (first, said) in [
            ("UPDATE users SET email_verified = true WHERE id = 7223", is_confirmed()),
            ("UPDATE users SET deleted_at = now() WHERE id = 7223", is_confirmed()),
            (somebody!(7224), taken(zk_core::db::Failed { query: "", code: "23505".into() })),
        ] {
            let told = scene.meanwhile(&[first], send_elsewhere(&scene.asked(&[], &wishes), Id(7223))).await;
            assert_eq!(told.err(), Some(said));
            assert!(there_is(&scene, "SELECT 1 FROM users WHERE id = 7223 AND email = '7223@example.test'").await);
            scene.run(&[gone!(7224), "UPDATE users SET email_verified = false, deleted_at = NULL WHERE id = 7223"]).await;
        }
        assert!(send_elsewhere(&scene.asked(&[], &wishes), Id(7223)).await.is_ok());
        assert!(there_is(&scene, "SELECT 1 FROM users WHERE id = 7223 AND email = '7224@example.test'").await);
        scene.ends().await;
    }
}
