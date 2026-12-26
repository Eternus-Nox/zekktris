//! Where someone gets notifications: their browsers and phones
//! (apps/api/src/services/push.ts). One belongs to the sign-in that added it
//! and goes with it.
//!
//! A browser that lost its place that way may take it back when somebody signs
//! in there again. For that we remember which ones it were, though not by their
//! address: whoever knows that can write to them.

use crate::push::drop_browser;
use crate::refusal::{Refusal, bad_request, conflict, not_found, token_invalid, too_often, unavailable};
use crate::request::{Answer, Cx, just_ok, ok, ok_with};
use crate::rules::{Given, Notes, Size, object, text, url};
use crate::signin::SignIn;
use serde::Serialize;
use std::time::Duration;
use tokio::try_join;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::row;

/// Apps do it when they start. By sign-in, so that a stolen one can't use up
/// what its owner needs.
const ADDING_BROWSERS: Limit = Limit { name: "push-subscribe", most: 60, within: Duration::from_secs(600) };
const ADDING_PHONES: Limit = Limit { name: "device-token", most: 60, within: Duration::from_secs(600) };

pub async fn public_key(cx: &Cx, (): ()) -> Answer {
    #[derive(Serialize)]
    struct Key<'a> {
        key: Option<&'a str>,
        enabled: bool,
    }
    let key = cx.push.browsers.as_ref().map(|b| b.public_key.as_str());
    ok(&Key { key, enabled: key.is_some() })
}

// ── Those that are no longer needed ─────────────────────────────────────────

/// Only so many of them are kept, those used last: of a sign-in, and then of an
/// account, which gets a message for each.
macro_rules! trim {
    ($table:literal, $whose:literal, $most:literal) => {
        Query {
            name: concat!("trim ", $table, " by ", $whose),
            sql: concat!(
                "DELETE FROM ", $table, " WHERE ", $whose, " = $1 AND id NOT IN (SELECT id FROM ", $table, " WHERE ", $whose,
                " = $1 ORDER BY last_used_at DESC, id DESC LIMIT ", $most, ")"
            ),
        }
    };
}
const TRIM_BROWSERS: [Query; 2] = [trim!("push_subscriptions", "session_id", "10"), trim!("push_subscriptions", "user_id", "100")];
const TRIM_PHONES: [Query; 2] = [trim!("apns_device_tokens", "session_id", "10"), trim!("apns_device_tokens", "user_id", "100")];

async fn trim(db: &Connection, [of_sign_in, of_account]: &[Query; 2], me: &SignIn) -> Result<(), Failed> {
    db.run(of_sign_in, [(&me.id, Type::INT8)]).await?;
    db.run(of_account, [(&me.who, Type::INT8)]).await
}

const LIVE: Query = Query {
    name: "is the sign-in still good",
    sql: "
SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id
WHERE s.id = $1 AND u.id = $2 AND s.revoked_at IS NULL AND s.expires_at > now()
  AND u.deleted_at IS NULL AND (u.banned_at IS NULL OR u.banned_until <= now())",
};

/// Whoever ends a sign-in takes its devices away right after. One that was
/// added in that moment has to go again: so look once it is there.
async fn is_over(db: &Connection, me: &SignIn) -> Result<Option<Refusal>, Failed> {
    let live = db.any(&LIVE, [(&me.id, Type::INT8), (&me.who, Type::INT8)]).await?;
    Ok((!live).then(|| token_invalid("Session revoked")))
}

// ── Browsers ────────────────────────────────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Browser {
        id: Id,
        label: Option<String>,
        created_at: Millis,
        last_used_at: Millis,
        /// By this a browser finds itself in the list.
        endpoint_hash: String,
    }
}

const BROWSERS: Query = Query {
    name: "browsers",
    sql: "
SELECT id, label, created_at, last_used_at, encode(sha256(convert_to(endpoint, 'UTF8')), 'hex') AS endpoint_hash
FROM push_subscriptions WHERE user_id = $1 ORDER BY created_at, id",
};

row! {
    struct Dropped { endpoint_hash: String }
}

const DROPPED: Query = Query {
    name: "browsers that may come back",
    sql: "
SELECT endpoint_hash FROM dropped_push_endpoints WHERE user_id = $1 AND dropped_at > now() - interval '60 days'
ORDER BY dropped_at DESC, endpoint_hash LIMIT 200",
};

pub async fn browsers(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Browsers {
        subscriptions: Vec<Browser>,
        dropped_endpoint_hashes: Vec<String>,
    }
    let db = cx.db.connection().await?;
    let (subscriptions, dropped): (_, Vec<Dropped>) = try_join!(db.all(&BROWSERS, [(&me, Type::INT8)]), db.all(&DROPPED, [(&me, Type::INT8)]))?;
    ok(&Browsers { subscriptions, dropped_endpoint_hashes: dropped.into_iter().map(|d| d.endpoint_hash).collect() })
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Added { id: Id, label: Option<String>, created_at: Millis }
}

