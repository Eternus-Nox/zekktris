//! The address of an account: the links that are mailed to it, and what goes
//! when it becomes another one (apps/api/src/services/emailVerification.ts,
//! passwordReset.ts and accountChanges.ts).
//!
//! A link is good once, for a while, and only for the address it went to. The
//! rows don't say which one that was. So a link is kept only while the account,
//! held for that moment, still has the address, and whoever gives it another
//! one takes back all that are out, with the account held as well. Otherwise the
//! old mailbox could still set a password, or confirm an address that isn't its
//! own.

use crate::app::App;
use crate::mail::{NotSent, address_changed, reset_password, verify};
use crate::sessions;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use sha2::{Digest as _, Sha256};
use std::sync::Arc;
use zk_core::db::{Failed, Millis, Query, Transaction, Type};
use zk_core::id::Id;
use zk_core::{hex, random, row};

/// Where the server's own accounts have theirs: bots, and those that are
/// deleted. No mail gets there, and nobody else may have one there.
pub fn gets_no_mail(address: &str) -> bool {
    let domain = address.rsplit_once('@').map_or(address, |(_, domain)| domain).to_lowercase();
    // A dot at its end names the same one.
    let domain = domain.trim_end_matches('.');
    let last = domain.rsplit('.').next().unwrap_or_default();
    ["invalid", "localhost"].contains(&last) || domain.strip_suffix("bots.zekktris.local").is_some_and(|rest| rest.is_empty() || rest.ends_with('.'))
}

/// What makes a link good.
pub struct Secret {
    open: String,
    /// All that the database gets.
    pub kept: String,
}

impl Secret {
    pub fn fresh() -> Secret {
        let open = URL_SAFE_NO_PAD.encode(random::bytes::<32>());
        Secret { kept: kept(&open), open }
    }

    /// To a page of the web app, which reads it from there.
    pub fn link(&self, app: &App, page: &str) -> String {
        format!("{}/{page}?token={}", app.about.public_url.trim_end_matches('/'), self.open)
    }
}

pub fn kept(secret: &str) -> String {
    hex::of(&Sha256::digest(secret))
}

/// Why a mail didn't go out. It doesn't say to whom.
#[derive(Debug)]
pub struct Unsent(pub String);

impl From<Failed> for Unsent {
    fn from(why: Failed) -> Unsent {
        Unsent(why.to_string())
    }
}

impl From<NotSent> for Unsent {
    fn from(NotSent { code, answer }: NotSent) -> Unsent {
        Unsent(answer.map_or(code.into(), |answer| format!("{code} {answer}")))
    }
}

const MINUTE: i64 = 60_000;

// ── That it is theirs ───────────────────────────────────────────────────────

const CONFIRMS_FOR: i64 = 24 * 60;

/// An account that is confirmed, but by nobody, still gets one: it is from when
/// the server sent no mail.
const KEEP_CONFIRMING: Query = Query {
    name: "keep a link that confirms an address",
    sql: "
INSERT INTO email_verifications (id, user_id, token_hash, expires_at)
SELECT $1, id, $4, $5 FROM users WHERE id = $2 AND email = $3 AND email_proven_at IS NULL FOR UPDATE
RETURNING (SELECT email_verified FROM users WHERE id = user_id) AS is_in_use",
};

row! {
    struct Kept { is_in_use: bool }
}

pub struct Confirming {
    pub link: String,
    pub minutes: u64,
    /// The account counts as confirmed, so its owner knows it already.
    is_in_use: bool,
}

/// A link with which the owner of the account shows that the address is theirs.
/// `None` if that is shown, or if it has another one by now.
pub async fn confirming(app: &App, who: Id, address: &str) -> Result<Option<Confirming>, Failed> {
    if gets_no_mail(address) {
        return Ok(None);
    }
    let secret = Secret::fresh();
    let ends = Millis(Millis::now().0 + CONFIRMS_FOR * MINUTE);
    let link = [(&app.ids.next() as _, Type::INT8), (&who as _, Type::INT8), (&address as _, Type::TEXT), (&secret.kept as _, Type::TEXT), (&ends as _, Type::TIMESTAMPTZ)];
    let kept: Option<Kept> = app.db.one(&KEEP_CONFIRMING, link).await?;
    Ok(kept.map(|Kept { is_in_use }| Confirming { link: secret.link(app, "verify-email"), minutes: CONFIRMS_FOR as u64, is_in_use }))
}

pub async fn mail_confirming(app: &App, who: Id, address: &str) -> Result<(), Unsent> {
    if let Some(mails) = &app.mails
        && let Some(Confirming { link, minutes, is_in_use }) = confirming(app, who, address).await?
    {
        mails.send(address, &verify(&link, minutes, is_in_use)).await?;
    }
    Ok(())
}

// ── A new password ──────────────────────────────────────────────────────────

const RESETS_FOR: i64 = 60;

const KEEP_RESETTING: Query = Query {
    name: "keep a link to a new password",
    sql: "
INSERT INTO password_resets (id, user_id, token_hash, expires_at)
SELECT $1, id, $4, $5 FROM users WHERE id = $2 AND email = $3 FOR UPDATE RETURNING 1",
};

