//! Access tokens.
//!
//! The API signs them (apps/api/src/auth/tokens.ts): HS256 over the bytes of
//! `JWT_SECRET`, good for fifteen minutes. The same secret signs the 30-day
//! tokens of widgets and Siri, which must not open a connection here. Only the
//! audience tells them apart, so it has to be there and right.

use crate::id::Id;
use crate::json;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, KeyInit as _, Mac as _};
use sha2::Sha256;

const ISSUER: &str = "zekktris";
const AUDIENCE: &str = "zekktris-web";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Claims {
    pub user: i64,
    /// The sign-in the token was issued for (sessions.id).
    pub sign_in: i64,
}

pub struct Verifier {
    keyed: Hmac<Sha256>,
}

impl Verifier {
    pub fn new(secret: &str) -> Verifier {
        Verifier { keyed: Hmac::new_from_slice(secret.as_bytes()).expect("a key of any length") }
    }

    /// Whose token this is. `None` for anything the API didn't sign for this
    /// use, or that has run out; there is no leeway.
    pub fn verify(&self, token: &str, now_ms: u64) -> Option<Claims> {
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
        let [iss, aud, exp, nbf, iat, sub, sid] =
            json::fields(&claims, ["iss", "aud", "exp", "nbf", "iat", "sub", "sid"])?;
        let aud = aud?.get();
        let for_us = serde_json::from_str::<String>(aud).is_ok_and(|a| a == AUDIENCE)
            || serde_json::from_str::<Vec<String>>(aud).is_ok_and(|a| a.iter().any(|a| a == AUDIENCE));
        let now = (now_ms / 1000) as f64;
        let in_time = json::number(exp?)? > now
            && nbf.is_none_or(|v| json::number(v).is_some_and(|nbf| nbf <= now))
            && iat.is_none_or(|v| json::number(v).is_some());
        if json::string(iss?)? != ISSUER || !for_us || !in_time {
            return None;
        }
        Some(Claims { user: Id::parse(&json::string(sub?)?)?.0, sign_in: Id::parse(&json::string(sid?)?)?.0 })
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
            let got = verifier.verify(t["token"].as_str().unwrap(), t["now_ms"].as_u64().unwrap());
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
                assert_eq!(got, None, "{name}");
            }
        }
        assert_eq!(stricter, STRICTER.len());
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
