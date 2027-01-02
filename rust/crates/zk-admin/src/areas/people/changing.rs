//! What the staff changes about an account when its owner asks for it: often
//! they can't get in any more.

use crate::addresses::{Unsent, mail_resetting, take_back};
use crate::age::date_of_birth;
use crate::guardians::tell_child;
use crate::mail::address_changed_by_staff;
use crate::names;
use crate::people::profile_changed;
use crate::refusal::{Refusal, bad_request, not_found, not_mailed, unavailable};
use crate::request::{Answer, Cx, just_ok, ok};
use crate::rules::new_mail;
use crate::sessions::{cancel_changes_of_address, end_all_in};
use crate::staff::Staff;
use serde::Serialize;
use zk_core::db::{Connection, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    struct Known { username: String, email: String }
}

const KNOWN: Query = Query { name: "how an account is known", sql: "SELECT username, email FROM users WHERE id = $1 AND deleted_at IS NULL" };

async fn known(db: &Connection, who: Id) -> Result<Known, Refusal> {
    db.one(&KNOWN, [(&who, Type::INT8)]).await?.ok_or_else(|| not_found("User"))
}

const RENAME: Query = Query { name: "give somebody a username", sql: "UPDATE users SET username = $2, updated_at = $3 WHERE id = $1" };

/// Any that has the right form, also right after another one. It doesn't count
/// as theirs: they can still change it themselves.
pub async fn username(cx: &Cx, me: Staff) -> Answer {
    #[derive(Serialize)]
    struct Renamed {
        ok: bool,
        username: String,
    }
    let who = cx.path_id("id")?;
    let mut body = cx.body().await?;
    let username = body.must("username", names::username);
    body.done()?;
    let (tx, me) = me.begin(cx, who).await?;
    let before = known(&tx, who).await?.username;
    if username == before {
        return Err(bad_request("That is already their username."));
    }
    match tx.run(&RENAME, [(&who as _, Type::INT8), (&username as _, Type::TEXT), (&Millis::now(), Type::TIMESTAMPTZ)]).await {
        Err(why) if why.is_taken() => return Err(bad_request("That username is taken.")),
        renamed => renamed?,
    }
    me.note_in(cx, &tx, "staff_username_change", who, &format!("Changed username @{before} → @{username}")).await;
    tx.commit().await?;
    profile_changed(cx, &cx.db.connection().await?, who).await?;
    ok(&Renamed { ok: true, username })
}

const MOVE: Query = Query {
    name: "give somebody an address",
    sql: "UPDATE users SET email = $2, email_verified = true, email_proven_at = $3, updated_at = $3 WHERE id = $1",
};

/// Counts as confirmed at once. The staff stands in for that: most who ask for
/// it have lost the old one. That one is told, or nobody would know if it wasn't
/// the owner who asked.
pub async fn address(cx: &Cx, me: Staff) -> Answer {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Moved {
        ok: bool,
        old_address_notified: bool,
    }
    let who = cx.path_id("id")?;
    let mut body = cx.body().await?;
    let new = body.must("email", new_mail);
    body.done()?;
    let (tx, me) = me.begin(cx, who).await?;
    let old = known(&tx, who).await?.email;
    if new == old {
        return Err(bad_request("That is already their email."));
    }
    match tx.run(&MOVE, [(&who as _, Type::INT8), (&new as _, Type::TEXT), (&Millis::now(), Type::TIMESTAMPTZ)]).await {
        Err(why) if why.is_taken() => return Err(bad_request("That email is already in use.")),
        moved => moved?,
    }
    take_back(&tx, who).await?;
    me.note_in(cx, &tx, "staff_email_change", who, "Changed email address").await;
    tx.commit().await?;
    ok(&Moved { ok: true, old_address_notified: is_told(cx, &old, &new).await })
}

async fn is_told(cx: &Cx, old: &str, new: &str) -> bool {
    let Some(mails) = &cx.mails else { return false };
    let told = mails.send(old, &address_changed_by_staff(new)).await;
    told.map_err(|why| log!(Warn, "email change notice to the old address failed", err = Unsent::from(why).0)).is_ok()
}

const BORN: Query = Query {
    name: "give somebody a birthday",
    sql: "UPDATE users SET date_of_birth = $2::text::date, dob_locked = true, updated_at = $3 WHERE id = $1 AND deleted_at IS NULL RETURNING 1",
};

pub async fn birthday(cx: &Cx, me: Staff) -> Answer {
    let who = cx.path_id("id")?;
    let mut body = cx.body().await?;
    let born = body.must("dateOfBirth", date_of_birth);
    body.done()?;
    let (tx, me) = me.begin(cx, who).await?;
    if !tx.any(&BORN, [(&who as _, Type::INT8), (&born as _, Type::TEXT), (&Millis::now(), Type::TIMESTAMPTZ)]).await? {
        return Err(not_found("User"));
    }
    me.note_in(cx, &tx, "staff_dob_set", who, "Set date of birth").await;
    tx.commit().await?;
    // They may be a child now, or none any more.
    tell_child(cx, who).await;
    just_ok()
}