/// A link with which somebody sets a new password.
pub async fn mail_resetting(app: &App, who: Id, address: &str) -> Result<(), Unsent> {
    let Some(mails) = &app.mails else { return Ok(()) };
    let secret = Secret::fresh();
    let ends = Millis(Millis::now().0 + RESETS_FOR * MINUTE);
    let link = [(&app.ids.next() as _, Type::INT8), (&who as _, Type::INT8), (&address as _, Type::TEXT), (&secret.kept as _, Type::TEXT), (&ends as _, Type::TIMESTAMPTZ)];
    if app.db.any(&KEEP_RESETTING, link).await? {
        mails.send(address, &reset_password(&secret.link(app, "reset-password"), RESETS_FOR as u64)).await?;
    }
    Ok(())
}

// ── Another address ─────────────────────────────────────────────────────────

const TAKE_BACK: [Query; 3] = [
    Query { name: "take back links to a new password", sql: "DELETE FROM password_resets WHERE user_id = $1 AND used_at IS NULL" },
    Query { name: "take back links that confirm an address", sql: "DELETE FROM email_verifications WHERE user_id = $1 AND used_at IS NULL" },
    // The child knows only the old address, and would see the new one there.
    Query {
        name: "take back what children asked for by an address",
        sql: "DELETE FROM parent_child_links WHERE parent_id = $1 AND status = 'pending' AND initiated_by = 'child'",
    },
];

/// Whatever was sent to the address that the account has had, in the
/// transaction that gives it another one.
pub async fn take_back(tx: &Transaction, who: Id) -> Result<(), Failed> {
    sessions::cancel_changes_of_address(tx, who).await?;
    for query in &TAKE_BACK {
        tx.run(query, [(&who, Type::INT8)]).await?;
    }
    Ok(())
}

/// Whoever changed it had the password and was signed in. If that wasn't the
/// owner, this is the only sign.
pub fn tell_the_old_one(app: &Arc<App>, old: String, new: &str) {
    let (told, app) = (address_changed(new), app.clone());
    app.clone().tasks.run(async move {
        if let Some(mails) = &app.mails
            && let Err(why) = mails.send(&old, &told).await
        {
            log!(Warn, "email change notice to the old address failed", err = Unsent::from(why).0);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mail::Mails;
    use crate::scene::Scene;

    #[test]
    fn the_servers_own_get_no_mail() {
        for own in ["a@deleted.invalid", "a@INVALID", "a@localhost", "a@x.localhost.", "a@bots.zekktris.local", "a@x.Bots.Zekktris.local..", "x@y@localhost", "invalid"] {
            assert!(gets_no_mail(own), "{own}");
        }
        for other in ["", "a@", "a@zekktris.local", "a@xbots.zekktris.local", "a@invalid.example", "a@example.test", "localhost@example.org", "a@bots.zekktris.local.example"] {
            assert!(!gets_no_mail(other), "{other}");
        }
    }

    /// As `createHash('sha256').update('…').digest('hex')` in Node has it.
    #[test]
    fn a_link_opens_what_is_kept() {
        assert_eq!(kept("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        let (one, two) = (Secret::fresh(), Secret::fresh());
        assert!(one.open.len() == 43 && one.open != two.open && one.kept == kept(&one.open));
    }

    #[tokio::test]
    async fn no_link_for_an_address_of_before() {
        const GONE: &str = "DELETE FROM users WHERE id = 7811";
        let there = [GONE, "INSERT INTO users (id, email, username, display_name, password_hash) VALUES (7811, 'old@example.test', 'u7811', 'u', 'x')"];
        let Some(mut scene) = Scene::with(&[GONE], &there).await else { return };
        let app = Arc::get_mut(&mut scene.app).unwrap();
        app.about.public_url = "https://chat.example/".into();
        app.mails = Some(Mails::nowhere(app.outside.clone()));
        let (app, who) = (&scene.app, Id(7811));
        let moves = "UPDATE users SET email = 'new@example.test' WHERE id = 7811";
        assert!(scene.meanwhile(&[moves], confirming(app, who, "old@example.test")).await.unwrap().is_none());
        assert!(mail_resetting(app, who, "old@example.test").await.is_ok());
        assert_eq!(mail_resetting(app, who, "new@example.test").await.unwrap_err().0, "ESOCKET");
        let link = confirming(app, who, "new@example.test").await.unwrap().expect("it is not confirmed");
        assert!(!link.is_in_use && link.minutes == 1440);
        let token = link.link.strip_prefix("https://chat.example/verify-email?token=").unwrap();
        let there_is = async |sql: &'static str, token: &str| scene.other.any(&Query { name: "test", sql }, [(&token, Type::TEXT)]).await.unwrap();
        // The database's clock can be a little behind.
        assert!(there_is("SELECT 1 FROM email_verifications WHERE user_id = 7811 AND token_hash = $1 AND expires_at BETWEEN now() + interval '23 hours' AND now() + interval '25 hours'", &kept(token)).await);
        // Whoever confirms it in this moment needs no other one.
        assert!(scene.meanwhile(&["UPDATE users SET email_proven_at = now() WHERE id = 7811"], confirming(app, who, "new@example.test")).await.unwrap().is_none());
        assert!(!there_is("SELECT 1 FROM email_verifications WHERE user_id = 7811 AND token_hash <> $1", &kept(token)).await);
        scene.ends().await;
    }
}