/// One that is somebody else's stays theirs: they have to take it away first.
const ADD_BROWSER: Query = Query {
    name: "add a browser",
    sql: "
INSERT INTO push_subscriptions (id, user_id, session_id, endpoint, p256dh, auth, label) VALUES ($1, $2, $3, $4, $5, $6, $7)
ON CONFLICT (endpoint) DO UPDATE SET session_id = excluded.session_id, p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label, last_used_at = $8
WHERE push_subscriptions.user_id = excluded.user_id
RETURNING id, label, created_at",
};

/// Nobody has to take it back any more, unless it is gone again already: then
/// whoever ended the sign-in has remembered it, which is to stay.
const FORGET: Query = Query {
    name: "forget a browser",
    sql: "
DELETE FROM dropped_push_endpoints WHERE endpoint_hash = encode(sha256(convert_to($2, 'UTF8')), 'hex')
  AND EXISTS (SELECT 1 FROM push_subscriptions WHERE id = $1 FOR SHARE)",
};

pub async fn add_browser(cx: &Cx, me: SignIn) -> Answer {
    /// Those we know are a few hundred characters long.
    fn address(value: Given, notes: &mut Notes) -> String {
        let is_text = matches!(value, Some(zk_core::json::Value::Text(_)));
        let size = Size::of(&value);
        let url = url(value, notes);
        if is_text { Size::of_text(&url) } else { size }.within(&(0..=2048), None, None, notes);
        url
    }
    let mut body = cx.body().await?;
    let endpoint = body.must("endpoint", address);
    let (p256dh, auth) = body.must("keys", object(|keys| (keys.text("p256dh", 1..=256), keys.text("auth", 1..=256))));
    let label = body.maybe("label", text(0..=120));
    body.done()?;
    if cx.push.browsers.is_none() {
        return Err(unavailable("Push notifications are not configured on this server"));
    }
    ADDING_BROWSERS.count(&cx.redis, &me.id.to_string()).await.map_err(too_often)?;
    let db = cx.db.connection().await?;
    let (id, now) = (cx.ids.next(), Millis::now());
    let added = db.one(
        &ADD_BROWSER,
        [
            (&id as _, Type::INT8),
            (&me.who, Type::INT8),
            (&me.id, Type::INT8),
            (&endpoint, Type::TEXT),
            (&p256dh, Type::TEXT),
            (&auth, Type::TEXT),
            (&label, Type::TEXT),
            (&now, Type::TIMESTAMPTZ),
        ],
    );
    let added: Added = added.await?.ok_or_else(|| conflict("Push subscription is registered to another account"))?;
    db.run(&FORGET, [(&added.id as _, Type::INT8), (&endpoint, Type::TEXT)]).await?;
    if let Some(refusal) = is_over(&db, &me).await? {
        put_away(cx, &me, added.id, &endpoint).await?;
        return Err(refusal);
    }
    trim(&db, &TRIM_BROWSERS, &me).await?;
    ok_with("subscription", &added)
}

/// Its row comes before those of its devices, or we and a password reset could
/// each wait for the other.
const HOLD_ACCOUNT: Query = Query { name: "hold an account", sql: "SELECT 1 FROM users WHERE id = $1 FOR KEY SHARE" };
const TAKE_BACK: Query = Query { name: "take a browser back", sql: "DELETE FROM push_subscriptions WHERE id = $1 AND session_id = $2" };
const REMEMBER: Query = Query {
    name: "remember a browser",
    sql: "
INSERT INTO dropped_push_endpoints (user_id, endpoint_hash, dropped_at) VALUES ($1, encode(sha256(convert_to($2, 'UTF8')), 'hex'), $3)
ON CONFLICT (user_id, endpoint_hash) DO UPDATE SET dropped_at = excluded.dropped_at",
};
const TRIM_DROPPED: Query = Query {
    name: "trim the browsers that may come back",
    sql: "
DELETE FROM dropped_push_endpoints WHERE user_id = $1 AND endpoint_hash NOT IN (
  SELECT endpoint_hash FROM dropped_push_endpoints WHERE user_id = $1 ORDER BY dropped_at DESC, endpoint_hash LIMIT 200
)",
};

