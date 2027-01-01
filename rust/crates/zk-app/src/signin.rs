//! Who asks (apps/api/src/auth/middleware.ts).
//!
//! Each route names one of these, and so says who may use it. Without a bot in
//! mind that is `person`, which lets none in.

use crate::refusal::{Refusal, forbidden, token_expired, token_invalid, unauthenticated};
use crate::request::{Cx, content_type, header};
use crate::{active, works};
use sha2::{Digest as _, Sha256};
use std::time::Duration;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;
use zk_core::time::unix_ms;
use zk_core::token::{Claims, For, Refused};
use zk_core::{hex, js};

#[derive(Clone, Copy)]
pub struct Caller {
    pub who: Id,
    pub by: Known,
}

/// How we know who asks.
#[derive(Clone, Copy)]
pub enum Known {
    /// They have signed in to an app, and this is that sign-in.
    SignIn(Id),
    /// A bot has one token for all it does. The hash of it.
    Bot([u8; 32]),
    /// It is Siri, a widget, a watch or the share sheet, on a phone where they have
    /// signed in. Good for a month, and for three things.
    Siri { sign_in: Id, sends_files: bool },
}

#[derive(Clone, Copy)]
pub struct SignIn {
    pub who: Id,
    pub id: Id,
}

// ── Who may use a route ─────────────────────────────────────────────────────

/// No matter who.
pub async fn anyone(_: &Cx) -> Result<(), Refusal> {
    Ok(())
}

/// Someone signed in to an app.
pub async fn person(cx: &Cx) -> Result<Id, Refusal> {
    Ok(sign_in(cx).await?.who)
}

/// The same, where it matters on which of their devices.
pub async fn sign_in(cx: &Cx) -> Result<SignIn, Refusal> {
    let Caller { who, by } = caller(cx).await?;
    if let Known::SignIn(id) = by { Ok(SignIn { who, id }) } else { Err(forbidden("This endpoint requires a user session")) }
}

/// A person, or a bot, which then may do what it may do as the member or the
/// friend that it is.
pub async fn account(cx: &Cx) -> Result<Id, Refusal> {
    Ok(caller(cx).await?.who)
}

/// The same, where it matters how we know them.
pub async fn caller(cx: &Cx) -> Result<Caller, Refusal> {
    let me = known(cx).await?;
    if let Known::Siri { .. } = me.by { Err(forbidden(NOT_FOR_SIRI)) } else { Ok(me) }
}

const NOT_FOR_SIRI: &str = "An intent token can only list DMs, send a DM or poke";

/// Siri as well.
pub async fn siri_too(cx: &Cx) -> Result<Id, Refusal> {
    let me = siri_with_files(cx).await?;
    let is_siri = matches!(me.by, Known::Siri { .. });
    if is_siri && has_files(cx) { Err(forbidden("An intent token can only upload files with a message")) } else { Ok(me.who) }
}

/// Siri as well, and the share sheet with what somebody shares.
pub async fn siri_with_files(cx: &Cx) -> Result<Caller, Refusal> {
    let me = known(cx).await?;
    match me.by {
        Known::Siri { .. } if !cx.has_numbers_for_ids() => Err(forbidden(NOT_FOR_SIRI)),
        Known::Siri { sends_files: false, .. } if has_files(cx) => Err(forbidden("An intent token can only send a JSON message")),
        _ => Ok(me),
    }
}

/// However that is written, and whether or not it would be read as one.
fn has_files(cx: &Cx) -> bool {
    content_type(&cx.head.headers).to_ascii_lowercase().contains("multipart/")
}

/// Someone signed in, or nobody. A sign-in that is no good is refused as
/// anywhere: the app gets itself a new one then.
pub async fn anyone_signed_in(cx: &Cx) -> Result<Option<Id>, Refusal> {
    if header(&cx.head.headers, "authorization").is_some_and(|sent| !sent.is_empty()) { account(cx).await.map(Some) } else { Ok(None) }
}

// ── Who it is ───────────────────────────────────────────────────────────────

async fn known(cx: &Cx) -> Result<Caller, Refusal> {
    let sent = header(&cx.head.headers, "authorization").unwrap_or_default();
    let (kind, token) = sent.split_once(' ').unwrap_or_default();
    let me = match (kind, js::trim(token)) {
        (_, "") => None,
        ("Bearer", token) => {
            let (claims, _) = signed(cx, For::Apps, token).await?;
            Some(Caller { who: Id(claims.user), by: Known::SignIn(Id(claims.sign_in)) })
        }
        ("Intent", token) => {
            let (claims, sends_files) = signed(cx, For::Siri, token).await?;
            let me = SignIn { who: Id(claims.user), id: Id(claims.sign_in) };
            // In a month much can happen.
            must_still_be(&cx.db.connection().await?, &me).await?;
            Some(Caller { who: me.who, by: Known::Siri { sign_in: me.id, sends_files } })
        }
        ("Bot", token) if token.starts_with("zkbot_") => {
            let hash = Sha256::digest(token).into();
            bot(&cx.db.connection().await?, &hash).await?.map(|who| Caller { who, by: Known::Bot(hash) })
        }
        _ => None,
    };
    let me = me.ok_or_else(|| unauthenticated("Authentication required"))?;
    cx.caller.set(me).ok();
    Ok(me)
}

