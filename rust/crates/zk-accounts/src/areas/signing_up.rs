//! Signing up (apps/api/src/routes/auth.ts and auth/signup.ts).

use crate::addresses::mail_confirming;
use crate::age::date_of_birth;
use crate::badges::CATALOG;
use crate::first_admin;
use crate::myself::Me;
use crate::names::{display_name, username};
use crate::of_me;
use crate::passwords;
use crate::refusal::{Refusal, bad_request, conflict, forbidden};
use crate::request::{Answer, Cx, created};
use crate::routes::{Route, routes};
use crate::rules::{new_mail, new_password, trimmed};
use crate::sign_ins::{SignedIn, count_address, sign_in};
use crate::signin::anyone;
use crate::words::must_be_decent;
use std::time::Duration;
use zk_core::db::{Query, Type};
use zk_core::limits::Limit;

pub static ROUTES: &[Route] = routes![
    POST "/api/v1/auth/register" => anyone(sign_up),
];

const FROM_AN_ADDRESS: Limit = Limit { name: "register-ip", most: 5, within: Duration::from_secs(60 * 60) };

/// `$1`, for whoever has the address `$2`.
macro_rules! of_a_good_code {
    () => {
        " WHERE code = $1 AND uses < max_uses AND (expires_at IS NULL OR expires_at > now()) AND (email IS NULL OR email = $2)"
    };
}

const IS_GOOD: Query = Query { name: "is a signup code good", sql: concat!("SELECT 1 FROM signup_codes", of_a_good_code!()) };
const USE_UP: Query = Query { name: "use a signup code", sql: concat!("UPDATE signup_codes SET uses = uses + 1", of_a_good_code!(), " RETURNING 1") };

fn is_no_good() -> Refusal {
    forbidden("Signup code is invalid, expired, or already used")
}

/// They have said how old they are, and only the staff can change that. There
/// is nothing that they could have earned yet, so whatever they earn is news.
const SIGN_UP: Query = Query {
    name: "sign up",
    sql: concat!(
        "
INSERT INTO users AS u (id, email, username, display_name, password_hash, date_of_birth, dob_locked, email_verified, achievements_seeded, achievements_catalog)
VALUES ($1, $2, $3, $4, $5, $6::text::date, true, $7, true, $8) RETURNING ",
        of_me!()
    ),
};

const HAS_MAIL: Query = Query { name: "is an address taken", sql: "SELECT 1 FROM users WHERE email = $1" };

