//! Signing in and out (apps/api/src/routes/auth.ts, and the sessions in
//! routes/users.ts).

mod lost;
mod renewing;
mod sessions;

use crate::myself::Me;
use crate::refusal::{forbidden, invalid_credentials, too_often};
use crate::request::{Answer, Cx, Reply, just_ok, nothing, ok};
use crate::routes::{Route, routes};
use crate::rules::mail;
use crate::sign_ins::{SignedIn, by_token, count_address, end_that_of_cookie, only_if_live};
use crate::signin::{SignIn, account, anyone, sign_in};
use crate::{cookies, of_me, passwords, second_factor, sign_ins};
use hyper::StatusCode;
use std::time::Duration;
use zk_core::db::{Query, Type};
use zk_core::limits::Limit;
use zk_core::row;

pub static ROUTES: &[Route] = routes![
    POST "/api/v1/auth/login" => anyone(by_password),
    POST "/api/v1/auth/refresh" => anyone(renewing::renew),
    POST "/api/v1/auth/logout" => anyone(sign_out),
    POST "/api/v1/auth/disconnect-beacon" => anyone(closed_tab),
    POST "/api/v1/auth/intent-token" => sign_in(for_widgets),
    GET "/api/v1/users/@me/sessions" => sign_in(sessions::all),
    DELETE "/api/v1/users/@me/sessions" => sign_in(sessions::end_others),
    DELETE "/api/v1/users/@me/sessions/:id" => account(sessions::end_one),
];

const QUARTER: Duration = Duration::from_secs(15 * 60);
/// A house or a school has one address for all of its people.
const FROM_AN_ADDRESS: Limit = Limit { name: "login-ip", most: 50, within: QUARTER };
/// Wherever they come from.
const INTO_AN_ACCOUNT: Limit = Limit { name: "login-email", most: 10, within: QUARTER };
/// By somebody who has the password already.
const CODES: Limit = Limit { name: "login-2fa-user", most: 5, within: QUARTER };

row! {
    struct Account { password_hash: String, banned: bool, totp_enabled: bool }
}

const ACCOUNT: Query = Query {
    name: "an account by its mail",
    sql: concat!(
        "
SELECT u.password_hash, (u.banned_at IS NOT NULL AND (u.banned_until IS NULL OR u.banned_until > now())) AS banned, u.totp_enabled, ",
        of_me!(),
        " FROM users u WHERE u.email = $1 AND u.deleted_at IS NULL"
    ),
};