/// By us, and whoever it is for hasn't signed out since. Also whether they may
/// send files with it.
async fn signed(cx: &Cx, what: For, token: &str) -> Result<(Claims, bool), Refusal> {
    let name = if what == For::Apps { "Access" } else { "Intent" };
    let (claims, sends_files) = cx.verifier.read_for(what, token, unix_ms()).map_err(|why| match why {
        Refused::Expired => token_expired(&format!("{name} token has expired")),
        Refused::Invalid => token_invalid(&format!("{name} token is invalid")),
        Refused::Malformed => token_invalid(&format!("{name} token is malformed")),
    })?;
    // An app's is good for a few minutes more. Without Redis it stays good: better
    // than locking everyone out.
    let signed_out = format!("zekktris:revoked:session:{}", claims.sign_in);
    let answer = cx.redis.ask(&["EXISTS", &signed_out], Duration::from_secs(1)).await;
    if answer.is_ok_and(|n| n.int() == Some(1)) { Err(token_invalid("Session revoked")) } else { Ok((claims, sends_files)) }
}

const BOT: Query = Query {
    name: "a bot by its token",
    sql: concat!("SELECT bot.id FROM users bot JOIN users owner ON owner.id = bot.bot_owner_id WHERE bot.bot_token_hash = $1 AND ", works!()),
};

/// Nobody hears why it doesn't work.
async fn bot(db: &Connection, hash: &[u8; 32]) -> Result<Option<Id>, Failed> {
    db.one(&BOT, [(&hex::of(hash), Type::TEXT)]).await
}

// ── Whether they still are ──────────────────────────────────────────────────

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

/// For what lasts longer than a request, once it has begun, and for a request
/// that took its time: a ban ends the sign-in, and then only what it finds.
pub async fn must_still_be(db: &Connection, me: &SignIn) -> Result<(), Refusal> {
    if is_live(db, me).await? { Ok(()) } else { Err(token_invalid("Session revoked")) }
}

