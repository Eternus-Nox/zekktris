//! Who asks (apps/api/src/auth/middleware.ts).

use crate::refusal::{Refusal, token_expired, token_invalid, unauthenticated};
use crate::request::Cx;
use hyper::header;
use std::time::Duration;
use zk_core::id::Id;
use zk_core::js;
use zk_core::time::unix_ms;
use zk_core::token::Refused;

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
    cx.signed_in.set(Id(claims.user)).ok();
    Ok(SignIn { who: Id(claims.user), id: Id(claims.sign_in) })
}

/// No matter who.
pub async fn anyone(_: &Cx) -> Result<(), Refusal> {
    Ok(())
}
