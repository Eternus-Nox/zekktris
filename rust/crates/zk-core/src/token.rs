//! Access tokens.
//!
//! The API signs them (apps/api/src/auth/tokens.ts): HS256 over the bytes of
//! `JWT_SECRET`, good for fifteen minutes. The same secret signs the 30-day
//! tokens of widgets and Siri, which open next to nothing. Only the audience
//! tells them apart, so it has to be there and right.

use crate::id::Id;
use crate::json;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, KeyInit as _, Mac as _};
use serde_json::value::RawValue;
use sha2::Sha256;

pub const ISSUER: &str = "zekktris";

/// What a token is good for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum For {
    Apps,
    /// Widgets, the watch, the share sheet and Siri.
    Siri,
}

impl For {
    pub fn audience(self) -> &'static str {
        match self {
            For::Apps => "zekktris-web",
            For::Siri => "zekktris-intents",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Claims {
    pub user: i64,
    /// The sign-in the token was issued for (sessions.id).
    pub sign_in: i64,
}

/// Why a token is no good. The apps are told, and act on it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refused {
    /// Not signed by the API, or for some other use.
    Invalid,
    /// It was good once.
    Expired,
    /// Good, but for nobody.
    Malformed,
}

/// What signs with a key.
pub fn keyed(key: &[u8]) -> Hmac<Sha256> {
    Hmac::new_from_slice(key).expect("a key of any length")
}

/// The same with a key of its own, which the API makes out of the secret in
/// the same way.
pub fn keyed_for(purpose: &str, secret: &str) -> Hmac<Sha256> {
    keyed(&keyed(secret.as_bytes()).chain_update(purpose).finalize().into_bytes())
}

pub struct Verifier {
    keyed: Hmac<Sha256>,
}

impl Verifier {
    pub fn new(secret: &str) -> Verifier {
        Verifier { keyed: keyed(secret.as_bytes()) }
    }

    /// Whose token this is, of those for apps. `None` for anything the API didn't
    /// sign for this use, or that has run out; there is no leeway.
    pub fn verify(&self, token: &str, now_ms: u64) -> Option<Claims> {
        self.read(token, now_ms).ok()
    }

    pub fn read(&self, token: &str, now_ms: u64) -> Result<Claims, Refused> {
        self.read_for(For::Apps, token, now_ms).map(|(claims, _)| claims)
    }

    /// Also whether files may be sent with it. Siri's from before that was possible
    /// don't say so.
    pub fn read_for(&self, what: For, token: &str, now_ms: u64) -> Result<(Claims, bool), Refused> {
        let (claims, sends_files, expires) = self.signed_for(what, token, now_ms).ok_or(Refused::Invalid)?;
        if expires <= (now_ms / 1000) as f64 {
            return Err(Refused::Expired);
        }
        claims.map(|claims| (claims, sends_files)).ok_or(Refused::Malformed)
    }