async fn sign_up(cx: &Cx, (): ()) -> Answer {
    let mut body = cx.body().await?;
    let (email, name, shown) = (body.must("email", new_mail), body.must("username", username), body.must("displayName", display_name));
    let (password, born) = (body.must("password", new_password), body.must("dateOfBirth", date_of_birth));
    let code = body.maybe("code", trimmed(1..=64));
    body.done()?;
    count_address(cx, &FROM_AN_ADDRESS).await?;
    let code = match cx.about.registration.as_str() {
        "closed" => return Err(forbidden("Registration is disabled on this server")),
        "invite-only" => Some(code.ok_or_else(|| bad_request("A signup code is required"))?),
        _ => None,
    };
    let db = cx.db.connection().await?;
    // First of all: who may not sign up needn't hear what is taken or not
    // allowed here.
    if let Some(code) = &code
        && !db.any(&IS_GOOD, [(code, Type::TEXT), (&email, Type::TEXT)]).await?
    {
        return Err(is_no_good());
    }
    must_be_decent(&db, &name, "That username contains a word that isn’t allowed.").await?;
    must_be_decent(&db, &shown, "That display name contains a word that isn’t allowed.").await?;
    let hash = passwords::hash(&password).await;

    let tx = cx.db.begin().await?;
    if let Some(code) = &code
        && !tx.any(&USE_UP, [(code, Type::TEXT), (&email, Type::TEXT)]).await?
    {
        return Err(is_no_good());
    }
    // Without mail nobody could ever confirm it. That shows nothing about whose
    // it is, so `email_proven_at` stays empty.
    let counts_as_confirmed = cx.mails.is_none();
    let account = [
        (&cx.ids.next() as _, Type::INT8),
        (&email as _, Type::TEXT),
        (&name as _, Type::TEXT),
        (&shown as _, Type::TEXT),
        (&hash as _, Type::TEXT),
        (&born as _, Type::TEXT),
        (&counts_as_confirmed as _, Type::BOOL),
        (&CATALOG as _, Type::INT4),
    ];
    let made: Option<Me> = match tx.one(&SIGN_UP, account).await {
        Err(why) if why.is_taken() => {
            // The code is as good as before.
            drop(tx);
            let has_mail = db.any(&HAS_MAIL, [(&email, Type::TEXT)]).await?;
            return Err(conflict(if has_mail { "Email is already registered" } else { "Username is already taken" }));
        }
        made => made?,
    };
    let mut me = made.expect("a row that was inserted");
    tx.commit().await?;

    let who = me.id;
    if counts_as_confirmed {
        me.is_admin = first_admin::made(cx, who).await;
    } else {
        // They needn't wait for the mail server, and can ask for another one.
        let app = cx.app();
        cx.tasks.run(async move {
            if let Err(why) = mail_confirming(&app, who, &email).await {
                log!(Error, "signup verification email failed — account created but unverified", userId = who, err = why.0);
            }
        });
    }
    let access = sign_in(cx, who, &hash).await?;
    log!(Info, "user registered", userId = who);
    created(&SignedIn { user: &me, access })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::somebody::{gone, somebody, there_is};
    use serde_json::json;
    use std::sync::Arc;
    use zk_app::scene::Scene;

    #[tokio::test]
    async fn an_account_uses_a_code_up_and_nothing_else_does() {
        const GONE: [&str; 3] = [gone!(7221), "DELETE FROM users WHERE username = 'n7221'", "DELETE FROM signup_codes WHERE code = 'zk-7221'"];
        let Some(mut scene) = Scene::with(&GONE, &["INSERT INTO signup_codes (code) VALUES ('zk-7221')"]).await else { return };
        Arc::get_mut(&mut scene.app).unwrap().about.registration = "invite-only".into();
        let mut wishes = json!({
            "email": "n7221@example.test", "username": "n7221", "displayName": "n", "password": "correct horse", "dateOfBirth": "1990-01-02", "code": "zk-7221",
        });
        // Somebody else is a moment before them.
        for (what, theirs, said) in [("username", "u7221", "Username is already taken"), ("email", "7221@example.test", "Email is already registered")] {
            let mut wishes = wishes.clone();
            wishes[what] = json!(theirs);
            let told = scene.meanwhile(&[somebody!(7221)], sign_up(&scene.asked(&[], &wishes), ())).await;
            assert_eq!(told.err(), Some(conflict(said)));
            scene.run(&[gone!(7221)]).await;
        }
        let is_new = "SELECT 1 FROM users WHERE username = 'n7221'";
        for (first, gets_in) in [("SELECT 1 FROM signup_codes WHERE code = 'zk-7221' FOR UPDATE", true), ("UPDATE signup_codes SET uses = uses + 1 WHERE code = 'zk-7221'", false)] {
            let told = scene.meanwhile(&[first], sign_up(&scene.asked(&[], &wishes), ())).await;
            assert_eq!(told.map(|_| ()), if gets_in { Ok(()) } else { Err(is_no_good()) });
            assert!(there_is(&scene, "SELECT 1 FROM signup_codes WHERE code = 'zk-7221' AND uses = 1").await);
            assert_eq!(there_is(&scene, is_new).await, gets_in);
            scene.run(&["DELETE FROM users WHERE username = 'n7221'", "UPDATE signup_codes SET uses = 0 WHERE code = 'zk-7221'"]).await;
        }
        // Where everybody may, codes mean nothing.
        Arc::get_mut(&mut scene.app).unwrap().about.registration = "open".into();
        wishes["code"] = json!("unknown");
        assert!(sign_up(&scene.asked(&[], &wishes), ()).await.is_ok() && there_is(&scene, is_new).await);
        scene.ends().await;
    }
}