impl Caller {
    /// The same for a bot, too: its token may have been replaced by another.
    pub async fn must_still_be(&self, db: &Connection) -> Result<(), Refusal> {
        match self.by {
            Known::SignIn(id) | Known::Siri { sign_in: id, .. } => must_still_be(db, &SignIn { who: self.who, id }).await,
            Known::Bot(hash) if bot(db, &hash).await?.is_some() => Ok(()),
            Known::Bot(_) => Err(unauthenticated("Authentication required")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scene::Scene;
    use crate::upload::Upload;
    use hyper::Request;
    use serde_json::json;

    const WHO: Id = Id(7751);
    const ROBOT: Id = Id(7752);
    /// Somebody who is signed in, and a bot of theirs.
    const THERE: [&str; 3] = [
        "INSERT INTO users (id, email, username, display_name, password_hash) SELECT n, n || '@x', 'u' || n, 'u', 'x' FROM unnest('{7751,7752}'::int8[]) n",
        "INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at) VALUES (7751, 7751, 'h7751', now() + interval '1 day')",
        "UPDATE users SET is_bot = true, bot_owner_id = 7751, bot_token_hash = encode(sha256('zkbot_x'), 'hex') WHERE id = 7752",
    ];
    const GONE: [&str; 1] = ["DELETE FROM users WHERE id IN (7751, 7752)"];

    const JSON: &str = "application/json";
    const FILES: &str = "Multipart/Form-Data; boundary=x";

    fn asked(scene: &Scene, token: &str, kind: &str) -> Cx {
        let request = Request::post("/").header("authorization", token).header("content-type", kind);
        Cx::new(scene.app.clone(), request.body(()).unwrap().into_parts().0, Vec::new(), Upload::none())
    }

    fn siris(scene: &Scene, more: serde_json::Value, seconds: u64) -> String {
        let mut claims = json!({ "sid": WHO, "sub": WHO });
        claims.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        format!("Intent {}", scene.app.tokens.signed(For::Siri, seconds, claims).0)
    }

    /// For each kind of route who it is, or what they are told.
    async fn let_in(scene: &Scene, token: &str, kind: &str) -> [Result<Id, String>; 4] {
        let said = |answer: Result<Id, Refusal>| answer.map_err(|why| format!("{} {}", why.status.as_u16(), why.said()));
        let cx = asked(scene, token, kind);
        [said(person(&cx).await), said(account(&cx).await), said(siri_too(&cx).await), said(siri_with_files(&cx).await.map(|me| me.who))]
    }

    #[tokio::test]
    async fn each_route_lets_in_whom_it_is_for() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let no = |why: &str| Err(why.to_owned());
        let nobody = || no("401 Authentication required");
        for token in ["", "Bearer", "Bearer ", "bearer x", "Bot ", "Bot x", "Bot zkbot_y", "Intent  ", "Basic x", "x"] {
            assert_eq!(let_in(&scene, token, JSON).await, [nobody(), nobody(), nobody(), nobody()], "{token}");
        }
        for (token, why) in [("Bearer x", "401 Access token is invalid"), ("Intent x", "401 Intent token is invalid")] {
            assert_eq!(let_in(&scene, token, JSON).await, [no(why), no(why), no(why), no(why)]);
        }
        let theirs = scene.token_of(WHO);
        for kind in [JSON, FILES] {
            assert_eq!(let_in(&scene, &theirs, kind).await, [Ok(WHO), Ok(WHO), Ok(WHO), Ok(WHO)]);
            assert_eq!(let_in(&scene, "Bot  zkbot_x ", kind).await, [no("403 This endpoint requires a user session"), Ok(ROBOT), Ok(ROBOT), Ok(ROBOT)]);
        }
        // One isn't taken for the other.
        let (_, of_an_app) = theirs.split_once(' ').unwrap();
        assert_eq!(let_in(&scene, &format!("Intent {of_an_app}"), JSON).await[2], no("401 Intent token is invalid"));
        let siri = siris(&scene, json!({ "upl": true }), 60);
        assert_eq!(let_in(&scene, &siri.replace("Intent", "Bearer"), JSON).await[0], no("401 Access token is invalid"));

        let three = || no("403 An intent token can only list DMs, send a DM or poke");
        assert_eq!(let_in(&scene, &siri, JSON).await, [three(), three(), Ok(WHO), Ok(WHO)]);
        assert_eq!(let_in(&scene, &siri, FILES).await, [three(), three(), no("403 An intent token can only upload files with a message"), Ok(WHO)]);
        // From before there were files, or nearly so.
        let only_text = || no("403 An intent token can only send a JSON message");
        for more in [json!({}), json!({ "upl": "true" }), json!({ "upl": 1 })] {
            let old = siris(&scene, more, 60);
            assert_eq!(let_in(&scene, &old, JSON).await, [three(), three(), Ok(WHO), Ok(WHO)]);
            assert_eq!(let_in(&scene, &old, FILES).await, [three(), three(), only_text(), only_text()]);
        }
        let over = || no("401 Intent token has expired");
        assert_eq!(let_in(&scene, &siris(&scene, json!({}), 0), JSON).await, [over(), over(), over(), over()]);
        // An app finds out within minutes, and Siri at once.
        scene.run(&["UPDATE sessions SET revoked_at = now() WHERE id = 7751"]).await;
        let signed_out = || no("401 Session revoked");
        assert_eq!(let_in(&scene, &siri, JSON).await, [signed_out(), signed_out(), signed_out(), signed_out()]);
        assert_eq!(let_in(&scene, &theirs, JSON).await[0], Ok(WHO));
        scene.ends().await;
    }

    #[tokio::test]
    async fn a_bot_works_as_long_as_it_has_this_token_and_somebody_behind_it() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let cx = asked(&scene, "Bot zkbot_x", JSON);
        let me = caller(&cx).await.ok().unwrap();
        for (no_more, again) in [
            ("UPDATE users SET bot_token_hash = 'another' WHERE id = 7752", "UPDATE users SET bot_token_hash = encode(sha256('zkbot_x'), 'hex') WHERE id = 7752"),
            ("UPDATE users SET banned_at = now() WHERE id = 7752", "UPDATE users SET banned_until = now() WHERE id = 7752"),
            ("UPDATE users SET deleted_at = now() WHERE id = 7752", "UPDATE users SET deleted_at = NULL WHERE id = 7752"),
            ("UPDATE users SET banned_at = now() WHERE id = 7751", "UPDATE users SET banned_until = now() WHERE id = 7751"),
            ("UPDATE users SET deleted_at = now() WHERE id = 7751", "UPDATE users SET deleted_at = NULL WHERE id = 7751"),
            ("UPDATE users SET is_bot = true WHERE id = 7751", "UPDATE users SET is_bot = false WHERE id = 7751"),
            ("UPDATE users SET bot_owner_id = NULL WHERE id = 7752", "UPDATE users SET bot_owner_id = 7751 WHERE id = 7752"),
            ("UPDATE users SET is_bot = false WHERE id = 7752", "UPDATE users SET is_bot = true WHERE id = 7752"),
        ] {
            let still = async || (account(&cx).await.ok(), me.must_still_be(&scene.other).await.is_ok());
            assert_eq!(still().await, (Some(ROBOT), true), "before {no_more}");
            scene.run(&[no_more]).await;
            assert_eq!(still().await, (None, false), "{no_more}");
            scene.run(&[again]).await;
        }
        scene.ends().await;
    }
}
