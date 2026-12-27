//! A new password for whoever has forgotten the old one
//! (apps/api/src/services/passwordReset.ts).

use crate::active;
use crate::addresses::{Unsent, gets_no_mail, kept, mail_resetting};
use crate::app::App;
use crate::first_admin;
use crate::mail::{Removed, removed_by_reset};
use crate::passwords;
use crate::refusal::{bad_request, unavailable};
use crate::request::{Answer, Cx, just_ok, ok};
use crate::rules::{mail, new_password};
use crate::sessions;
use crate::sign_ins::count_address;
use serde::Serialize;
use std::time::Duration;
use zk_core::db::{Failed, Millis, Query, Transaction, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::row;

const HOUR: Duration = Duration::from_secs(60 * 60);
/// Nobody is to fill somebody else's mailbox.
const BY_AN_ADDRESS: Limit = Limit { name: "forgot-ip", most: 3, within: HOUR };
const TO_A_MAILBOX: Limit = Limit { name: "forgot-email", most: 3, within: HOUR };

const WHO: Query = Query { name: "who has an address", sql: concat!("SELECT id FROM users u WHERE email = $1 AND ", active!("u")) };

/// What is said is the same for every address, and so is how long it takes.
/// Otherwise anybody could find out who has an account here.
pub async fn send(cx: &Cx, (): ()) -> Answer {
    #[derive(Serialize)]
    struct Said {
        ok: bool,
        message: &'static str,
    }
    let mut body = cx.body().await?;
    let email = body.must("email", mail);
    body.done()?;
    let is_too_often = count_address(cx, &BY_AN_ADDRESS).await.is_err() || TO_A_MAILBOX.count(&cx.redis, &email).await.is_err();
    if !is_too_often {
        if cx.mails.is_none() {
            return Err(unavailable("Password reset is not available — this server has no email configured. Contact your server operator."));
        }
        let app = cx.app();
        cx.tasks.run(async move {
            if let Err(why) = send_to(&app, &email).await {
                log!(Error, "password reset background task failed", err = why.0);
            }
        });
    }
    ok(&Said { ok: true, message: "If an account exists with this email, a password reset link has been sent." })
}

async fn send_to(app: &App, email: &str) -> Result<(), Unsent> {
    let who: Option<Id> = app.db.one(&WHO, [(&email, Type::TEXT)]).await?;
    match who {
        Some(who) if !gets_no_mail(email) => mail_resetting(app, who, email).await,
        _ => Ok(()),
    }
}

// ── With the link ───────────────────────────────────────────────────────────

const OPENED: Limit = Limit { name: "reset-ip", most: 50, within: HOUR };

const WHOSE: Query = Query {
    name: "whose link sets a password",
    sql: "SELECT user_id AS id FROM password_resets WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2",
};
const USE_UP: Query = Query {
    name: "use a link that sets a password",
    sql: "UPDATE password_resets SET used_at = $3 WHERE token_hash = $1 AND user_id = $2 AND used_at IS NULL AND expires_at > $3 RETURNING 1",
};
/// Somebody else can have asked for one while they had a look into the mailbox.
const NO_OTHERS: Query = Query { name: "take back other links that set a password", sql: "DELETE FROM password_resets WHERE user_id = $1 AND used_at IS NULL" };
const SET: Query = Query { name: "set a password", sql: "UPDATE users SET password_hash = $2, updated_at = $3 WHERE id = $1" };

row! {
    struct Account { email: String, is_proven: bool, totp_enabled: bool }
}

const HOLD: Query = Query {
    name: "hold an account for a new password",
    sql: "SELECT email, email_proven_at IS NOT NULL AS is_proven, totp_enabled FROM users WHERE id = $1 FOR UPDATE",
};

/// Often because somebody else is in the account. So nobody stays signed in,
/// nothing sends notifications any more, and nothing is left with which they
/// could come back.
pub async fn reset(cx: &Cx, (): ()) -> Answer {
    let mut body = cx.body().await?;
    let (token, new) = (body.text("token", 1..=200), body.must("newPassword", new_password));
    body.done()?;
    count_address(cx, &OPENED).await?;
    // Whether it was ever good isn't said.
    let is_no_good = || bad_request("Reset link is invalid or has expired. Please request a new one.");
    let token = kept(&token);
    // A password is much work, and not to be had for a link that is no good.
    let who: Option<Id> = cx.db.one(&WHOSE, [(&token as _, Type::TEXT), (&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    let who = who.ok_or_else(is_no_good)?;
    let hash = passwords::hash(&new).await;

    let now = Millis::now();
    let tx = cx.db.begin().await?;
    let account: Option<Account> = tx.one(&HOLD, [(&who, Type::INT8)]).await?;
    let account = account.ok_or_else(is_no_good)?;
    // Of two who have the same link only one sets a password.
    if !tx.any(&USE_UP, [(&token as _, Type::TEXT), (&who, Type::INT8), (&now, Type::TIMESTAMPTZ)]).await? {
        return Err(is_no_good());
    }
    tx.run(&SET, [(&who as _, Type::INT8), (&hash, Type::TEXT), (&now, Type::TIMESTAMPTZ)]).await?;
    tx.run(&NO_OTHERS, [(&who, Type::INT8)]).await?;
    let ended = sessions::end_all_in(&tx, who, None).await?;
    let removed = if account.is_proven { None } else { Some(win_back(&tx, who, account.totp_enabled, now).await?) };
    tx.commit().await?;

    ended.tell(cx).await;
    if let Some(removed) = &removed {
        tell_what_went(cx, account.email, removed);
        first_admin::made(cx, who).await;
    }
    log!(Info, "password reset completed", userId = who, reclaimedUnproven = removed.is_some());
    just_ok()
}

// ── An address that nobody had confirmed ────────────────────────────────────

const NO_PASSKEYS: Query = Query { name: "drop somebody's passkeys", sql: "DELETE FROM webauthn_credentials WHERE user_id = $1 RETURNING id" };
const NO_WRITTEN_CODES: Query = Query { name: "drop somebody's written codes", sql: "DELETE FROM user_recovery_codes WHERE user_id = $1" };
const IS_THEIRS: Query = Query {
    name: "win an account back",
    sql: "
UPDATE users SET email_verified = true, email_proven_at = $2, updated_at = $2, totp_enabled = false, totp_secret = NULL, totp_verified_at = NULL, totp_last_step = NULL
WHERE id = $1",
};
const NO_WISHES: Query = Query {
    name: "drop what is asked of a family",
    sql: "DELETE FROM parent_child_links WHERE $1 IN (parent_id, child_id) AND status = 'pending' RETURNING parent_id AS id",
};
/// While somebody watches over them, that one still answers these.
const NO_QUESTIONS: Query = Query {
    name: "drop what nobody will answer a child",
    sql: "
DELETE FROM child_requests WHERE child_id = $1 AND status = 'pending'
  AND NOT EXISTS (SELECT 1 FROM parent_child_links WHERE child_id = $1 AND status = 'active')",
};
const NO_BOTS: Query = Query {
    name: "lock somebody's bots out",
    sql: "
UPDATE users SET bot_token_hash = NULL, bot_event_url = NULL, bot_event_secret = NULL, updated_at = $2
WHERE bot_owner_id = $1 AND is_bot AND (bot_token_hash IS NOT NULL OR bot_event_url IS NOT NULL OR bot_event_secret IS NOT NULL) RETURNING id",
};

/// Anybody can sign up with an address that isn't theirs. They can have set the
/// account up before its owner came: with a passkey, a second factor, bots, or
/// guardians who are asked. This is the first sign of whose the address is. So
/// all of that goes, and from here on it counts as confirmed, or the next
/// time would take away what the owner has set up.
///
/// Whoever watches over somebody already stays, on both sides. Mostly it is
/// just a child or a guardian who has forgotten a password: the apps on phones
/// don't insist on confirming. And no child gets rid of its guardian this way.
async fn win_back(tx: &Transaction, who: Id, two_factor: bool, now: Millis) -> Result<Removed, Failed> {
    let whose = [(&who as _, Type::INT8)];
    let then = [(&who as _, Type::INT8), (&now as _, Type::TIMESTAMPTZ)];
    let passkeys: Vec<Id> = tx.all(&NO_PASSKEYS, whose.clone()).await?;
    tx.run(&NO_WRITTEN_CODES, whose.clone()).await?;
    tx.run(&IS_THEIRS, then.clone()).await?;
    let wishes: Vec<Id> = tx.all(&NO_WISHES, whose.clone()).await?;
    tx.run(&NO_QUESTIONS, whose).await?;
    let bots: Vec<Id> = tx.all(&NO_BOTS, then).await?;
    Ok(Removed { passkeys: passkeys.len() as u64, two_factor, bot_tokens: bots.len() as u64, family_invites: wishes.len() as u64 })
}

/// The owner may have set it up themselves, and has to do it again.
fn tell_what_went(cx: &Cx, address: String, removed: &Removed) {
    let Some(told) = removed_by_reset(removed) else { return };
    let app = cx.app();
    cx.tasks.run(async move {
        if let Some(mails) = &app.mails
            && let Err(why) = mails.send(&address, &told).await
        {
            log!(Warn, "password reset: the notice of what it removed failed", err = Unsent::from(why).0);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::somebody::{LETS_GO, gone, somebody, stuck, there_is};
    use serde_json::json;
    use tokio::join;
    use zk_app::scene::Scene;

    const LINK: &str = "INSERT INTO password_resets (id, user_id, token_hash, expires_at) VALUES (7225, 7225, encode(sha256('link-7225'), 'hex'), now() + interval '1 hour')";
    const PASSKEY: &str = "INSERT INTO webauthn_credentials (id, user_id, credential_id, public_key) VALUES (7225, 7225, 'c7225', 'k')";
    const HELD: &str = "SELECT 1 FROM users WHERE id = 7225 FOR UPDATE";

    async fn scene() -> Option<Scene> {
        Scene::with(&[gone!(7225)], &[somebody!(7225), LINK, PASSKEY]).await
    }

    row! {
        struct Kept { password_hash: String }
    }

    async fn password_is(scene: &Scene, password: &str) -> bool {
        let sql = "SELECT password_hash FROM users WHERE id = 7225";
        let kept: Option<Kept> = scene.other.one(&Query { name: "test", sql }, []).await.unwrap();
        passwords::fits(password, &kept.unwrap().password_hash).await
    }

    #[tokio::test]
    async fn of_two_with_the_same_link_one_sets_a_password() {
        let Some(scene) = scene().await else { return };
        let [one, two] = ["the first one", "the second one"].map(|new| scene.asked(&[], &json!({ "token": "link-7225", "newPassword": new })));
        let (first, second) = scene.meanwhile(&[HELD], async { join!(reset(&one, ()), reset(&two, ())) }).await;
        assert_ne!(first.is_ok(), second.is_ok());
        assert!(password_is(&scene, if first.is_ok() { "the first one" } else { "the second one" }).await);
        scene.ends().await;
    }

    /// Or whoever is in there would stay, and the link be used up.
    #[tokio::test]
    async fn no_other_password_while_somebody_stays_signed_in() {
        let Some(scene) = scene().await else { return };
        for (first, password) in [(&stuck!(7225)[..], "correct horse"), (&[LETS_GO], "battery staple")] {
            scene.run(first).await;
            let told = reset(&scene.asked(&[], &json!({ "token": "link-7225", "newPassword": "battery staple" })), ()).await;
            assert_eq!(told.is_ok(), password == "battery staple");
            assert!(password_is(&scene, password).await);
            assert_eq!(there_is(&scene, "SELECT 1 FROM sessions WHERE id = 7225 AND revoked_at IS NULL").await, told.is_err());
        }
        scene.ends().await;
    }

    #[tokio::test]
    async fn what_happens_to_the_address_in_this_moment_counts() {
        for (first, is_good, keeps_passkeys) in [
            // The mailbox that has the link isn't theirs any more.
            (["UPDATE users SET email = 'other7225@example.test' WHERE id = 7225", "DELETE FROM password_resets WHERE user_id = 7225"], false, true),
            // It is confirmed, so whoever has set the account up is its owner.
            (["UPDATE users SET email_proven_at = now() WHERE id = 7225", HELD], true, true),
            ([HELD, HELD], true, false),
        ] {
            let Some(scene) = scene().await else { return };
            let cx = scene.asked(&[], &json!({ "token": "link-7225", "newPassword": "battery staple" }));
            assert_eq!(scene.meanwhile(&first, reset(&cx, ())).await.is_ok(), is_good, "{first:?}");
            assert_eq!(password_is(&scene, "battery staple").await, is_good, "{first:?}");
            assert_eq!(there_is(&scene, "SELECT 1 FROM webauthn_credentials WHERE user_id = 7225").await, keeps_passkeys, "{first:?}");
            scene.ends().await;
        }
    }
}
