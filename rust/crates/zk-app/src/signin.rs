//! Who asks (apps/api/src/auth/middleware.ts).

use crate::active;
use crate::refusal::{Refusal, token_expired, token_invalid, unauthenticated};
use crate::request::Cx;
use hyper::header;
use std::time::Duration;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;
use zk_core::js;
use zk_core::time::unix_ms;
use zk_core::token::Refused;

#[derive(Clone, Copy)]
pub struct SignIn {
    pub who: Id,
    pub id: Id,
}

/// Someone signed in to an app.
pub async fn person(cx: &Cx) -> Result<Id, Refusal> {
    Ok(sign_in(cx).await?.who)
}

/// The same, where it matters on which of their devices.
pub async fn sign_in(cx: &Cx) -> Result<SignIn, Refusal> {
    let sent = cx.head.headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok());
    let token = sent.and_then(|v| v.strip_prefix("Bearer ")).map(js::trim).filter(|t| !t.is_empty());
    let claims = cx.verifier.read(token.ok_or_else(|| unauthenticated("Authentication required"))?, unix_ms()).map_err(|why| match why {
        Refused::Expired => token_expired(),
        Refused::Invalid => token_invalid("Access token is invalid"),
        Refused::Malformed => token_invalid("Access token is malformed"),
    })?;
    // Who signed out has a token that is good for a few minutes more. Without
    // Redis it stays good: better than locking everyone out.
    let signed_out = format!("zekktris:revoked:session:{}", claims.sign_in);
    let answer = cx.redis.ask(&["EXISTS", &signed_out], Duration::from_secs(1)).await;
    if answer.is_ok_and(|n| n.int() == Some(1)) {
        return Err(token_invalid("Session revoked"));
    }
    let me = SignIn { who: Id(claims.user), id: Id(claims.sign_in) };
    cx.signed_in.set(me).ok();
    Ok(me)
}

const LIVE: Query = Query {
    name: "is the sign-in still good",
    sql: concat!(
        "
SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id
WHERE s.id = $1 AND u.id = $2 AND s.revoked_at IS NULL AND s.expires_at > now() AND ",
        active!("u")
    ),
};

/// Whether it has neither been ended nor run out, and the account may be used.
/// A token says nothing about what happened since it was made.
pub async fn is_live(db: &Connection, me: &SignIn) -> Result<bool, Failed> {
    db.any(&LIVE, [(&me.id, Type::INT8), (&me.who, Type::INT8)]).await
}

/// Someone signed in, or nobody. A sign-in that is no good is refused as
/// anywhere: the app gets itself a new one then.
pub async fn anyone_signed_in(cx: &Cx) -> Result<Option<Id>, Refusal> {
    match cx.head.headers.get(header::AUTHORIZATION) {
        Some(token) if !token.is_empty() => person(cx).await.map(Some),
        _ => Ok(None),
    }
}

/// No matter who.
pub async fn anyone(_: &Cx) -> Result<(), Refusal> {
    Ok(())
}

/// For what lasts longer than a request, once it has begun, and for a request
/// that took its time: a ban ends the sign-in, and then only what it finds.
pub async fn must_still_be(db: &Connection, me: &SignIn) -> Result<(), Refusal> {
    if is_live(db, me).await? { Ok(()) } else { Err(token_invalid("Session revoked")) }
}
