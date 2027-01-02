//! A device on which somebody signs in, and what it shows of that later
//! (apps/api/src/auth/sessions.ts).

use crate::active;
use crate::app::App;
use crate::device::{self, Device};
use crate::myself::Me;
use crate::refusal::{Refusal, forbidden, invalid_credentials, too_often};
use crate::request::{Cx, header};
use crate::signin::{SignIn, is_live, must_still_be};
use crate::tokens::Access;
use crate::{cookies, of_me, sessions};
use serde::Serialize;
use zk_core::db::{Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::row;

row! {
    pub struct Session { pub id: Id, pub user_id: Id }
}

const BY_TOKEN: Query = Query {
    name: "a session by its token",
    sql: "SELECT id, user_id FROM sessions WHERE refresh_token_hash = $1 AND revoked_at IS NULL AND expires_at > now()",
};

/// Whose token this is.
pub async fn by_token(app: &App, token: &str) -> Result<Option<Session>, Failed> {
    app.db.one(&BY_TOKEN, [(&app.tokens.kept(token), Type::TEXT)]).await
}

row! {
    pub struct Renewed { pub id: Id, pub user_id: Id, pub last_used_at: Millis }
}

const BY_TOKEN_BEFORE: Query = Query {
    name: "a session by the token before",
    sql: "SELECT id, user_id, last_used_at FROM sessions WHERE previous_refresh_token_hash = $1 AND revoked_at IS NULL LIMIT 1",
};

/// Whose token this was until the last renewal. What can't be one of ours isn't
/// looked for: there is no index to find it by.
pub async fn by_token_before(app: &App, token: &str) -> Result<Option<Renewed>, Failed> {
    let ours = token.len() == 43 && token.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if !ours {
        return Ok(None);
    }
    app.db.one(&BY_TOKEN_BEFORE, [(&app.tokens.kept(token), Type::TEXT)]).await
}

/// The session that was signed out in a browser, by its id. The cookie alone
/// doesn't say: it is the browser's, for all of its tabs, and by the time we
/// hear of a sign-out it can be the next person's.
const ENDED: &str = "x-ended-session";

/// Ends the session that a browser or an app has a cookie of. `false` if the
/// page has named another one.
pub async fn end_that_of_cookie(cx: &Cx) -> Result<bool, Failed> {
    let Some(token) = cookies::refresh_token(&cx.head.headers) else { return Ok(true) };
    // A renewal that is still on its way has replaced the token already. It is
    // the same session that is signed out.
    let session = match by_token(cx, &token).await? {
        Some(session) => Some(session.id),
        None => by_token_before(cx, &token).await?.map(|session| session.id),
    };
    let Some(session) = session else { return Ok(true) };
    if header(&cx.head.headers, ENDED).is_some_and(|named| named != session.to_string()) {
        return Ok(false);
    }
    sessions::end(cx, session).await.map(|()| true)
}

const BEGIN: Query = Query {
    name: "begin a session",
    sql: "INSERT INTO sessions (id, user_id, refresh_token_hash, user_agent, ip_address, expires_at, app) VALUES ($1, $2, $3, $4, $5, $6, $7)",
};

/// Whether nobody has shut them out, by another password or a ban.
const STILL_WELCOME: Query = Query {
    name: "is somebody still welcome",
    sql: concat!("SELECT 1 FROM users WHERE id = $1 AND password_hash = $2 AND ", active!("users")),
};

/// Signs somebody in on the device that asks. If somebody signed out there and
/// we haven't heard of it yet, their session ends with that: its cookie, by
/// which it could still be ended, is replaced. (Not without being told: Safari
/// gives a copy of its cookie to a web app that is put on the Home Screen, and
/// stays signed in.)
///
/// `password_hash` is what was kept of their password when they showed who they
/// are, by whatever.
pub async fn sign_in(cx: &Cx, who: Id, password_hash: &str) -> Result<Access, Refusal> {
    sign_in_by(cx, who, password_hash, None).await
}

/// The same with the word of another session of theirs, `by`.
pub async fn sign_in_by(cx: &Cx, who: Id, password_hash: &str, by: Option<Id>) -> Result<Access, Refusal> {
    if cx.head.headers.contains_key(ENDED) {
        end_that_of_cookie(cx).await?;
    }
    let (id, next, ends) = (cx.ids.next(), cx.tokens.refresh(), cx.tokens.refresh_ends());
    let Device { agent, address } = Device::of(&cx.head.headers);
    let app = device::app(&cx.head.headers);
    let begun = cx.db.run(
        &BEGIN,
        [
            (&id as _, Type::INT8), (&who, Type::INT8), (&next.kept, Type::TEXT), (&agent, Type::TEXT), (&address, Type::TEXT),
            (&ends, Type::TIMESTAMPTZ), (&app, Type::TEXT),
        ],
    );
    begun.await?;
    // Whoever shuts them out ends all of their sessions, if need be after another
    // password or a ban. Either they find this one as well, or we find what they
    // did. The password alone doesn't say it: with the word of another session it
    // is read after that was given, and it can stay the same.
    let is_welcome = cx.db.any(&STILL_WELCOME, [(&who as _, Type::INT8), (&password_hash, Type::TEXT)]).await?
        && match by {
            Some(id) => is_live(&cx.db.connection().await?, &SignIn { who, id }).await?,
            None => true,
        };
    if !is_welcome {
        sessions::end(cx, id).await?;
        return Err(invalid_credentials());
    }
    cx.set_cookie(cx.cookies.with(&next.token));
    Ok(cx.tokens.access(who, id))
}

/// What an app gets that has signed somebody in.
#[derive(Serialize)]
pub struct SignedIn<'a> {
    pub user: &'a Me,
    #[serde(flatten)]
    pub access: Access,
}

