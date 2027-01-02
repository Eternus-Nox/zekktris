//! Browsers (Web Push, apps/api/src/lib/webPush.ts). What they get is
//! encrypted for them (RFC 8291, in the form of RFC 8188): their service only
//! passes it on. A token tells the service who writes (VAPID, RFC 8292).

use super::{Device, Notification, Outcome};
use crate::keys::Key;
use crate::outside::Outside;
use aws_lc_rs::aead::{AES_128_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use aws_lc_rs::agreement::{ECDH_P256, EphemeralPrivateKey, UnparsedPublicKey, agree_ephemeral};
use aws_lc_rs::hkdf::{HKDF_SHA256, KeyType, Salt};
use aws_lc_rs::rand::SystemRandom;
use base64::Engine as _;
use base64::alphabet::URL_SAFE;
use base64::engine::general_purpose::{GeneralPurpose, NO_PAD, URL_SAFE_NO_PAD};
use hyper::header::{self, HeaderName};
use serde_json::json;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;
use tokio::time::Instant;
use url::Url;
use zk_core::id::Id;
use zk_core::random;
use zk_core::time::unix_ms;

/// The most that every service takes, all of it together.
const RECORD: usize = 4096;
/// What goes before the text: the salt, the length of a record, and our key
/// with its length. Behind it come a byte and the checksum.
const LONGEST_TEXT: usize = RECORD - (16 + 4 + 1 + 65) - (1 + 16);

/// Services answer in well under a second.
const PATIENCE: Duration = Duration::from_secs(10);

pub struct Settings {
    public_key: String,
    private_key: String,
    contact: String,
}

impl Settings {
    pub fn read(s: &zk_core::settings::Settings<impl Fn(&str) -> Option<String>>) -> Option<Settings> {
        Some(Settings {
            public_key: s.text("VAPID_PUBLIC_KEY")?,
            private_key: s.text("VAPID_PRIVATE_KEY")?,
            contact: s.text("VAPID_CONTACT_EMAIL").unwrap_or("admin@example.com".into()),
        })
    }

    pub fn signer(&self) -> Result<Key, String> {
        let keys = decoded::<32>(&self.private_key).zip(decoded::<65>(&self.public_key));
        let (secret, point) = keys.ok_or("not of the right length")?;
        Key::of_number(&secret, &point)
    }
}

/// A new pair, the public one first. Whoever has allowed notifications has done
/// so for one public key, and hears nothing from another.
pub fn new_keys() -> [String; 2] {
    let (secret, point) = Key::new_number();
    [point, secret].map(|key| URL_SAFE_NO_PAD.encode(key))
}

pub struct Browsers {
    pub public_key: String,
    contact: String,
    key: Key,
    /// By service: the header that says who we are, and since when it does.
    headers: Mutex<HashMap<String, (u64, String)>>,
    slow: Mutex<HashMap<String, Slow>>,
}

impl Browsers {
    pub fn new(settings: Settings) -> Option<Browsers> {
        match settings.signer() {
            Ok(key) => Some(Browsers { public_key: settings.public_key, contact: settings.contact, key, headers: Mutex::default(), slow: Mutex::default() }),
            Err(why) => {
                log!(Error, "push: the VAPID keys can't be used", err = why);
                None
            }
        }
    }

    pub(super) async fn send(&self, outside: &Outside, device: &Device, what: &Notification) -> Outcome {
        if self.is_resting(&device.address) {
            return Outcome::Lost;
        }
        let began = Instant::now();
        let answer = match self.letter(device, what) {
            Ok((to, authorization, body)) => {
                let headers = [
                    (header::CONTENT_TYPE, "application/octet-stream"),
                    (header::CONTENT_ENCODING, "aes128gcm"),
                    // Four weeks, for a browser that isn't running.
                    (HeaderName::from_static("ttl"), "2419200"),
                    (HeaderName::from_static("urgency"), "normal"),
                    (header::AUTHORIZATION, &authorization),
                    // Some firewalls turn away what lacks these two.
                    (header::ACCEPT, "*/*"),
                    (header::USER_AGENT, "Zekktris/1.0"),
                ];
                outside.post(&to, &headers, body.into(), PATIENCE).await.map_err(|why| why.as_str())
            }
            Err(why) => Err(why),
        };
        self.took(device.id, &device.address, began, Instant::now());
        let status = answer.map(|a| a.status);
        if status.is_ok_and(|s| s.is_success()) {
            return Outcome::Arrived;
        }
        let why = status.map_or_else(|why| why.to_owned(), |s| s.as_u16().to_string());
        log!(Warn, "push: a web push was not delivered", id = device.id, status = why);
        if status.is_ok_and(|s| [404, 410].contains(&s.as_u16())) { Outcome::Gone } else { Outcome::Lost }
    }

    fn letter(&self, device: &Device, what: &Notification) -> Result<(Url, String, Vec<u8>), &'static str> {
        let text = serde_json::to_vec(what).map_err(|_| "cannot be written")?;
        if text.len() > LONGEST_TEXT {
            return Err("too long");
        }
        let to = Url::parse(&device.address).map_err(|_| "not an address")?;
        let key = device.p256dh.as_deref().and_then(decoded::<65>).filter(|point| point[0] == 4);
        let (key, auth) = key.zip(device.auth.as_deref().and_then(decoded::<16>)).ok_or("not a key")?;
        let body = sealed(&key, &auth, text).ok_or("not a key")?;
        Ok((to.clone(), self.authorization(to.origin().ascii_serialization()), body))
    }

    fn authorization(&self, service: String) -> String {
        /// The standard asks to use one again, and allows a day.
        const GOOD_FOR_S: u64 = 12 * 3600;
        const USED_FOR_MS: u64 = 3_600_000;
        /// Anyone can name new services without end.
        const MOST: usize = 100;
        let now = unix_ms();
        let mut headers = self.headers.lock().expect("never poisoned");
        // One from the future: the clock was wrong then, and so is the token.
        if let Some((_, header)) = headers.get(&service).filter(|(since, _)| (*since..since + USED_FOR_MS).contains(&now)) {
            return header.clone();
        }
        let claims = json!({ "aud": service, "exp": now / 1000 + GOOD_FOR_S, "sub": format!("mailto:{}", self.contact) });
        let header = format!("vapid t={}, k={}", self.key.sign(json!({ "typ": "JWT" }), &claims), self.public_key);
        if headers.len() >= MOST {
            headers.clear();
        }
        headers.insert(service, (now, header.clone()));
        header
    }
}

