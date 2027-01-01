//! Passkeys (apps/api/src/routes/auth.ts). Each is on a device, or in somebody's
//! password manager, which checks who holds it: a fingerprint, a face or a PIN.
//! Whoever signs in with one is asked for nothing else.
//!
//! Both to add one and to use one take two requests. The first asks for something
//! to sign, and the second brings it. Why an answer is refused is in the log, and
//! nobody else hears it.

mod cbor;
mod challenges;
mod checks;
mod keys;
#[cfg(test)]
mod vectors;

use crate::myself::Me;
use crate::refusal::{Refusal, bad_request, invalid_credentials, not_found, taken};
use crate::request::{Answer, Cx, just_ok, ok};
use crate::routes::{Route, routes};
use crate::rules::{record, trimmed};
use crate::sign_ins::{self, SignedIn, count_address};
use crate::signin::{anyone, person};
use crate::{active, badges, of_me, step_up};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use checks::{Kept, New, Site, get, is_id, transports};
use keys::ALGORITHMS;
use serde::Serialize;
use serde_json::json;
use std::time::Duration;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::json::Value;
use zk_core::limits::Limit;
use zk_core::row;

pub static ROUTES: &[Route] = routes![
    GET "/api/v1/auth/passkey" => person(all),
    DELETE "/api/v1/auth/passkey/:id" => person(remove),
    POST "/api/v1/auth/passkey/register/options" => person(ask_for_new),
    POST "/api/v1/auth/passkey/register/verify" => person(add),
    POST "/api/v1/auth/passkey/login/options" => anyone(ask),
    POST "/api/v1/auth/passkey/login/verify" => anyone(sign_in),
];

/// How long the device waits for the person, in milliseconds.
const PATIENCE: u32 = 60_000;

fn too_late() -> Refusal {
    bad_request("Passkey challenge expired — please try again.")
}

// ── One's own ───────────────────────────────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Shown { id: Id, device_name: Option<String>, backed_up: bool, created_at: Millis, last_used_at: Option<Millis> }
}

const ALL: Query = Query {
    name: "somebody's passkeys",
    sql: "SELECT id, device_name, backed_up, created_at, last_used_at FROM webauthn_credentials WHERE user_id = $1 ORDER BY created_at DESC, id DESC",
};

async fn all(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    struct All {
        /// To add one takes a code, too.
        #[serde(rename = "requires2FA")]
        requires_2fa: bool,
        passkeys: Vec<Shown>,
    }
    let passkeys = cx.db.all(&ALL, [(&me, Type::INT8)]).await?;
    ok(&All { requires_2fa: step_up::has_factor(cx, me).await?, passkeys })
}

const REMOVE: Query = Query { name: "remove a passkey", sql: "DELETE FROM webauthn_credentials WHERE id = $1 AND user_id = $2" };

/// With the password: somebody at a device left open could take away what its
/// owner signs in with.
async fn remove(cx: &Cx, me: Id) -> Answer {
    let id = cx.path_id("id")?;
    let mut body = cx.body().await?;
    let password = body.text("currentPassword", 1..=1024);
    body.done()?;
    step_up::password_of(cx, me, &password).await?;
    cx.db.run(&REMOVE, [(&id, Type::INT8), (&me, Type::INT8)]).await?;
    just_ok()
}

// ── A new one ───────────────────────────────────────────────────────────────

row! {
    struct Named { username: String, display_name: String }
}
row! {
    struct There { credential_id: String, transports: Option<String> }
}

const NAMED: Query = Query { name: "whom a passkey is for", sql: "SELECT username, display_name FROM users WHERE id = $1" };
const THERE: Query = Query {
    name: "which passkeys somebody has",
    sql: "SELECT credential_id, transports FROM webauthn_credentials WHERE user_id = $1 ORDER BY id",
};

