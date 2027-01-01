//! Whether a device has answered right (apps/api/src/lib/webauthn.ts), after
//! sections 7.1 and 7.2 of https://www.w3.org/TR/webauthn-3/.
//!
//! A passkey is for the name of one host, and a browser says from which page it
//! was used. Both are the web app's (PUBLIC_URL). The iPhone app's passkeys name
//! the same page. The Android app's would name the key it is signed with, and
//! that isn't taken.
//!
//! Left out on purpose:
//! - Attestation, in which a manufacturer vouches for a device. We don't ask for
//!   it: people sign in with whatever they have.
//! - Whether a passkey that couldn't be backed up when it was made suddenly can.
//!   What it said at the time isn't kept.

use super::cbor::{self, Item, Map, Wrong};
use super::keys::Key;
use crate::refusal::{Refusal, internal};
use base64::Engine as _;
use base64::engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD};
use sha2::{Digest as _, Sha256};
use url::Url;
use zk_core::id::Id;
use zk_core::js;
use zk_core::json::Value;

/// What passkeys are for.
pub struct Site {
    /// The name of the host.
    pub id: String,
    origin: String,
}

impl Site {
    pub fn of(public_url: &str) -> Result<Site, Refusal> {
        let url = Url::parse(public_url).map_err(internal)?;
        Ok(Site { id: url.host_str().unwrap_or_default().to_owned(), origin: url.origin().ascii_serialization() })
    }
}

// What a device says of itself and the person (section 6.1).
const PRESENT: u8 = 0x01;
const VERIFIED: u8 = 0x04;
const CAN_BE_BACKED_UP: u8 = 0x08;
const BACKED_UP: u8 = 0x10;
const WITH_PASSKEY: u8 = 0x40;
const WITH_EXTENSIONS: u8 = 0x80;

/// A new passkey, the way it is kept.
#[derive(Debug, PartialEq)]
pub struct New {
    pub id: String,
    pub key: String,
    pub counter: i64,
    pub transports: Option<Vec<String>>,
    /// By somebody's password manager. It isn't on one device alone.
    pub backed_up: bool,
}

/// Section 7.1: a passkey that was made just now for this site, when it was asked
/// with `challenge`.
pub fn added(site: &Site, answer: &Value, challenge: &str) -> Result<New, Wrong> {
    let (id, parts) = outside(answer)?;
    let client = client_data(site, parts, "webauthn.create", challenge)?;
    let attestation = bytes(get(parts, "attestationObject"))?;
    let Item::Map(attestation) = cbor::only(&attestation)? else { return Err("attestation: not a map") };
    let Some(Item::Bytes(data)) = attestation.get("authData") else { return Err("attestation: no authenticator data") };
    let Said { flags, counter, passkey } = said(site, data)?;
    let (own_id, key) = passkey.ok_or("authenticator data: no passkey")?;
    if own_id != decoded(id)? {
        return Err("response: ID of another passkey");
    }
    vouched_for(&attestation, &Key::read(key)?, &[data, &client[..]].concat())?;
    Ok(New { id: id.to_owned(), key: URL_SAFE_NO_PAD.encode(key), counter, transports: transports(get(parts, "transports")), backed_up: flags & BACKED_UP != 0 })
}

/// A passkey that was added once.
pub struct Kept<'a> {
    pub who: Id,
    pub key: &'a str,
    pub counter: i64,
}

/// Section 7.2, for the passkey with the ID in `answer`. How often it has been
/// used by now, or `None` if the signature isn't its own.
pub fn signed(site: &Site, answer: &Value, challenge: &str, kept: &Kept) -> Result<Option<i64>, Wrong> {
    let (_, parts) = outside(answer)?;
    // Its ID has said already whose it is. If the device names them too, it has to
    // be the same one.
    let named = get(parts, "userHandle");
    if is_truthy(named) && bytes(named)? != kept.who.to_string().as_bytes() {
        return Err("response: for another account");
    }
    let client = client_data(site, parts, "webauthn.get", challenge)?;
    let data = bytes(get(parts, "authenticatorData"))?;
    let Said { flags, counter, .. } = said(site, &data)?;
    // It stands for the password and the second factor. So it isn't enough to have
    // the device: it has to have looked who holds it.
    if flags & VERIFIED == 0 {
        return Err("authenticator data: person not checked");
    }
    let key = decoded(kept.key)?;
    let key = Key::read(&key)?;
    let signature = bytes(get(parts, "signature"))?;
    if !key.fits(&[&data, &client[..]].concat(), &signature) {
        return Ok(None);
    }
    // One that counts only counts up. If it doesn't, there are two of it. Those
    // that are on several devices always say 0.
    if (counter > 0 || kept.counter > 0) && counter <= kept.counter {
        return Err("authenticator data: counter not higher than last time");
    }
    Ok(Some(counter))
}