// ── Those that take their time ──────────────────────────────────────────────

/// Whether it is the service of one of the browsers that people have. Those
/// answer: when they seem slow it is our own line.
pub fn is_known(address: &str) -> bool {
    let Ok(url) = Url::parse(address) else { return false };
    let known = |host: &str| {
        ["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"].contains(&host)
            || host.strip_suffix(".notify.windows.com").is_some_and(|name| !name.contains('.'))
    };
    url.scheme() == "https" && url.port().is_none() && url.host_str().is_some_and(known)
}

/// More than it takes to find an address when a name server is down, and less
/// than we wait for one that never comes.
const TOO_SLOW: Duration = Duration::from_millis(4700);
/// So often in a row, and it is left alone for a while. Each of these takes up
/// a place that others wait for.
const TOO_OFTEN: u32 = 3;
const REST: Duration = Duration::from_secs(5 * 60);
const MOST_SLOW: usize = 10_000;

struct Slow {
    in_a_row: u32,
    at: Instant,
}

impl Browsers {
    fn took(&self, id: Id, address: &str, began: Instant, ended: Instant) {
        if is_known(address) {
            return;
        }
        let mut slow = self.slow.lock().expect("never poisoned");
        if ended - began <= TOO_SLOW {
            slow.remove(address);
            return;
        }
        let before = slow.get(address);
        // Many at once that find it slow are one time.
        if before.is_some_and(|s| began < s.at) {
            return;
        }
        let in_a_row = before.map_or(0, |s| s.in_a_row) + 1;
        if slow.len() >= MOST_SLOW {
            slow.clear();
        }
        slow.insert(address.to_owned(), Slow { in_a_row, at: ended });
        if in_a_row == TOO_OFTEN {
            log!(Warn, "push: an endpoint keeps being slow, passing it over for a while", id = id);
        }
    }

    fn is_resting(&self, address: &str) -> bool {
        let mut slow = self.slow.lock().expect("never poisoned");
        let Some(s) = slow.get_mut(address).filter(|s| s.in_a_row >= TOO_OFTEN) else { return false };
        if s.at.elapsed() < REST {
            return true;
        }
        // Once more. If it is slow again it goes back to rest.
        s.in_a_row = TOO_OFTEN - 1;
        false
    }
}

// ── Encryption ──────────────────────────────────────────────────────────────

/// A key in the letters of base64, those for addresses or the older ones.
pub fn decoded<const N: usize>(text: &str) -> Option<[u8; N]> {
    const LENIENT: GeneralPurpose = GeneralPurpose::new(&URL_SAFE, NO_PAD.with_decode_allow_trailing_bits(true));
    let text = text.strip_suffix("==").or(text.strip_suffix('=')).unwrap_or(text);
    LENIENT.decode(text.replace('+', "-").replace('/', "_")).ok()?.try_into().ok()
}

