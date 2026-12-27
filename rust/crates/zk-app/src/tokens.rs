//! What somebody who is signed in shows (apps/api/src/auth/tokens.ts): with each
//! request a token that is good for a quarter of an hour, and for the next of
//! those another, for a month, which changes every time. Of that one only a
//! hash is kept.

use crate::keys::Key;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};
use zk_core::db::Millis;
use zk_core::id::Id;
use zk_core::settings::Settings;
use zk_core::{hex, random};

const ISSUER: &str = "zekktris";

pub struct Tokens {
    key: Key,
    /// Goes into each hash: the database alone doesn't tell whether a token is
    /// one of ours.
    pepper: String,
    pub access_seconds: u64,
    pub refresh_seconds: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Access {
    access_token: String,
    expires_in: u64,
}

/// For the widgets, the share sheet and Siri, which can't renew one.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForWidgets {
    token: String,
    expires_at: Millis,
    /// The apps go by it.
    scopes: [&'static str; 4],
}

pub struct Refresh {
    pub token: String,
    pub kept: String,
}

impl Tokens {
    pub fn read(s: &mut Settings<impl Fn(&str) -> Option<String>>, secret: &str) -> Tokens {
        Tokens {
            key: Key::hs256(secret),
            pepper: s.required("JWT_REFRESH_SECRET"),
            access_seconds: s.number("ACCESS_TOKEN_TTL_SECONDS", 900, 60, u64::MAX),
            refresh_seconds: s.number("REFRESH_TOKEN_TTL_SECONDS", 30 * 24 * 60 * 60, 3600, u64::MAX),
        }
    }

    pub fn access(&self, who: Id, session: Id) -> Access {
        let (access_token, _) = self.signed("zekktris-web", self.access_seconds, json!({ "sid": session, "sub": who }));
        Access { access_token, expires_in: self.access_seconds }
    }

    pub fn for_widgets(&self, who: Id, session: Id) -> ForWidgets {
        let (token, expires_at) = self.signed("zekktris-intents", 30 * 24 * 60 * 60, json!({ "sid": session, "upl": true, "sub": who }));
        ForWidgets { token, expires_at, scopes: ["dm-list", "dm-send", "dm-upload", "poke"] }
    }

    fn signed(&self, audience: &str, seconds: u64, mut claims: Value) -> (String, Millis) {
        let now = Millis::now().0 as u64 / 1000;
        let until = now.saturating_add(seconds);
        claims["iat"] = now.into();
        claims["exp"] = until.into();
        claims["iss"] = ISSUER.into();
        claims["aud"] = audience.into();
        (self.key.sign(json!({ "typ": "JWT" }), &claims), Millis(until.saturating_mul(1000) as i64))
    }

    pub fn refresh(&self) -> Refresh {
        let token = URL_SAFE_NO_PAD.encode(random::bytes::<32>());
        Refresh { kept: self.kept(&token), token }
    }

    /// What there is in the database of a refresh token.
    pub fn kept(&self, token: &str) -> String {
        hex::of(&Sha256::new().chain_update(token).chain_update(&self.pepper).finalize())
    }

    /// Until when a refresh token is good that is made now.
    pub fn refresh_ends(&self) -> Millis {
        Millis(Millis::now().0.saturating_add(self.refresh_seconds.saturating_mul(1000) as i64))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zk_core::token::{Claims, Refused, Verifier};

    fn tokens(seconds: &'static str) -> Tokens {
        let get = |name: &str| match name {
            "JWT_REFRESH_SECRET" => Some("p".repeat(32)),
            "ACCESS_TOKEN_TTL_SECONDS" => Some(seconds.into()),
            _ => None,
        };
        Tokens::read(&mut Settings::new(get), "s")
    }

    /// Made by Node: `createHash('sha256').update(token).update(pepper)`.
    #[test]
    fn keeps_the_hash_that_node_keeps() {
        let kept = tokens("900").kept(&format!("{}0", "A".repeat(42)));
        assert_eq!(kept, "45a861413fc52bb3379d194e7191f1287e4ad7bb6d78c089c23d0e0ce606c3ce");
        let Refresh { token, kept } = tokens("900").refresh();
        assert!(token.len() == 43 && token.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'), "{token}");
        assert_eq!(kept, tokens("900").kept(&token));
        assert_ne!(tokens("900").refresh().token, token);
    }

    #[test]
    fn signs_what_we_take_ourselves() {
        let Access { access_token, expires_in } = tokens("60").access(Id(7), Id(395_281_590_961_315_840));
        assert_eq!(expires_in, 60);
        let (ours, now) = (Verifier::new("s"), Millis::now().0 as u64);
        assert_eq!(ours.read(&access_token, now), Ok(Claims { user: 7, sign_in: 395_281_590_961_315_840 }));
        assert_eq!(ours.read(&access_token, now + 61_000), Err(Refused::Expired));
        // The same key, but for something else.
        let ForWidgets { token, expires_at, .. } = tokens("60").for_widgets(Id(7), Id(8));
        assert_eq!(ours.read(&token, now), Err(Refused::Invalid));
        assert!((2_591_990_000..=2_592_000_000).contains(&(expires_at.0 - now as i64)));
    }
}
