//! Keys, and the tokens they sign (apps/api/src/lib/jwt.ts).

use aws_lc_rs::rand::SystemRandom;
use aws_lc_rs::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, RSA_PKCS1_SHA256, RsaKeyPair};
use base64::Engine as _;
use base64::alphabet::STANDARD;
use base64::engine::DecodePaddingMode;
use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig, URL_SAFE_NO_PAD};
use serde_json::Value;

pub enum Key {
    /// On the curve P-256.
    Es256(EcdsaKeyPair),
    Rs256(Box<RsaKeyPair>),
}

impl Key {
    /// Out of a PEM file.
    pub fn es256(pem: &str) -> Result<Key, String> {
        EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &pkcs8(pem)?).map(Key::Es256).map_err(|e| e.to_string())
    }

    pub fn rs256(pem: &str) -> Result<Key, String> {
        RsaKeyPair::from_pkcs8(&pkcs8(pem)?).map(|key| Key::Rs256(Box::new(key))).map_err(|e| e.to_string())
    }

    /// The number itself, and the point that belongs to it.
    pub fn of_number(secret: &[u8], point: &[u8]) -> Result<Key, String> {
        let key = EcdsaKeyPair::from_private_key_and_public_key(&ECDSA_P256_SHA256_FIXED_SIGNING, secret, point);
        key.map(Key::Es256).map_err(|e| e.to_string())
    }

    /// A JSON Web Token (RFC 7515). `head` says what it has besides the kind
    /// of signature.
    pub fn sign(&self, mut head: Value, claims: &Value) -> String {
        head["alg"] = if matches!(self, Key::Es256(_)) { "ES256" } else { "RS256" }.into();
        let signed = format!("{}.{}", URL_SAFE_NO_PAD.encode(head.to_string()), URL_SAFE_NO_PAD.encode(claims.to_string()));
        let random = SystemRandom::new();
        let signature = match self {
            Key::Es256(key) => key.sign(&random, signed.as_bytes()).expect("the system's random source").as_ref().to_vec(),
            Key::Rs256(key) => {
                let mut signature = vec![0; key.public_modulus_len()];
                key.sign(&RSA_PKCS1_SHA256, &random, signed.as_bytes(), &mut signature).expect("a signature of the right length");
                signature
            }
        };
        format!("{signed}.{}", URL_SAFE_NO_PAD.encode(signature))
    }
}

const LENIENT: GeneralPurpose =
    GeneralPurpose::new(&STANDARD, GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent).with_decode_allow_trailing_bits(true));

/// What is in a PEM file. In a line of `.env` its line breaks have become `\n`,
/// spaces, or nothing at all, and some have put all of it into base64 again.
fn pkcs8(text: &str) -> Result<Vec<u8>, String> {
    let decoded = |text: &str| LENIENT.decode(text.split_whitespace().collect::<String>()).map_err(|_| "not in base64");
    let pem = if text.contains("BEGIN") { text.replace("\\n", "\n") } else { String::from_utf8(decoded(text)?).map_err(|_| "not a PEM file")? };
    Ok(decoded(&pem.replace("-----BEGIN PRIVATE KEY-----", "").replace("-----END PRIVATE KEY-----", ""))?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use aws_lc_rs::signature::{ECDSA_P256_SHA256_FIXED, KeyPair as _, UnparsedPublicKey};
    use serde_json::json;

    /// As Apple hands them out: with the point, and the curve named twice. It is
    /// the sender's in the example of RFC 8291.
    const KEY: &str = "MIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQgyfWPiYE+n46HLnH0KqZOF1fJJU3MYrct3AELtAQ+oRygCgYIKoZIzj0DAQehRANCAAT+M/SrDepxkU21WCP3O1SUj0EwbZIHMtu5pZpTKGSCIA5Zent7wmC6HCJ5mFgJkuk5cwAvMBKiiujwa7t45ewP";

    #[test]
    fn takes_a_key_in_all_its_forms_and_signs() {
        let lines = format!("-----BEGIN PRIVATE KEY-----\n{}\n{}\n-----END PRIVATE KEY-----\n", &KEY[..64], &KEY[64..]);
        let in_one_line = lines.replace('\n', "\\n");
        let without = lines.replace('\n', " ");
        let twice = LENIENT.encode(&lines);
        for text in [&lines, &in_one_line, &without, &twice] {
            let Key::Es256(key) = Key::es256(text).unwrap() else { panic!() };
            let public = UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, key.public_key().as_ref().to_vec());
            let token = Key::Es256(key).sign(json!({ "kid": "x" }), &json!({ "iss": "é" }));
            let (signed, signature) = token.rsplit_once('.').unwrap();
            assert_eq!(signed, format!("{}.{}", URL_SAFE_NO_PAD.encode(r#"{"alg":"ES256","kid":"x"}"#), URL_SAFE_NO_PAD.encode(r#"{"iss":"é"}"#)));
            public.verify(signed.as_bytes(), &URL_SAFE_NO_PAD.decode(signature).unwrap()).unwrap();
        }
        for text in ["", "BEGIN", "not a key", "-----BEGIN PRIVATE KEY-----AAAA-----END PRIVATE KEY-----"] {
            assert!(Key::es256(text).is_err() && Key::rs256(text).is_err(), "{text}");
        }
    }
}
