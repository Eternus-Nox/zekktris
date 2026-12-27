//! Another address for an account (apps/api/src/services/accountChanges.ts).
//! The mail goes to the new one: often the old one is lost.

use crate::addresses::{Secret, Unsent, kept, take_back, tell_the_old_one};
use crate::app::App;
use crate::mail::confirm_new_address;
use crate::passwords;
use crate::people::profile_changed;
use crate::refusal::{bad_request, forbidden, not_found, unavailable};
use crate::request::{Answer, Cx, ok};
use crate::rules::new_mail;
use crate::sessions;
use crate::sign_ins::count_address;
use crate::signin::SignIn;
use crate::step_up;
use serde::Serialize;
use std::time::Duration;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::row;

const MINUTES: u32 = 60;

row! {
    struct Account { email: String, password_hash: String }
}

const ACCOUNT: Query = Query { name: "an address and a password", sql: "SELECT email, password_hash FROM users WHERE id = $1" };

/// Says nothing about whether somebody has the address already, nor does the
/// time it takes. Only what doesn't depend on others is looked at before the
/// answer.
pub async fn ask(cx: &Cx, me: SignIn) -> Answer {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Asked {
        ok: bool,
        expires_in_minutes: u32,
    }
    let mut body = cx.body().await?;
    let (new, password) = (body.must("newEmail", new_mail), body.text("currentPassword", 1..=200));
    body.done()?;
    step_up::count(cx, me.who).await?;
    if cx.mails.is_none() {
        return Err(unavailable("This server hasn't enabled email sending — email change is unavailable."));
    }
    let account: Option<Account> = cx.db.one(&ACCOUNT, [(&me.who, Type::INT8)]).await?;
    let account = account.ok_or_else(|| not_found("User not found"))?;
    if !passwords::fits(&password, &account.password_hash).await {
        return Err(forbidden("Wrong password"));
    }
    if account.email == new {
        return Err(bad_request("That's already your email."));
    }
    let app = cx.app();
    cx.tasks.run(async move {
        if let Err(why) = send(&app, &me, &account, &new).await {
            log!(Error, "email change request background task failed", err = why.0);
        }
    });
    ok(&Asked { ok: true, expires_in_minutes: MINUTES })
}

const HOLD: Query = Query {
    name: "hold an account as it was",
    sql: "SELECT 1 FROM users WHERE id = $1 AND email = $2 AND password_hash = $3 AND deleted_at IS NULL FOR UPDATE",
};
const IS_SIGNED_IN: Query = Query { name: "is somebody still signed in", sql: "SELECT 1 FROM sessions WHERE id = $1 AND revoked_at IS NULL" };
const IS_TAKEN: Query = Query { name: "has somebody the new address", sql: "SELECT 1 FROM users WHERE email = $1" };
const KEEP: Query = Query {
    name: "keep a link to another address",
    sql: "INSERT INTO email_change_requests (id, user_id, token_hash, new_email, expires_at) VALUES ($1, $2, $3, $4, $5)",
};

async fn send(app: &App, me: &SignIn, checked: &Account, new: &str) -> Result<(), Unsent> {
    let Some(mails) = &app.mails else { return Ok(()) };
    let tx = app.db.begin().await?;
    // Another password or address, and signing them out, each take back what was
    // asked for before. This would come after it. (Whether they are signed in is
    // to be seen only once the account is held.)
    let is_as_it_was = tx.any(&HOLD, [(&me.who as _, Type::INT8), (&checked.email, Type::TEXT), (&checked.password_hash, Type::TEXT)]).await?;
    if !is_as_it_was || !tx.any(&IS_SIGNED_IN, [(&me.id, Type::INT8)]).await? {
        return Ok(());
    }
    // One at a time, and none any more if somebody has the new address: that the
    // link before still works would tell.
    sessions::cancel_changes_of_address(&tx, me.who).await?;
    let is_taken = tx.any(&IS_TAKEN, [(&new, Type::TEXT)]).await?;
    let secret = Secret::fresh();
    if !is_taken {
        let ends = Millis(Millis::now().0 + i64::from(MINUTES) * 60_000);
        let link = [(&app.ids.next() as _, Type::INT8), (&me.who as _, Type::INT8), (&secret.kept as _, Type::TEXT), (&new as _, Type::TEXT), (&ends as _, Type::TIMESTAMPTZ)];
        tx.run(&KEEP, link).await?;
    }
    tx.commit().await?;
    if !is_taken {
        mails.send(new, &confirm_new_address(&secret.link(app, "confirm-email"), MINUTES.into())).await?;
    }
    Ok(())
}

// ── With the link ───────────────────────────────────────────────────────────

const OPENED: Limit = Limit { name: "confirm-email-change-ip", most: 50, within: Duration::from_secs(60 * 60) };

row! {
    struct Asked { id: Id, user_id: Id, new_email: String }
}

const ASKED: Query = Query {
    name: "whose link leads to another address",
    sql: "SELECT id, user_id, new_email FROM email_change_requests WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2",
};

row! {
    struct Before { email: String }
}

const HOLD_BEFORE: Query = Query { name: "hold an account with its address", sql: "SELECT email FROM users WHERE id = $1 FOR UPDATE" };
const USE_UP: Query =
    Query { name: "use a link to another address", sql: "UPDATE email_change_requests SET used_at = $2 WHERE id = $1 AND used_at IS NULL RETURNING 1" };
