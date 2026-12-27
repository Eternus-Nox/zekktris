//! A child asks somebody to watch over them, of whom it knows only the address
//! (`requestParentByEmail` in apps/api/src/services/supervision.ts).
//!
//! It must not be a way to find out who has an address, or to send mails to
//! strangers. So only a child without a guardian can do it, the answer is the
//! same whatever comes of it, and there are limits for the child and for the
//! address.

use super::links::ASKING;
use crate::addresses::{Unsent, confirming, kept};
use crate::app::App;
use crate::locks::lock;
use crate::mail::asked_to_supervise;
use crate::people::must_still_be_there;
use crate::refusal::{Refusal, bad_request, forbidden, too_often};
use crate::request::{Answer, Cx, With, created};
use crate::rules::new_mail;
use std::time::Duration;
use zk_app::{active, guarded, minor};
use zk_core::db::{Connection, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::row;

const DAY: Duration = Duration::from_secs(24 * 60 * 60);
const BY_A_CHILD: Limit = Limit { name: "family-parent-invite-child", most: 3, within: DAY };
/// One that says how to sign up, and one with which the address is confirmed:
/// whoever signs up after the first needs the second on the same day.
const MAILS: Limit = Limit { name: "family-parent-invite-mail", most: 1, within: DAY };
/// Children of one family ask on the same evening. More than this many nobody
/// can watch over.
const WISHES: Limit = Limit { name: "family-parent-invite-request", most: 6, within: DAY };

row! {
    struct Child { email: String, name: String, is_minor: bool, has_guardian: bool }
}

const CHILD: Query = Query {
    name: "a child that asks for a guardian",
    sql: concat!(
        "
SELECT u.email, coalesce(nullif(u.display_name, ''), u.username) AS name, coalesce(",
        minor!("u"),
        ", false) AS is_minor,
  EXISTS (SELECT 1 FROM parent_child_links l WHERE l.child_id = u.id AND ",
        guarded!("l", "u"),
        ") AS has_guardian
FROM users u WHERE u.id = $1"
    ),
};

row! {
    struct Holder { id: Id, is_proven: bool, can_answer: bool }
}

/// Anybody can sign up with an address, so having it means nothing until it is
/// proven.
const HOLDER: Query = Query {
    name: "who has an address, and whether it is theirs",
    sql: concat!("SELECT id, email_proven_at IS NOT NULL AS is_proven, NOT is_bot AND ", active!("u"), " AS can_answer FROM users u WHERE email = $1"),
};

pub async fn invite(cx: &Cx, me: Id) -> Answer {
    let mut body = cx.body().await?;
    let email = body.must("email", new_mail);
    body.done()?;
    ASKING.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    let db = cx.db.connection().await?;
    let child: Option<Child> = db.one(&CHILD, [(&me, Type::INT8)]).await?;
    let child = child.filter(|child| child.is_minor).ok_or_else(|| forbidden("Only accounts for people under 18 can invite a guardian."))?;
    if child.has_guardian {
        return Err(forbidden("Your account already has a guardian. Another parent or guardian can send you a request from their own account."));
    }
    if cx.mails.is_none() {
        return Err(bad_request(
            "This server can't send email, so guardians can't be invited by email. Ask your parent or guardian to send a request to your username from their own account (Parental Controls → Supervise a child account).",
        ));
    }
    if email == child.email.to_lowercase() {
        return Err(bad_request("That's your own email. Enter your parent or guardian's email."));
    }
    let wait = |wait| too_often(wait).saying("You can send up to 3 guardian invites a day. Try again tomorrow.");
    BY_A_CHILD.count(&cx.redis, &me.to_string()).await.map_err(wait)?;

    let holder: Option<Holder> = db.one(&HOLDER, [(&email, Type::TEXT)]).await?;
    // The address itself isn't to be found in Redis.
    let whose = kept(&email);
    match holder {
        // Whoever is banned, a bot, or somebody who is gone: nobody will answer.
        Some(Holder { can_answer: false, .. }) => {}
        Some(Holder { id, is_proven: true, .. }) => ask(cx, &db, me, id, &email, &whose).await?,
        holder => write_to(cx, child.name, holder.map(|holder| holder.id), email, &whose).await,
    }
    created(&With("status", &"pending"))
}

const LINKED: Query = Query {
    name: "whether a child has asked, or was asked",
    sql: "SELECT 1 FROM parent_child_links WHERE (parent_id, child_id) IN (($1, $2), ($2, $1)) AND status <> 'revoked'",
};
const HOLD: Query = Query { name: "hold an account with this address", sql: "SELECT 1 FROM users WHERE id = $1 AND email = $2 FOR UPDATE" };
/// One that is over begins anew. One that has begun since we looked is no wish
/// any more.
const ASK: Query = Query {
    name: "ask somebody to be a guardian",
    sql: "
INSERT INTO parent_child_links (parent_id, child_id, status, initiated_by) VALUES ($1, $2, 'pending', 'child')
ON CONFLICT (parent_id, child_id) DO UPDATE SET status = 'pending', initiated_by = 'child', created_at = $3, accepted_at = NULL, revoked_at = NULL
WHERE parent_child_links.status = 'revoked'",
};

/// It waits for them in their app.
async fn ask(cx: &Cx, db: &Connection, me: Id, guardian: Id, email: &str, whose: &str) -> Result<(), Refusal> {
    if db.any(&LINKED, [(&guardian, Type::INT8), (&me, Type::INT8)]).await? || WISHES.count(&cx.redis, whose).await.is_err() {
        return Ok(());
    }
    let tx = cx.db.begin().await?;
    lock(&tx, &format!("suplink:{}", me.min(guardian)), me.max(guardian)).await?;
    // With another address by now they would be shown to the child by that one.
    if tx.any(&HOLD, [(&guardian as _, Type::INT8), (&email, Type::TEXT)]).await? {
        tx.run(&ASK, [(&guardian as _, Type::INT8), (&me, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ)]).await?;
        must_still_be_there(&tx, &[me]).await?;
        tx.commit().await?;
    }
    Ok(())
}

/// Nobody has an account with it, or somebody of whom nobody knows whether it
/// is theirs. How long the mail takes would tell the child which.
async fn write_to(cx: &Cx, child: String, holder: Option<Id>, email: String, whose: &str) {
    let kind = if holder.is_some() { "confirm" } else { "signup" };
    if MAILS.count(&cx.redis, &format!("{kind}:{whose}")).await.is_ok() {
        let app = cx.app();
        cx.tasks.run(async move {
            if let Err(why) = send(&app, &child, holder, &email).await {
                log!(Warn, "guardian invite email failed", err = why.0);
            }
        });
    }
}

async fn send(app: &App, child: &str, holder: Option<Id>, email: &str) -> Result<(), Unsent> {
    let Some(mails) = &app.mails else { return Ok(()) };
    let confirm = match holder {
        // Only its owner can do something with the link: they have to be signed in.
        Some(holder) => match confirming(app, holder, email).await? {
            None => return Ok(()),
            link => link,
        },
        None => None,
    };
    let confirm = confirm.as_ref().map(|confirm| (confirm.link.as_str(), confirm.minutes));
    Ok(mails.send(email, &asked_to_supervise(child, &app.about.public_url, confirm)).await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mail::Mails;
    use crate::refusal::not_found;
    use serde_json::json;
    use std::sync::Arc;
    use zk_app::scene::Scene;

    /// 8850 is fourteen, and asks 8851.
    #[tokio::test]
    async fn only_whoever_still_has_the_address_is_asked() {
        const GONE: &str = "DELETE FROM users WHERE id IN (8850, 8851)";
        const THERE: &str = "INSERT INTO users (id, email, username, display_name, password_hash, email_proven_at, date_of_birth)
          SELECT id, id || '@example.test', 'u' || id, 'u', 'x', now(), now() - age FROM (VALUES (8850, interval '14 years'), (8851, interval '40 years')) people (id, age)";
        for (first, gone, is_asked) in [
            (["SELECT 1", "UPDATE users SET email = 'other8851@example.test' WHERE id = 8851"], false, false),
            (["SELECT 1 FROM users WHERE id = 8850 FOR UPDATE", "UPDATE users SET deleted_at = now() WHERE id = 8850"], true, false),
            (["SELECT 1", "SELECT 1 FROM users WHERE id = 8851 FOR UPDATE"], false, true),
            // They have begun already.
            (["SELECT 1", "INSERT INTO parent_child_links (parent_id, child_id, status) VALUES (8851, 8850, 'active')"], false, false),
        ] {
            let Some(mut scene) = Scene::with(&[GONE], &[THERE]).await else { return };
            let app = Arc::get_mut(&mut scene.app).unwrap();
            app.mails = Some(Mails::nowhere(app.outside.clone()));
            BY_A_CHILD.forget(&scene.app.redis, "8850").await;
            let told = scene.meanwhile(&first, invite(&scene.asked(&[], &json!({ "email": "8851@example.test" })), Id(8850))).await;
            assert_eq!(told.map(|reply| reply.body), if gone { Err(not_found("User")) } else { Ok(r#"{"status":"pending"}"#.into()) }, "{first:?}");
            let link = Query { name: "test", sql: "SELECT 1 FROM parent_child_links WHERE parent_id = 8851 AND child_id = 8850 AND status = 'pending'" };
            assert_eq!(scene.other.any(&link, []).await.unwrap(), is_asked, "{first:?}");
            scene.ends().await;
        }
        // The other one asks just now, and is the first to look whether they are linked.
        let Some(mut scene) = Scene::with(&[GONE], &[THERE]).await else { return };
        let app = Arc::get_mut(&mut scene.app).unwrap();
        app.mails = Some(Mails::nowhere(app.outside.clone()));
        scene.run(&["BEGIN", "SELECT pg_advisory_xact_lock(hashtextextended('suplink:8850:8851', 0))"]).await;
        BY_A_CHILD.forget(&scene.app.redis, "8850").await;
        let asks = scene.asked(&[], &json!({ "email": "8851@example.test" }));
        assert!(tokio::time::timeout(Duration::from_millis(400), invite(&asks, Id(8850))).await.is_err());
        scene.run(&["COMMIT"]).await;
        scene.ends().await;
    }
}