/// As `navigator.credentials.create()` takes it.
async fn ask_for_new(cx: &Cx, me: Id) -> Answer {
    let named: Option<Named> = cx.db.one(&NAMED, [(&me, Type::INT8)]).await?;
    let Named { username, display_name } = named.ok_or_else(|| not_found("User"))?;
    let there: Vec<There> = cx.db.all(&THERE, [(&me, Type::INT8)]).await?;
    let site = Site::of(&cx.about.public_url)?;
    let (id, challenge) = challenges::create(&cx.redis).await?;
    ok(&json!({
        "challengeId": id,
        "options": {
            "challenge": challenge,
            "rp": { "name": "Zekktris", "id": site.id },
            "user": { "id": URL_SAFE_NO_PAD.encode(me.to_string()), "name": username, "displayName": display_name },
            "pubKeyCredParams": ALGORITHMS.map(|alg| json!({ "alg": alg, "type": "public-key" })),
            "timeout": PATIENCE,
            "attestation": "none",
            // A device that has one of these offers no second one.
            "excludeCredentials": there.iter().map(There::shown).collect::<Vec<_>>(),
            // As for signing in, where it has to look who holds it.
            "authenticatorSelection": { "residentKey": "preferred", "userVerification": "required", "requireResidentKey": false },
            // Whether it can be found without a name. Nobody reads the answer yet.
            "extensions": { "credProps": true },
            "hints": [],
        },
    }))
}

impl There {
    fn shown(&self) -> serde_json::Value {
        let mut shown = json!({ "id": self.credential_id, "type": "public-key" });
        let ways = self.transports.as_deref().and_then(Value::parse);
        if let Some(ways) = ways.and_then(|ways| transports(&ways)) {
            shown["transports"] = json!(ways);
        }
        shown
    }
}

/// With the password, and a code if they have a second factor: from now on it
/// lets somebody in without either, and it stays when they set another password.
async fn add(cx: &Cx, me: Id) -> Answer {
    let mut body = cx.body().await?;
    let (id, answer) = (body.text("challengeId", 1..=64), body.must("response", record));
    let name = body.maybe("deviceName", trimmed(0..=60));
    let (password, code) = (body.text("currentPassword", 1..=1024), body.maybe("code", trimmed(1..=32)));
    body.done()?;
    // Before the challenge: whoever has one of these wrong can try again.
    let checked = step_up::password_and_code(cx, me, &password, code.as_deref()).await?;
    let challenge = challenges::take(&cx.redis, &id).await?.ok_or_else(too_late)?;
    let passkey = checks::added(&Site::of(&cx.about.public_url)?, &answer, &challenge).map_err(|reason| {
        log!(Info, "new passkey refused", reason = reason);
        unfit()
    })?;
    keep(cx, me, &checked, &passkey, name.filter(|name| !name.is_empty())).await?;
    badges::look_over(cx.app(), me);
    just_ok()
}

fn unfit() -> Refusal {
    bad_request("Could not verify the passkey.")
}

row! {
    struct Held { password_hash: String }
}

const HOLD: Query = Query { name: "hold a password", sql: "SELECT password_hash FROM users WHERE id = $1 FOR UPDATE" };
const KEEP: Query = Query {
    name: "keep a passkey",
    sql: "
INSERT INTO webauthn_credentials (id, user_id, credential_id, public_key, counter, transports, device_name, backed_up)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
};

/// Only while the password is still the one that was asked for. Somebody may have
/// set another one by mail since then, which took all passkeys away: this one
/// would slip in behind it.
async fn keep(cx: &Cx, me: Id, checked: &str, passkey: &New, name: Option<String>) -> Result<(), Refusal> {
    let New { id, key, counter, transports, backed_up } = passkey;
    let (new, transports) = (cx.ids.next(), transports.as_ref().map(|ways| json!(ways).to_string()));
    let tx = cx.db.begin().await?;
    let held: Option<Held> = tx.one(&HOLD, [(&me, Type::INT8)]).await?;
    if held.is_none_or(|held| held.password_hash != checked) {
        return Err(invalid_credentials());
    }
    let kept = tx.run(
        &KEEP,
        [
            (&new as _, Type::INT8),
            (&me, Type::INT8),
            (id, Type::TEXT),
            (key, Type::TEXT),
            (counter, Type::INT8),
            (&transports, Type::TEXT),
            (&name, Type::TEXT),
            (backed_up, Type::BOOL),
        ],
    );
    kept.await.map_err(taken("That passkey is already registered.".into()))?;
    Ok(tx.commit().await?)
}