    /// Whose it is, if it says so, and until when (in seconds).
    fn signed_for(&self, what: For, token: &str, now_ms: u64) -> Option<(Option<Claims>, bool, f64)> {
        let (signed, signature) = token.rsplit_once('.')?;
        let (header, claims) = signed.split_once('.')?;
        if claims.contains('.') {
            return None;
        }
        let header = decode(header)?;
        let [alg, crit] = json::fields(&header, ["alg", "crit"])?;
        if json::string(alg?)? != "HS256" || crit.is_some() {
            return None;
        }
        let signature = URL_SAFE_NO_PAD.decode(signature).ok()?;
        let mut mac = self.keyed.clone();
        mac.update(signed.as_bytes());
        mac.verify_slice(&signature).ok()?; // in constant time

        let claims = decode(claims)?;
        let [iss, aud, exp, nbf, iat, sub, sid, upl] =
            json::fields(&claims, ["iss", "aud", "exp", "nbf", "iat", "sub", "sid", "upl"])?;
        let aud = aud?.get();
        let for_this = serde_json::from_str::<String>(aud).is_ok_and(|a| a == what.audience())
            || serde_json::from_str::<Vec<String>>(aud).is_ok_and(|a| a.iter().any(|a| a == what.audience()));
        let begun = nbf.is_none_or(|v| json::number(v).is_some_and(|nbf| nbf <= (now_ms / 1000) as f64))
            && iat.is_none_or(|v| json::number(v).is_some());
        if json::string(iss?)? != ISSUER || !for_this || !begun {
            return None;
        }
        let id = |v: Option<&RawValue>| Some(Id::parse(&json::string(v?)?)?.0);
        let whose = id(sub).zip(id(sid)).map(|(user, sign_in)| Claims { user, sign_in });
        Some((whose, upl.is_some_and(|v| v.get() == "true"), json::number(exp?)?))
    }
}

fn decode(part: &str) -> Option<String> {
    String::from_utf8(URL_SAFE_NO_PAD.decode(part).ok()?).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    /// Odd forms the API's library lets through. No token of the API's has
    /// them, and most need the secret to make: refused here.
    const STRICTER: [&str; 9] = [
        "no exp claim",
        "sub is empty (BigInt(\"\") is 0)",
        "sub is hex (BigInt accepts it)",
        "sub has spaces around it (BigInt trims)",
        "sub is negative",
        "sub is larger than a signed 64-bit integer",
        "signature padded with =",
        "signature followed by a newline",
        "signature with its two spare bits changed",
    ];

    #[test]
    fn judges_tokens_as_the_api_does() {
        let v: Value = serde_json::from_str(include_str!("../tests/vectors/tokens.json")).unwrap();
        let verifier = Verifier::new(v["secret"].as_str().unwrap());
        let mut stricter = 0;
        for t in v["vectors"].as_array().unwrap() {
            let name = t["name"].as_str().unwrap();
            let (token, now) = (t["token"].as_str().unwrap(), t["now_ms"].as_u64().unwrap());
            let got = verifier.verify(token, now);
            let want = &t["result"];
            if STRICTER.contains(&name) {
                assert_eq!(want["ok"], true, "{name}");
                assert_eq!(got, None, "{name}");
                stricter += 1;
            } else if want["ok"] == true {
                let got = got.unwrap_or_else(|| panic!("refused: {name}"));
                assert_eq!(want["user_id"], got.user.to_string(), "{name}");
                assert_eq!(want["session_id"], got.sign_in.to_string(), "{name}");
            } else {
                let code = match verifier.read(token, now).expect_err(name) {
                    Refused::Expired => "TOKEN_EXPIRED",
                    Refused::Invalid | Refused::Malformed => "TOKEN_INVALID",
                };
                assert_eq!(want["code"], code, "{name}");
            }
        }
        assert_eq!(stricter, STRICTER.len());
    }

    #[test]
    fn siri_sends_files_only_if_the_token_says_so() {
        let sends_files = |more: &str| {
            let claims = format!(r#"{{"iss":"{ISSUER}","aud":"{}","exp":2,"sub":"1","sid":"2"{more}}}"#, For::Siri.audience());
            let signed = [r#"{"alg":"HS256"}"#, &claims].map(|part| URL_SAFE_NO_PAD.encode(part)).join(".");
            let signature = keyed(b"secret").chain_update(&signed).finalize().into_bytes();
            let token = format!("{signed}.{}", URL_SAFE_NO_PAD.encode(signature));
            Verifier::new("secret").read_for(For::Siri, &token, 1000).expect("it is good").1
        };
        let said = ["", r#","upl":true"#, r#","upl":false"#, r#","upl":"true""#, r#","upl":1"#, r#","upl":null"#];
        assert_eq!(said.map(sends_files), [false, true, false, false, false, false]);
    }

    #[test]
    fn any_change_to_a_token_spoils_it() {
        let v: Value = serde_json::from_str(include_str!("../tests/vectors/tokens.json")).unwrap();
        let verifier = Verifier::new(v["secret"].as_str().unwrap());
        let good = v["vectors"][1]["token"].as_str().unwrap();
        let now = v["vectors"][1]["now_ms"].as_u64().unwrap();
        assert!(verifier.verify(good, now).is_some());
        for i in 0..good.len() {
            for with in ["A", "b", "_", "."] {
                let mut other = good.to_owned();
                other.replace_range(i..=i, with);
                assert!(other == good || verifier.verify(&other, now).is_none(), "{i} {with}");
            }
            let mut shorter = good.to_owned();
            shorter.remove(i);
            // Dropping one of two equal neighbours gives the same text twice.
            assert!(verifier.verify(&shorter, now).is_none(), "without {i}");
        }
        assert!(Verifier::new("another secret").verify(good, now).is_none());
    }
}