/// The link was opened in the new mailbox, so the address counts as confirmed.
/// Otherwise a new password that is set from there would win the account back
/// (forgotten.rs) and take the second factor away: whoever has stolen the
/// password would get past it.
const MOVE: Query = Query {
    name: "give an account another address",
    sql: "UPDATE users SET email = $2, email_verified = true, email_proven_at = $3, updated_at = $3 WHERE id = $1",
};

/// Whoever has the link needn't be signed in: they may read their mail on another
/// device.
pub async fn confirm(cx: &Cx, (): ()) -> Answer {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Confirmed<'a> {
        ok: bool,
        new_email: &'a str,
    }
    let mut body = cx.body().await?;
    let token = body.text("token", 8..=200);
    body.done()?;
    count_address(cx, &OPENED).await?;
    let is_no_good = || bad_request("Verification link is invalid or expired.");
    let (db, now) = (cx.db.connection().await?, Millis::now());
    let asked: Option<Asked> = db.one(&ASKED, [(&kept(&token) as _, Type::TEXT), (&now, Type::TIMESTAMPTZ)]).await?;
    let Asked { id, user_id: who, new_email: new } = asked.ok_or_else(is_no_good)?;
    let tx = cx.db.begin().await?;
    let before: Option<Before> = tx.one(&HOLD_BEFORE, [(&who, Type::INT8)]).await?;
    let before = before.ok_or_else(is_no_good)?.email;
    if tx.any(&USE_UP, [(&id as _, Type::INT8), (&now, Type::TIMESTAMPTZ)]).await? {
        let moved = tx.run(&MOVE, [(&who as _, Type::INT8), (&new, Type::TEXT), (&now, Type::TIMESTAMPTZ)]).await;
        moved.map_err(|why| if why.is_taken() { bad_request("That email was claimed by another account.") } else { why.into() })?;
        take_back(&tx, who).await?;
        tx.commit().await?;
        if before != new {
            tell_the_old_one(&cx.app(), before, &new);
        }
    } else if before != new {
        // It was taken back a moment ago. (Otherwise they have clicked twice.)
        return Err(is_no_good());
    }
    profile_changed(cx, &db, who).await?;
    ok(&Confirmed { ok: true, new_email: &new })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mail::Mails;
    use crate::somebody::{gone, somebody, there_is};
    use serde_json::json;
    use zk_app::scene::Scene;

    const NEW: &str = "7227@example.test";
    const HELD: &str = "SELECT 1 FROM users WHERE id = 7226 FOR UPDATE";
    const SESSION: &str = "INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at) VALUES (7226, 7226, 'h7226', now() + interval '1 day')";
    const LINK: &str = "INSERT INTO email_change_requests (id, user_id, token_hash, new_email, expires_at) VALUES (7226, 7226, encode(sha256('link-7226'), 'hex'), '7227@example.test', now() + interval '1 hour')";
    const IS_ASKED: &str = "SELECT 1 FROM email_change_requests WHERE user_id = 7226 AND used_at IS NULL";

    async fn scene() -> Option<Scene> {
        Scene::with(&[gone!(7226), gone!(7227)], &[somebody!(7226), SESSION]).await
    }

    /// The password was right when they asked.
    #[tokio::test]
    async fn no_link_once_the_account_is_not_as_it_was() {
        for (first, is_sent) in [
            ("UPDATE users SET password_hash = 'theirs' WHERE id = 7226", false),
            ("UPDATE users SET email = 'other7226@example.test' WHERE id = 7226", false),
            ("UPDATE users SET deleted_at = now() WHERE id = 7226", false),
            ("UPDATE sessions SET revoked_at = now() WHERE id = 7226", false),
            (somebody!(7227), false),
            ("UPDATE users SET bio = 'hello' WHERE id = 7226", true),
        ] {
            let Some(mut scene) = scene().await else { return };
            let app = std::sync::Arc::get_mut(&mut scene.app).unwrap();
            app.mails = Some(Mails::nowhere(app.outside.clone()));
            let checked: Option<Account> = scene.other.one(&ACCOUNT, [(&Id(7226), Type::INT8)]).await.unwrap();
            let me = SignIn { who: Id(7226), id: Id(7226) };
            let sent = scene.meanwhile(&[HELD, first], send(&scene.app, &me, &checked.unwrap(), NEW)).await;
            assert_eq!(sent.map_err(|why| why.0), if is_sent { Err("ESOCKET".into()) } else { Ok(()) }, "{first}");
            assert_eq!(there_is(&scene, IS_ASKED).await, is_sent, "{first}");
            scene.ends().await;
        }
    }

    #[tokio::test]
    async fn what_becomes_of_a_link_in_this_moment_counts() {
        let clicked = ["UPDATE users SET email = '7227@example.test' WHERE id = 7226", "UPDATE email_change_requests SET used_at = now() WHERE id = 7226"];
        let taken_back = [HELD, "UPDATE email_change_requests SET used_at = now() WHERE id = 7226"];
        for (first, said, moves) in [
            (clicked, None, true),
            (taken_back, Some("Verification link is invalid or expired."), false),
            ([somebody!(7227), HELD], Some("That email was claimed by another account."), false),
            ([HELD, HELD], None, true),
        ] {
            let Some(scene) = scene().await else { return };
            scene.run(&[LINK]).await;
            let told = scene.meanwhile(&first, confirm(&scene.asked(&[], &json!({ "token": "link-7226" })), ())).await;
            assert_eq!(told.err(), said.map(bad_request), "{first:?}");
            let has_moved = there_is(&scene, "SELECT 1 FROM users WHERE id = 7226 AND email = '7227@example.test'").await;
            assert_eq!(has_moved, moves, "{first:?}");
            scene.ends().await;
        }
    }
}