row! {
    struct Account { banned: bool, password_hash: String }
}

const ACCOUNT: Query = Query {
    name: "an account by its id",
    sql: concat!(
        "SELECT (u.banned_at IS NOT NULL AND (u.banned_until IS NULL OR u.banned_until > now())) AS banned, u.password_hash, ",
        of_me!(),
        " FROM users u WHERE u.id = $1 AND u.deleted_at IS NULL"
    ),
};

/// Somebody who needs no password here: they have shown something else. With
/// what is kept of it. `None` if they have gone since.
pub async fn known(cx: &Cx, who: Id) -> Result<Option<(Me, String)>, Refusal> {
    match cx.db.one(&ACCOUNT, [(&who, Type::INT8)]).await? {
        Some((Account { banned: true, .. }, _)) => Err(forbidden("This account has been disabled")),
        found => Ok(found.map(|(account, me): (Account, Me)| (me, account.password_hash))),
    }
}

/// For something that is good for longer than the token that goes with each
/// request, or lets another device in. That token is good for a few minutes
/// after its session has ended.
pub async fn only_if_live(cx: &Cx, me: &SignIn) -> Result<(), Refusal> {
    must_still_be(&cx.db.connection().await?, me).await
}

/// Counts the address that asks.
pub async fn count_address(cx: &Cx, limit: &Limit) -> Result<(), Refusal> {
    match Device::of(&cx.head.headers).counted_as() {
        Some(address) => limit.count(&cx.redis, &address).await.map_err(too_often),
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::somebody::{gone, somebody};
    use zk_app::scene::Scene;

    /// There is no index for it, and signing out needs no session.
    #[tokio::test]
    async fn looks_only_for_what_can_be_ours() {
        const SESSION: &str = "INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at) VALUES (7201, 7201, '7201', now())";
        const BEFORE: Query = Query { name: "test: its token before", sql: "UPDATE sessions SET previous_refresh_token_hash = $1 WHERE id = 7201" };
        let Some(scene) = Scene::with(&[gone!(7201)], &[somebody!(7201), SESSION]).await else { return };
        let ours = scene.app.tokens.refresh().token;
        for (token, found) in [(ours.as_str(), true), ("a", false), (&ours[1..], false), (&format!("{ours}a"), false), (&format!("{}+", &ours[1..]), false)] {
            scene.other.run(&BEFORE, [(&scene.app.tokens.kept(token), Type::TEXT)]).await.unwrap();
            assert_eq!(by_token_before(&scene.app, token).await.unwrap().is_some(), found, "{token}");
        }
        scene.ends().await;
    }
}