/// What ending the sign-in does with those it finds.
async fn put_away(cx: &Cx, me: &SignIn, id: Id, endpoint: &str) -> Result<(), Failed> {
    let tx = cx.db.begin().await?;
    if !tx.any(&HOLD_ACCOUNT, [(&me.who, Type::INT8)]).await? {
        return Ok(());
    }
    tx.run(&TAKE_BACK, [(&id, Type::INT8), (&me.id, Type::INT8)]).await?;
    tx.run(&REMEMBER, [(&me.who as _, Type::INT8), (&endpoint, Type::TEXT), (&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    tx.run(&TRIM_DROPPED, [(&me.who, Type::INT8)]).await?;
    tx.commit().await
}

pub async fn remove_browser(cx: &Cx, me: Id) -> Answer {
    let id = cx.path_id("id")?;
    if drop_browser(&cx.db.connection().await?, id, Some(me)).await? { just_ok() } else { Err(not_found("Subscription")) }
}

// ── Phones ──────────────────────────────────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Phone {
        id: Id,
        platform: String,
        label: Option<String>,
        created_at: Millis,
        last_used_at: Millis,
        token_hash: String,
    }
}

const PHONES: Query = Query {
    name: "phones",
    sql: "
SELECT id, platform, label, created_at, last_used_at, encode(sha256(convert_to(token, 'UTF8')), 'hex') AS token_hash
FROM apns_device_tokens WHERE user_id = $1 ORDER BY created_at, id",
};

pub async fn phones(cx: &Cx, me: Id) -> Answer {
    let phones: Vec<Phone> = cx.db.all(&PHONES, [(&me, Type::INT8)]).await?;
    ok_with("deviceTokens", &phones)
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct AddedPhone { id: Id, platform: String, label: Option<String>, created_at: Millis }
}

const ADD_PHONE: Query = Query {
    name: "add a phone",
    sql: "
INSERT INTO apns_device_tokens (id, user_id, session_id, token, platform, label) VALUES ($1, $2, $3, $4, $5, $6)
ON CONFLICT (token) DO UPDATE SET session_id = excluded.session_id, platform = excluded.platform, label = excluded.label, last_used_at = $7
WHERE apns_device_tokens.user_id = excluded.user_id
RETURNING id, platform, label, created_at",
};

pub async fn add_phone(cx: &Cx, me: SignIn) -> Answer {
    let mut body = cx.body().await?;
    let token = body.text("token", 1..=512);
    let platform = body.maybe_one_of("platform", &["ios", "ios_voip", "android"]).unwrap_or("ios");
    let label = body.maybe("label", text(0..=120));
    body.done()?;
    // Google's have a colon in them, Apple's are digits and letters. One that
    // was filed under the wrong name would never get anything, and nobody
    // would know why.
    match (platform, token.contains(':')) {
        ("android", false) => return Err(bad_request("token does not look like an FCM registration token but platform is 'android'")),
        ("android", true) if cx.push.google.is_none() => {
            return Err(unavailable("Android push notifications are not configured on this server"));
        }
        ("android", true) => {}
        (_, true) => {
            let message = "token looks like an FCM registration token but platform is";
            return Err(bad_request(&format!("{message} '{platform}' — send platform:'android' for Android devices")));
        }
        // Kept all the same: the key may come later, and the app doesn't ask
        // again before it is started anew.
        (_, false) if !cx.push.apple.is_ready() => log!(Warn, "push: a phone signs up, but there is no key for Apple", platform = platform),
        (_, false) => {}
    }
    ADDING_PHONES.count(&cx.redis, &me.id.to_string()).await.map_err(too_often)?;
    let db = cx.db.connection().await?;
    let (id, now) = (cx.ids.next(), Millis::now());
    let added = db.one(
        &ADD_PHONE,
        [
            (&id as _, Type::INT8),
            (&me.who, Type::INT8),
            (&me.id, Type::INT8),
            (&token, Type::TEXT),
            (&platform, Type::TEXT),
            (&label, Type::TEXT),
            (&now, Type::TIMESTAMPTZ),
        ],
    );
    let added: AddedPhone = added.await?.ok_or_else(|| conflict("Device token is registered to another account"))?;
    if let Some(refusal) = is_over(&db, &me).await? {
        db.run(&REMOVE_PHONE_BY_ID, [(&added.id, Type::INT8), (&me.who, Type::INT8)]).await?;
        return Err(refusal);
    }
    trim(&db, &TRIM_PHONES, &me).await?;
    ok_with("deviceToken", &added)
}

const REMOVE_PHONE_BY_ID: Query =
    Query { name: "remove a phone by its id", sql: "DELETE FROM apns_device_tokens WHERE id = $1 AND user_id = $2 RETURNING 1" };
const REMOVE_PHONE: Query = Query { name: "remove a phone", sql: "DELETE FROM apns_device_tokens WHERE token = $1 AND user_id = $2" };

/// By its id from the list, or by its token: an app that signs out knows that.
pub async fn remove_phone(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let token = path.text("token", 1..=256);
    path.done()?;
    let db = cx.db.connection().await?;
    let by_id = match Id::parse(&token) {
        Some(id) => db.any(&REMOVE_PHONE_BY_ID, [(&id, Type::INT8), (&me, Type::INT8)]).await?,
        None => false,
    };
    if !by_id {
        db.run(&REMOVE_PHONE, [(&token as _, Type::TEXT), (&me, Type::INT8)]).await?;
    }
    just_ok()
}