/// Whether it can be the ID of a passkey: 1023 bytes at most.
pub fn is_id(id: &str) -> bool {
    (1..=1364).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// How a device can be reached, in the words of browsers: `internal`, `usb`. Only
/// they read it again. It can be a word that we don't know yet.
pub fn transports(said: &Value) -> Option<Vec<String>> {
    let Value::List(words) = said else { return None };
    let word = |word: &Value| match word {
        Value::Text(word) if (1..=32).contains(&word.len()) && word.bytes().all(|b| b.is_ascii_lowercase() || b == b'-') => Some(word.clone()),
        _ => None,
    };
    Some(words.iter().filter_map(word).take(10).collect())
}

// ── What is in an answer ────────────────────────────────────────────────────

pub fn get<'v>(of: &'v Value, name: &str) -> &'v Value {
    let Value::Object(values) = of else { return &Value::Null };
    values.iter().find(|(n, _)| n == name).map_or(&Value::Null, |(_, value)| value)
}

/// As JavaScript sees it.
fn is_truthy(value: &Value) -> bool {
    !matches!(value, Value::Null | Value::Flag(false)) && *value != Value::Number(0.0) && *value != Value::Text(String::new())
}

fn is_object(value: &Value) -> bool {
    matches!(value, Value::Object(_) | Value::List(_))
}

/// Around both kinds of answers: the ID of the passkey, and the rest.
fn outside(answer: &Value) -> Result<(&str, &Value), Wrong> {
    let (id, raw, parts) = (get(answer, "id"), get(answer, "rawId"), get(answer, "response"));
    match id {
        Value::Text(text) if is_id(text) && id == raw => match get(answer, "type") {
            Value::Text(kind) if kind == "public-key" => if is_object(parts) { Ok((text, parts)) } else { Err("response: not an object") },
            _ => Err("response: not a passkey"),
        },
        _ => Err("response: no proper ID"),
    }
}

/// Far more than any of them has.
const LONGEST: usize = 64 * 1024;

fn bytes(part: &Value) -> Result<Vec<u8>, Wrong> {
    match part {
        Value::Text(text) if js::len16(text) <= LONGEST => decoded(text),
        _ => Err("response: part missing or too long"),
    }
}

/// In the one way in which it is to be written. Some software fills it up with
/// `=`, which it shouldn't.
fn decoded(text: &str) -> Result<Vec<u8>, Wrong> {
    URL_SAFE_NO_PAD.decode(text).or_else(|_| URL_SAFE.decode(text)).map_err(|_| "response: not base64url")
}

/// Section 5.8.1: what the browser was asked for, and on which page. The passkey
/// signs the hash of it.
fn client_data(site: &Site, parts: &Value, kind: &str, challenge: &str) -> Result<[u8; 32], Wrong> {
    let bytes = bytes(get(parts, "clientDataJSON"))?;
    let text = String::from_utf8_lossy(&bytes);
    let data = Value::parse(text.strip_prefix('\u{FEFF}').unwrap_or(&text)).filter(is_object).ok_or("client data: not a JSON object")?;
    let says = |name, what: &str| matches!(get(&data, name), Value::Text(text) if text == what);
    if !says("type", kind) {
        return Err("client data: for something else");
    }
    if !says("challenge", challenge) {
        return Err("client data: another challenge");
    }
    if !says("origin", &site.origin) {
        return Err("client data: another origin");
    }
    if is_truthy(get(&data, "crossOrigin")) || is_truthy(get(&data, "topOrigin")) {
        return Err("client data: inside another site");
    }
    Ok(Sha256::digest(&bytes).into())
}

/// By the device itself.
struct Said<'a> {
    flags: u8,
    counter: i64,
    /// Its ID and its key.
    passkey: Option<(&'a [u8], &'a [u8])>,
}

