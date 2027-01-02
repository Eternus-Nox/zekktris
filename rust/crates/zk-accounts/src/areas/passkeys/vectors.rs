//! For the tests: what Node says of passkeys, right ones and wrong ones
//! (tools/passkey-vectors.mjs).

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Deserialize)]
pub struct Vectors {
    /// Bytes, and the first item in them.
    pub cbor: Vec<(String, Value)>,
    pub keys: Vec<(String, String)>,
    pub points: Points,
    /// Key, data, signature, and whether it fits.
    pub signatures: Vec<(String, String, String, bool)>,
    /// By the address of the server.
    pub sites: BTreeMap<String, Site>,
}

#[derive(Deserialize)]
pub struct Points {
    pub on: Vec<String>,
    pub off: Vec<String>,
}

#[derive(Deserialize)]
pub struct Site {
    /// Answer, challenge, and what comes of it.
    pub added: Vec<(Value, String, Value)>,
    /// Answer, challenge, whose it is, its key, how often it was used, and what
    /// comes of it.
    pub signed: Vec<(Value, String, String, String, i64, Value)>,
}

pub fn vectors() -> Vectors {
    serde_json::from_str(include_str!("../../../tests/vectors/passkeys.json")).unwrap()
}

pub fn bytes(text: &str) -> Vec<u8> {
    URL_SAFE_NO_PAD.decode(text).unwrap()
}