/// What only the browser with this key can read. `None`: there is no such key.
fn sealed(theirs: &[u8; 65], auth: &[u8], text: Vec<u8>) -> Option<Vec<u8>> {
    let ours = EphemeralPrivateKey::generate(&ECDH_P256, &SystemRandom::new()).ok()?;
    let our_point = ours.compute_public_key().ok()?;
    let our_point = our_point.as_ref();
    let secret = agree_ephemeral(ours, UnparsedPublicKey::new(&ECDH_P256, theirs), (), |shared| Ok(shared_secret(shared, auth, theirs, our_point))).ok()?;
    Some(record(text, &secret, random::bytes(), our_point))
}

fn shared_secret(shared: &[u8], auth: &[u8], theirs: &[u8], ours: &[u8]) -> [u8; 32] {
    derived(auth, shared, &[b"WebPush: info\0", theirs, ours])
}

/// RFC 8188, for a text that fits one record.
fn record(mut text: Vec<u8>, secret: &[u8], salt: [u8; 16], key_id: &[u8]) -> Vec<u8> {
    let key: [u8; 16] = derived(&salt, secret, &[b"Content-Encoding: aes128gcm\0"]);
    let nonce: [u8; 12] = derived(&salt, secret, &[b"Content-Encoding: nonce\0"]);
    // This record is the last. A 1 would promise another.
    text.push(2);
    let key = LessSafeKey::new(UnboundKey::new(&AES_128_GCM, &key).expect("a key of this length"));
    key.seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce), Aad::empty(), &mut text).expect("not that long");
    [&salt, &(RECORD as u32).to_be_bytes()[..], &[key_id.len() as u8], key_id, &text].concat()
}

fn derived<const N: usize>(salt: &[u8], secret: &[u8], info: &[&[u8]]) -> [u8; N] {
    struct Length(usize);
    impl KeyType for Length {
        fn len(&self) -> usize {
            self.0
        }
    }
    let mut bytes = [0; N];
    let key = Salt::new(HKDF_SHA256, salt).extract(secret);
    key.expand(info, Length(N)).and_then(|key| key.fill(&mut bytes)).expect("not that long");
    bytes
}

#[cfg(test)]
mod tests {
    use super::*;
    use aws_lc_rs::agreement::{PrivateKey, agree};
    use serde_json::{Map, Value};

    /// The example of RFC 8291 (section 5 and appendix A).
    #[test]
    fn writes_the_bytes_of_the_standard() {
        let shared: [u8; 32] = decoded("kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs").unwrap();
        let theirs: [u8; 65] = decoded("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4").unwrap();
        let ours: [u8; 65] = decoded("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8").unwrap();
        let auth: [u8; 16] = decoded("BTBZMqHH6r4Tts7J_aSIgg").unwrap();
        let secret = shared_secret(&shared, &auth, &theirs, &ours);
        let letter = record(b"When I grow up, I want to be a watermelon".to_vec(), &secret, decoded("DGv6ra1nlYgDCS1FRnbzlw").unwrap(), &ours);
        let expected = "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A\
                        _yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN";
        assert_eq!(URL_SAFE_NO_PAD.encode(letter), expected);
    }

    struct Browser {
        key: PrivateKey,
        device: Device,
    }

    fn browser() -> Browser {
        let key = PrivateKey::generate(&ECDH_P256).unwrap();
        let point = URL_SAFE_NO_PAD.encode(key.compute_public_key().unwrap());
        let auth = URL_SAFE_NO_PAD.encode(random::bytes::<16>());
        let device = Device { id: Id(1), whose: Id(2), kind: "browser".into(), address: "https://push.example/x".into(), p256dh: Some(point), auth: Some(auth) };
        Browser { key, device }
    }

    impl Browser {
        fn open(&self, letter: &[u8]) -> Option<Vec<u8>> {
            let (head, text) = letter.split_at(86);
            let theirs: [u8; 65] = decoded(self.device.p256dh.as_ref()?)?;
            let auth: [u8; 16] = decoded(self.device.auth.as_ref()?)?;
            let secret = agree(&self.key, UnparsedPublicKey::new(&ECDH_P256, &head[21..]), (), |shared| Ok(shared_secret(shared, &auth, &theirs, &head[21..])));
            let key: [u8; 16] = derived(&head[..16], &secret.ok()?, &[b"Content-Encoding: aes128gcm\0"]);
            let nonce: [u8; 12] = derived(&head[..16], &secret.ok()?, &[b"Content-Encoding: nonce\0"]);
            let key = LessSafeKey::new(UnboundKey::new(&AES_128_GCM, &key).unwrap());
            let mut text = text.to_vec();
            key.open_in_place(Nonce::assume_unique_for_key(nonce), Aad::empty(), &mut text).ok().map(|text| text.to_vec())
        }
    }

