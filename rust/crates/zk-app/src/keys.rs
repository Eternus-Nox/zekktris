//! Keys, and the tokens they sign (apps/api/src/lib/jwt.ts).

use aws_lc_rs::agreement::{ECDH_P256, PrivateKey};
use aws_lc_rs::encoding::{AsBigEndian as _, EcPrivateKeyBin};
use aws_lc_rs::rand::SystemRandom;
use aws_lc_rs::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, RSA_PKCS1_SHA256, RsaKeyPair};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, Mac as _};
use serde_json::Value;
use sha2::Sha256;
use zk_core::js;
use zk_core::token::keyed;

pub enum Key {
    /// On the curve P-256.
    Es256(EcdsaKeyPair),
    Rs256(Box<RsaKeyPair>),
    /// Whoever is to check it has to know it too.
    Hs256(Hmac<Sha256>),
}

impl Key {
    pub fn hs256(secret: &str) -> Key {
        Key::Hs256(keyed(secret.as_bytes()))
    }

    /// Out of a PEM file.
    pub fn es256(pem: &str) -> Result<Key, String> {
        EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &pkcs8(pem)).map(Key::Es256).map_err(|e| e.to_string())
    }

    pub fn rs256(pem: &str) -> Result<Key, String> {
        RsaKeyPair::from_pkcs8(&pkcs8(pem)).map(|key| Key::Rs256(Box::new(key))).map_err(|e| e.to_string())
    }

    /// The number itself, and the point that belongs to it.
    pub fn of_number(secret: &[u8], point: &[u8]) -> Result<Key, String> {
        let key = EcdsaKeyPair::from_private_key_and_public_key(&ECDSA_P256_SHA256_FIXED_SIGNING, secret, point);
        key.map(Key::Es256).map_err(|e| e.to_string())
    }

    /// A new one, as [`Key::of_number`] takes it: the number, and the point.
    pub fn new_number() -> (Vec<u8>, Vec<u8>) {
        let key = PrivateKey::generate(&ECDH_P256).expect("the system's random source");
        let number: EcPrivateKeyBin = key.as_be_bytes().expect("a number of this curve");
        (number.as_ref().to_vec(), key.compute_public_key().expect("its point").as_ref().to_vec())
    }

    /// A JSON Web Token (RFC 7515). `head` says what it has besides the kind
    /// of signature.
    pub fn sign(&self, mut head: Value, claims: &Value) -> String {
        let kind = match self {
            Key::Es256(_) => "ES256",
            Key::Rs256(_) => "RS256",
            Key::Hs256(_) => "HS256",
        };
        head["alg"] = kind.into();
        let signed = format!("{}.{}", URL_SAFE_NO_PAD.encode(head.to_string()), URL_SAFE_NO_PAD.encode(claims.to_string()));
        let random = SystemRandom::new();
        let signature = match self {
            Key::Es256(key) => key.sign(&random, signed.as_bytes()).expect("the system's random source").as_ref().to_vec(),
            Key::Rs256(key) => {
                let mut signature = vec![0; key.public_modulus_len()];
                key.sign(&RSA_PKCS1_SHA256, &random, signed.as_bytes(), &mut signature).expect("a signature of the right length");
                signature
            }
            Key::Hs256(key) => key.clone().chain_update(&signed).finalize().into_bytes().to_vec(),
        };
        format!("{signed}.{}", URL_SAFE_NO_PAD.encode(signature))
    }
}

/// What is in a PEM file, read in Node's way, which lets much go by. In a line of
/// `.env` its line breaks have become `\n`, spaces, or nothing at all, and some
/// have put all of it into base64 again. Behind it there may be more, copied along
/// by mistake: the end of a line in Google's file, or what the shell says next.
fn pkcs8(text: &str) -> Vec<u8> {
    let pem = if text.contains("BEGIN") { text.replace("\\n", "\n") } else { String::from_utf8_lossy(&js::base64(text)).into_owned() };
    js::base64(&pem.replace("-----BEGIN PRIVATE KEY-----", "").replace("-----END PRIVATE KEY-----", ""))
}