/// Section 6.1. There shouldn't be a passkey in it when somebody signs in. If
/// there is one, it changes nothing.
fn said<'a>(site: &Site, data: &'a [u8]) -> Result<Said<'a>, Wrong> {
    const SHORT: Wrong = "authenticator data: cut short";
    let (head, mut rest) = data.split_first_chunk::<37>().ok_or(SHORT)?;
    let [hash @ .., flags, a, b, c, d] = head;
    if *hash != *Sha256::digest(&site.id) {
        return Err("authenticator data: another site");
    }
    let has = |flag| flags & flag != 0;
    if !has(PRESENT) {
        return Err("authenticator data: nobody present");
    }
    if has(BACKED_UP) && !has(CAN_BE_BACKED_UP) {
        return Err("authenticator data: backed up, which it says it can not be");
    }
    let mut passkey = None;
    if has(WITH_PASSKEY) {
        // First which model it is, and how long the ID is.
        let ([_model @ .., high, low], behind) = rest.split_first_chunk::<18>().ok_or(SHORT)?;
        let (id, key) = behind.split_at_checked(u16::from_be_bytes([*high, *low]).into()).ok_or("CBOR: cut short")?;
        (_, rest) = cbor::first(key)?;
        passkey = Some((id, &key[..key.len() - rest.len()]));
    }
    if has(WITH_EXTENSIONS) {
        let extensions;
        (extensions, rest) = cbor::first(rest)?;
        if !matches!(extensions, Item::Map(_)) {
            return Err("authenticator data: odd extensions");
        }
    }
    if !rest.is_empty() {
        return Err("authenticator data: bytes after the end");
    }
    Ok(Said { flags: *flags, counter: u32::from_be_bytes([*a, *b, *c, *d]).into(), passkey })
}

/// As section 7.1 wants it of a site that doesn't ask who vouches for a device.
/// The browser then sends nothing of that kind, or something that is signed with
/// the new passkey itself (section 5.1.3), which at least shows that it works.
fn vouched_for(attestation: &Map, key: &Key, signed: &[u8]) -> Result<(), Wrong> {
    let Some(Item::Text(format)) = attestation.get("fmt") else { return Err("attestation: no format") };
    match (*format, attestation.get("attStmt")) {
        ("none", Some(Item::Map(statement))) if statement.is_empty() => Ok(()),
        ("none", _) => Err("attestation: not empty"),
        ("packed", Some(Item::Map(statement))) if statement.get("x5c").is_none() => match (statement.get("alg"), statement.get("sig")) {
            (Some(Item::Number(alg)), Some(Item::Bytes(signature))) if *alg == key.algorithm() && key.fits(signed, signature) => Ok(()),
            _ => Err("attestation: wrong signature"),
        },
        // The others are by manufacturers. The browser should have taken them out, so
        // they aren't read. To refuse them would keep nobody out: whoever sends one can
        // leave it away.
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::super::vectors::vectors;
    use super::*;
    use serde_json::json;

    fn value(of: &serde_json::Value) -> Value {
        Value::parse(&of.to_string()).unwrap()
    }

    /// Also those in the standard, and those that Chrome has sent.
    #[test]
    fn judges_a_new_passkey_as_node_does() {
        for (address, asked) in vectors().sites {
            let site = Site::of(&address).unwrap();
            for (answer, challenge, nodes) in asked.added {
                let ours = match added(&site, &value(&answer), &challenge) {
                    Ok(New { id, key, counter, transports, backed_up }) => {
                        json!({ "credentialId": id, "publicKey": key, "counter": counter, "transports": transports, "backedUp": backed_up })
                    }
                    Err(why) => json!(why),
                };
                assert_eq!(ours, nodes, "{answer}");
            }
        }
    }

    #[test]
    fn judges_a_sign_in_as_node_does() {
        for (address, asked) in vectors().sites {
            let site = Site::of(&address).unwrap();
            for (answer, challenge, who, key, counter, nodes) in asked.signed {
                let kept = Kept { who: Id::parse(&who).unwrap(), key: &key, counter };
                let ours = signed(&site, &value(&answer), &challenge, &kept).map_or_else(|why| json!(why), |counter| json!({ "counter": counter }));
                assert_eq!(ours, nodes, "{answer}");
            }
        }
    }

    #[test]
    fn no_part_is_longer_than_it_may_be() {
        let text = |text: String| bytes(&Value::Text(text)).map(|bytes| bytes.len());
        assert_eq!(text("A".repeat(LONGEST)), Ok(48 * 1024));
        for long in ["A".repeat(LONGEST + 4), "é".repeat(LONGEST + 1)] {
            assert_eq!(text(long), Err("response: part missing or too long"));
        }
        assert_eq!(text("é".repeat(LONGEST)), Err("response: not base64url"));
    }
}