    fn sender() -> Browsers {
        let settings = Settings {
            public_key: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U".into(),
            private_key: "UUxI4O8-FbRouAevSmBQ6o18hgE4nSG3qwvJTfKc-ls".into(),
            contact: "ops@example.com".into(),
        };
        Browsers::new(settings).unwrap()
    }

    #[test]
    fn only_that_browser_can_read_it() {
        let (sender, one, other) = (sender(), browser(), browser());
        let what = Notification { title: "漢字 😀".into(), data: Map::from_iter([("a".into(), Value::Null)]), ..Notification::default() };
        let (to, authorization, letter) = sender.letter(&one.device, &what).unwrap();
        assert_eq!(to.as_str(), "https://push.example/x");
        let text = r#"{"title":"漢字 😀","body":"","url":"","tag":"","data":{"a":null}}"#;
        assert_eq!(one.open(&letter).unwrap(), [text.as_bytes(), &[2]].concat());
        assert_eq!(other.open(&letter), None);
        // Another key and salt each time, and the same token.
        let again = sender.letter(&one.device, &what).unwrap();
        assert!(letter[..16] != again.2[..16] && letter[21..86] != again.2[21..86] && authorization == again.1);
        let claims = authorization.strip_prefix("vapid t=").unwrap().split('.').nth(1).unwrap();
        let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(claims).unwrap()).unwrap();
        assert_eq!((&claims["aud"], &claims["sub"]), (&"https://push.example".into(), &"mailto:ops@example.com".into()));
    }

    #[test]
    fn writes_nothing_that_nobody_would_take() {
        let (sender, device) = (sender(), browser().device);
        let long = |len: usize| Notification { title: "x".repeat(len - r#"{"title":"","body":"","url":"","tag":""}"#.len()), ..Notification::default() };
        assert_eq!(sender.letter(&device, &long(LONGEST_TEXT)).unwrap().2.len(), RECORD);
        assert_eq!(sender.letter(&device, &long(LONGEST_TEXT + 1)).unwrap_err(), "too long");
        let point = device.p256dh.clone().unwrap();
        let other = if &point[80..81] == "A" { "B" } else { "A" };
        let elsewhere = format!("{}{other}{}", &point[..80], &point[81..]);
        for (p256dh, auth) in [("", "BTBZMqHH6r4Tts7J_aSIgg"), (&point, "BTBZMqHH6r4Tts7J_aSI"), (&point, "!"), (&elsewhere, "BTBZMqHH6r4Tts7J_aSIgg")] {
            let device = Device { p256dh: Some(p256dh.into()), auth: Some(auth.into()), ..device.clone() };
            assert_eq!(sender.letter(&device, &Notification::default()).unwrap_err(), "not a key", "{p256dh} {auth}");
        }
        // The older letters of base64 do as well.
        let older = Device { p256dh: Some(point.replace('-', "+").replace('_', "/") + "="), ..device };
        assert!(sender.letter(&older, &Notification::default()).is_ok());
    }

    #[test]
    fn leaves_alone_who_keeps_being_slow() {
        let (sender, address) = (sender(), "https://push.example/x");
        let long_ago = Instant::now() - REST - Duration::from_secs(100);
        let slow = |second: u64| {
            let began = long_ago + Duration::from_secs(second);
            sender.took(Id(1), address, began, began + TOO_SLOW + Duration::from_millis(1));
        };
        // Many at once are one time, and a quick one begins anew.
        slow(0);
        slow(1);
        slow(2);
        slow(10);
        assert!(!sender.is_resting(address));
        sender.took(Id(1), address, long_ago, long_ago + TOO_SLOW);
        [20, 30, 40].into_iter().for_each(slow);
        // It has rested by now: once more.
        assert!(!sender.is_resting(address));
        sender.took(Id(1), address, Instant::now() - TOO_SLOW * 2, Instant::now());
        assert!(sender.is_resting(address) && sender.is_resting(address));
        for known in ["https://fcm.googleapis.com/fcm/send/x", "https://a-1.notify.windows.com/w"] {
            for second in [0, 10, 20, 30] {
                let began = long_ago + Duration::from_secs(second);
                sender.took(Id(1), known, began, began + TOO_SLOW * 2);
            }
            assert!(is_known(known) && !sender.is_resting(known));
        }
        for other in ["http://fcm.googleapis.com/x", "https://fcm.googleapis.com:8443/x", "https://a.b.notify.windows.com/", "https://notify.windows.com/", "https://fcm.googleapis.com.example/"] {
            assert!(!is_known(other), "{other}");
        }
    }
}