// ── Signing in ──────────────────────────────────────────────────────────────

const QUARTER: Duration = Duration::from_secs(15 * 60);
/// Each has its own, so nobody uses up the one with the other.
const QUESTIONS: Limit = Limit { name: "passkey-options-ip", most: 50, within: QUARTER };
const SIGN_INS: Limit = Limit { name: "passkey-login-ip", most: 50, within: QUARTER };

/// As `navigator.credentials.get()` takes it. It names no passkey: the device
/// shows those that it has for this site. And it has to look who holds it, which
/// we insist on.
async fn ask(cx: &Cx, (): ()) -> Answer {
    count_address(cx, &QUESTIONS).await?;
    let site = Site::of(&cx.about.public_url)?;
    let (id, challenge) = challenges::create(&cx.redis).await?;
    ok(&json!({ "challengeId": id, "options": { "rpId": site.id, "challenge": challenge, "timeout": PATIENCE, "userVerification": "required" } }))
}

row! {
    struct Found { passkey: Id, public_key: String, counter: i64, password_hash: String, welcome: bool }
}

/// Both at once: whoever takes a passkey away by mail sets another password with
/// that, and whoever signs in may only do so with the one from before.
const FIND: Query = Query {
    name: "a passkey by its id",
    sql: concat!(
        "SELECT c.id AS passkey, c.public_key, c.counter, u.password_hash, ",
        active!("u"),
        " AS welcome, ",
        of_me!(),
        " FROM webauthn_credentials c JOIN users u ON u.id = c.user_id WHERE c.credential_id = $1"
    ),
};

async fn sign_in(cx: &Cx, (): ()) -> Answer {
    let mut body = cx.body().await?;
    let (id, answer) = (body.text("challengeId", 1..=64), body.must("response", record));
    body.done()?;
    count_address(cx, &SIGN_INS).await?;
    let Value::Text(credential) = get(&answer, "id") else { return Err(malformed()) };
    if !is_id(credential) {
        return Err(malformed());
    }
    let found: Option<(Found, Me)> = cx.db.one(&FIND, [(credential, Type::TEXT)]).await?;
    let (found, me) = found.ok_or_else(invalid_credentials)?;
    let challenge = challenges::take(&cx.redis, &id).await?.ok_or_else(too_late)?;
    let kept = Kept { who: me.id, key: &found.public_key, counter: found.counter };
    let refused = |reason: &str| log!(Info, "passkey login refused", reason = reason);
    match checks::signed(&Site::of(&cx.about.public_url)?, &answer, &challenge, &kept) {
        Ok(Some(counter)) => let_in(cx, &found, &me, counter).await,
        Ok(None) => {
            refused("wrong signature");
            Err(invalid_credentials())
        }
        Err(reason) => {
            refused(reason);
            Err(unfit())
        }
    }
}

fn malformed() -> Refusal {
    bad_request("Malformed passkey response.")
}

/// Unless somebody has done the same since it was read, or has taken the passkey
/// away.
const USE: Query = Query {
    name: "use a passkey",
    sql: "UPDATE webauthn_credentials SET counter = $2, last_used_at = $3 WHERE id = $1 AND (counter < $2 OR (counter = 0 AND $2 = 0)) RETURNING 1",
};