/// Mails them a link, and signs them out everywhere. The link goes to nobody
/// else: the staff doesn't see it, and chooses no password.
pub async fn new_password(cx: &Cx, me: Staff) -> Answer {
    let who = cx.path_id("id")?;
    let (tx, me) = me.begin(cx, who).await?;
    let address = known(&tx, who).await?.email;
    if cx.mails.is_none() {
        return Err(unavailable("Email is not configured on this server, so a reset link cannot be sent."));
    }
    // Before the mail, or somebody else who has asked for another address could
    // still confirm that one, and the link would be good for nothing.
    cancel_changes_of_address(&tx, who).await?;
    tx.commit().await?;
    if let Err(Unsent(why)) = mail_resetting(cx, who, &address).await {
        log!(Warn, "staff password reset send failed", err = why);
        return Err(not_mailed().saying("Could not send the reset email"));
    }
    let tx = cx.db.begin().await?;
    let ended = end_all_in(&tx, who, None).await?;
    me.note_in(cx, &tx, "staff_password_reset", who, "Sent password reset and signed out").await;
    tx.commit().await?;
    ended.tell(cx).await;
    just_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::somebody::{gone, somebody, there_is};
    use serde_json::json;
    use zk_app::scene::Scene;

    const ME: Staff = Staff { who: Id(7350), is_admin: true };
    const THERE: [&str; 2] = [somebody!(7350, "is_admin" "true"), somebody!(7351)];

    async fn changes(scene: &Scene, first: &[&'static str], what: &str) -> u16 {
        let cx = scene.asked(&[("id", Id(7351))], &json!({ "username": "wanted", "email": "wanted@example.test", "dateOfBirth": "1990-01-01" }));
        let changed = scene.meanwhile(first, async {
            match what {
                "username" => username(&cx, ME).await,
                "address" => address(&cx, ME).await,
                _ => birthday(&cx, ME).await,
            }
        });
        changed.await.map_or_else(|no| no.status.as_u16(), |_| 200)
    }

    #[tokio::test]
    async fn nothing_is_written_to_somebody_who_goes_in_this_moment() {
        for what in ["username", "address", "birthday"] {
            let Some(scene) = Scene::with(&[gone!(7350, 7352)], &THERE).await else { return };
            assert_eq!(changes(&scene, &["UPDATE users SET deleted_at = now() WHERE id = 7351"], what).await, 404, "{what}");
            assert!(there_is(&scene, "SELECT FROM users WHERE id = 7351 AND username = 'u7351' AND email = '7351@example.test' AND date_of_birth IS NULL").await, "{what}");
            assert!(!there_is(&scene, "SELECT FROM security_events WHERE user_id = 7351").await, "{what}");
            scene.ends().await;
        }
    }

    #[tokio::test]
    async fn what_somebody_else_takes_in_this_moment_is_taken() {
        for what in ["username", "address"] {
            let Some(scene) = Scene::with(&[gone!(7350, 7352)], &THERE).await else { return };
            let other = "INSERT INTO users (id, email, username, display_name, password_hash) VALUES (7352, 'wanted@example.test', 'wanted', 'x', 'x')";
            assert_eq!(changes(&scene, &[other], what).await, 400, "{what}");
            assert!(!there_is(&scene, "SELECT FROM security_events WHERE user_id = 7351").await, "{what}");
            scene.ends().await;
        }
    }

    /// Whoever has the old mailbox could set a password with it.
    #[tokio::test]
    async fn a_link_that_is_on_its_way_to_the_old_address_is_good_for_nothing() {
        let Some(scene) = Scene::with(&[gone!(7350, 7352)], &THERE).await else { return };
        let link = [
            "SELECT 1 FROM users WHERE id = 7351 FOR UPDATE",
            "INSERT INTO password_resets (id, user_id, token_hash, expires_at) VALUES (7351, 7351, '7351', now() + interval '1 hour')",
            "INSERT INTO email_change_requests (id, user_id, token_hash, new_email, expires_at) VALUES (7351, 7351, '7351', 'x@example.test', now() + interval '1 hour')",
        ];
        assert_eq!(changes(&scene, &link, "address").await, 200);
        assert!(there_is(&scene, "SELECT FROM users WHERE id = 7351 AND email = 'wanted@example.test' AND email_verified AND email_proven_at IS NOT NULL").await);
        assert!(!there_is(&scene, "SELECT id FROM password_resets WHERE user_id = 7351 UNION SELECT id FROM email_change_requests WHERE user_id = 7351 AND used_at IS NULL").await);
        scene.ends().await;
    }
}