#[cfg(test)]
mod tests {
    use super::*;
    use aws_lc_rs::encoding::{AsDer as _, Pkcs8V1Der};
    use aws_lc_rs::rsa::KeySize;
    use aws_lc_rs::signature::{ECDSA_P256_SHA256_FIXED, KeyPair as _, RSA_PKCS1_2048_8192_SHA256, UnparsedPublicKey, VerificationAlgorithm};
    use base64::engine::general_purpose::STANDARD;
    use serde_json::json;

    /// As Apple hands them out: with the point, and the curve named twice. It is
    /// the sender's in the example of RFC 8291.
    const KEY: &str = "MIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQgyfWPiYE+n46HLnH0KqZOF1fJJU3MYrct3AELtAQ+oRygCgYIKoZIzj0DAQehRANCAAT+M/SrDepxkU21WCP3O1SUj0EwbZIHMtu5pZpTKGSCIA5Zent7wmC6HCJ5mFgJkuk5cwAvMBKiiujwa7t45ewP";

    /// A key the ways people have put it into `.env`. Node reads every one.
    fn forms(key: &str) -> Vec<String> {
        let lines = format!("-----BEGIN PRIVATE KEY-----\n{}\n{}\n-----END PRIVATE KEY-----\n", &key[..64], &key[64..]);
        let in_one_line = lines.replace('\n', "\\n");
        let twice = STANDARD.encode(&lines);
        vec![
            lines.replace('\n', " "),
            // With the end of its line in Google's file, in quotes, and out of an
            // editor that marks its files.
            format!("{in_one_line}\","),
            format!("'{in_one_line}'"),
            format!("\u{feff}{lines}"),
            // With what the shell says after `base64 -w0`, also where no `=` ends it.
            format!("{twice}root@Tower:~#"),
            format!("{}root@Tower:~#", STANDARD.encode(lines.trim_end()).trim_end_matches('=')),
            format!("{lines}AAAA"),
            format!("{lines}abcdefg"),
            in_one_line,
            twice,
            lines,
        ]
    }

    #[test]
    fn takes_a_key_in_all_its_forms_and_signs() {
        let large = RsaKeyPair::generate(KeySize::Rsa2048).unwrap();
        let of_google: Pkcs8V1Der = large.as_der().unwrap();
        let checks: [(Vec<String>, fn(&str) -> Result<Key, String>, &str, &dyn VerificationAlgorithm); 2] = [
            (forms(KEY), Key::es256, "ES256", &ECDSA_P256_SHA256_FIXED),
            (forms(&STANDARD.encode(of_google.as_ref())), Key::rs256, "RS256", &RSA_PKCS1_2048_8192_SHA256),
        ];
        for (forms, read, kind, algorithm) in checks {
            for text in forms {
                let key = read(&text).unwrap_or_else(|why| panic!("{text}: {why}"));
                let public = match &key {
                    Key::Es256(key) => key.public_key().as_ref().to_vec(),
                    Key::Rs256(key) => key.public_key().as_ref().to_vec(),
                    Key::Hs256(_) => unreachable!(),
                };
                let token = key.sign(json!({ "kid": "x" }), &json!({ "iss": "é" }));
                let (signed, signature) = token.rsplit_once('.').unwrap();
                let head = format!(r#"{{"alg":"{kind}","kid":"x"}}"#);
                assert_eq!(signed, format!("{}.{}", URL_SAFE_NO_PAD.encode(head), URL_SAFE_NO_PAD.encode(r#"{"iss":"é"}"#)));
                UnparsedPublicKey::new(algorithm, public).verify(signed.as_bytes(), &URL_SAFE_NO_PAD.decode(signature).unwrap()).unwrap();
            }
        }
        let (number, point) = Key::new_number();
        assert_eq!((number.len(), point.len(), point[0]), (32, 65, 4));
        assert!(Key::of_number(&number, &point).is_ok() && Key::of_number(&number, &Key::new_number().1).is_err());
        for text in ["", "BEGIN", "not a key", "-----BEGIN PRIVATE KEY-----AAAA-----END PRIVATE KEY-----"] {
            assert!(Key::es256(text).is_err() && Key::rs256(text).is_err(), "{text}");
        }
    }
}