async fn let_in(cx: &Cx, found: &Found, me: &Me, counter: i64) -> Answer {
    if !cx.db.any(&USE, [(&found.passkey as _, Type::INT8), (&counter, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ)]).await? {
        log!(Info, "passkey login refused", reason = "used or taken away at the same moment");
        return Err(invalid_credentials());
    }
    if !found.welcome {
        return Err(invalid_credentials());
    }
    let access = sign_ins::sign_in(cx, me.id, &found.password_hash).await?;
    ok(&SignedIn { user: me, access })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::somebody::{gone, somebody, there_is};
    use zk_app::scene::Scene;

    const ME: Id = Id(7230);

    /// Their password was right when they asked. A reset by mail takes all
    /// passkeys away, and this one must not come after it.
    #[tokio::test]
    async fn a_new_one_is_kept_only_while_the_password_is_the_same() {
        for (happens, is_kept) in [
            ("UPDATE users SET password_hash = 'theirs' WHERE id = 7230", false),
            ("DELETE FROM users WHERE id = 7230", false),
            ("UPDATE users SET bio = 'hello' WHERE id = 7230", true),
        ] {
            let Some(scene) = Scene::with(&[gone!(7230)], &[somebody!(7230)]).await else { return };
            let (cx, checked) = (scene.asked(&[], &json!({})), step_up::password_of(&scene.app, ME, "correct horse").await.unwrap());
            let new = New { id: "c7230".into(), key: "k".into(), counter: 0, transports: None, backed_up: false };
            let told = scene.meanwhile(&["SELECT 1 FROM users WHERE id = 7230 FOR UPDATE", happens], keep(&cx, ME, &checked, &new, None)).await;
            assert_eq!(told, if is_kept { Ok(()) } else { Err(invalid_credentials()) }, "{happens}");
            assert_eq!(there_is(&scene, "SELECT 1 FROM webauthn_credentials WHERE credential_id = 'c7230'").await, is_kept, "{happens}");
            scene.ends().await;
        }
    }

    /// Two that count the same are two copies of one passkey. Those that don't
    /// count are on several devices.
    #[tokio::test]
    async fn one_lets_somebody_in_as_long_as_nobody_else_was_faster_or_has_taken_it_away() {
        const THREE: &str = "INSERT INTO webauthn_credentials (id, user_id, credential_id, public_key, counter) VALUES (7230, 7230, 'c7230', 'k', 3)";
        const NONE: &str = "INSERT INTO webauthn_credentials (id, user_id, credential_id, public_key) VALUES (7230, 7230, 'c7230', 'k')";
        for (before, happens, counter, gets_in) in [
            (THREE, "UPDATE webauthn_credentials SET counter = 4 WHERE id = 7230", 4, false),
            (THREE, "UPDATE webauthn_credentials SET counter = 9 WHERE id = 7230", 4, false),
            (THREE, "UPDATE webauthn_credentials SET counter = 4 WHERE id = 7230", 5, true),
            (THREE, "DELETE FROM webauthn_credentials WHERE id = 7230", 4, false),
            (NONE, "UPDATE webauthn_credentials SET last_used_at = now() WHERE id = 7230", 0, true),
            (NONE, "UPDATE webauthn_credentials SET counter = 1 WHERE id = 7230", 0, false),
        ] {
            let Some(scene) = Scene::with(&[gone!(7230)], &[somebody!(7230), before]).await else { return };
            let cx = scene.asked(&[], &json!({}));
            let (found, me): (Found, Me) = scene.app.db.one(&FIND, [(&"c7230", Type::TEXT)]).await.unwrap().unwrap();
            let told = scene.meanwhile(&[happens], let_in(&cx, &found, &me, counter)).await;
            assert_eq!((told.is_ok(), cx.cookie().is_some()), (gets_in, gets_in), "{happens}, then {counter}");
            assert_eq!(there_is(&scene, "SELECT 1 FROM sessions WHERE user_id = 7230 AND revoked_at IS NULL").await, gets_in, "{happens}, then {counter}");
            scene.ends().await;
        }
    }
}