/// Nothing tells whether there is such an account: neither what is said nor
/// how long it takes.
async fn by_password(cx: &Cx, (): ()) -> Answer {
    let mut body = cx.body().await?;
    let (email, password, code) = (body.must("email", mail), body.text("password", 1..=1024), body.maybe_text("code", 1..=32));
    body.done()?;
    count_address(cx, &FROM_AN_ADDRESS).await?;
    INTO_AN_ACCOUNT.count(&cx.redis, &email).await.map_err(too_often)?;
    let found: Option<(Account, Me)> = cx.db.one(&ACCOUNT, [(&email, Type::TEXT)]).await?;
    let Some((account, me)) = found else {
        passwords::fits_nobody(&password).await;
        return Err(invalid_credentials());
    };
    if !passwords::fits(&password, &account.password_hash).await {
        return Err(invalid_credentials());
    }
    if account.banned {
        return Err(forbidden("This account has been disabled"));
    }
    if account.totp_enabled {
        // Whoever has only the password could go on guessing codes if this
        // didn't count as a try. The app asks for a code and comes again.
        let Some(code) = code else {
            return Ok(Reply { status: StatusCode::UNAUTHORIZED, body: r#"{"requires2FA":true}"#.into(), ..Reply::default() });
        };
        let whose = me.id.to_string();
        CODES.count(&cx.redis, &whose).await.map_err(too_often)?;
        if !second_factor::fits(cx, me.id, &code).await? {
            return Err(invalid_credentials());
        }
        CODES.forget(&cx.redis, &whose).await;
    }
    INTO_AN_ACCOUNT.forget(&cx.redis, &email).await;
    let access = sign_ins::sign_in(cx, me.id, &account.password_hash).await?;
    log!(Info, "user login", userId = me.id);
    ok(&SignedIn { user: &me, access })
}

/// Whoever signs out wants to have no session. If it had ended already, that is
/// what they get.
async fn sign_out(cx: &Cx, (): ()) -> Answer {
    if end_that_of_cookie(cx).await? {
        cx.set_cookie(cx.cookies.without());
    }
    just_ok()
}

/// Said by a browser while it closes a tab: its connection doesn't have to
/// time out then. Nobody hears the answer.
async fn closed_tab(cx: &Cx, (): ()) -> Answer {
    if let Some(token) = cookies::refresh_token(&cx.head.headers)
        && let Ok(Some(session)) = by_token(cx, &token).await
    {
        crate::sessions::disconnect_session(cx, session.user_id, session.id);
    }
    nothing()
}

/// Apps come for one when they start, if theirs is missing or old.
const FOR_WIDGETS: Limit = Limit { name: "intent-token-user", most: 30, within: Duration::from_secs(60 * 60) };

async fn for_widgets(cx: &Cx, me: SignIn) -> Answer {
    FOR_WIDGETS.count(&cx.redis, &me.who.to_string()).await.map_err(too_often)?;
    // It is good for a month.
    only_if_live(cx, &me).await?;
    ok(&cx.tokens.for_widgets(me.who, me.id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::somebody::{gone, somebody, there_is};
    use serde_json::json;
    use std::time::Instant;
    use zk_app::scene::Scene;

    /// Or anybody could find out who has one.
    #[tokio::test]
    async fn it_takes_as_long_if_there_is_no_such_account() {
        let Some(scene) = Scene::with(&[gone!(7210)], &[somebody!(7210)]).await else { return };
        let mut hash = Duration::MAX;
        for _ in 0..3 {
            let started = Instant::now();
            passwords::fits_nobody("wrong").await;
            hash = hash.min(started.elapsed());
        }
        for email in ["7210@example.test", "nobody@example.test"] {
            let started = Instant::now();
            let told = by_password(&scene.asked(&[], &json!({ "email": email, "password": "wrong" })), ()).await;
            assert_eq!(told.map(|reply| reply.body), Err(invalid_credentials()), "{email}");
            // All the rest takes much less than that.
            assert!(started.elapsed() > hash / 4, "{email}");
        }
        scene.ends().await;
    }

    /// Their password is right when they send it.
    #[tokio::test]
    async fn whoever_is_shut_out_in_this_moment_does_not_get_in() {
        for (shut_out, gets_in) in [
            ("UPDATE users SET password_hash = 'theirs' WHERE id = 7213", false),
            ("UPDATE users SET banned_at = now() WHERE id = 7213", false),
            ("UPDATE users SET deleted_at = now() WHERE id = 7213", false),
            ("UPDATE users SET bio = 'hello' WHERE id = 7213", true),
        ] {
            let Some(scene) = Scene::with(&[gone!(7213)], &[somebody!(7213)]).await else { return };
            let cx = scene.asked(&[], &json!({ "email": "7213@example.test", "password": "correct horse" }));
            let told = scene.meanwhile(&["SELECT 1 FROM users WHERE id = 7213 FOR UPDATE", shut_out], by_password(&cx, ())).await;
            assert_eq!((told.is_ok(), cx.cookie().is_some()), (gets_in, gets_in), "{shut_out}");
            assert_eq!(there_is(&scene, "SELECT 1 FROM sessions WHERE user_id = 7213 AND revoked_at IS NULL").await, gets_in, "{shut_out}");
            scene.ends().await;
        }
    }
}
