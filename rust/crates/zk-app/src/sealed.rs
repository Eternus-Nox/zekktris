//! Secrets that are kept so that they can be read again: whoever gets hold of
//! the database alone can do nothing with them (apps/api/src/lib/fieldCrypto.ts).

use aws_lc_rs::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use zk_core::settings::Settings;
use zk_core::{hex, js, random};

pub struct Key(LessSafeKey);

/// The three parts, in the order in which Node writes them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sealed {
    pub nonce: [u8; 12],
    pub tag: [u8; 16],
    pub text: Vec<u8>,
}

impl Key {
    pub fn new(key: &[u8; 32]) -> Key {
        Key(LessSafeKey::new(UnboundKey::new(&AES_256_GCM, key).expect("a key of this length")))
    }

    /// `with` isn't in it, but it can't be opened without the same.
    pub fn seal(&self, text: &str, with: &[u8]) -> Sealed {
        self.seal_as(random::bytes(), text, with)
    }

    fn seal_as(&self, nonce: [u8; 12], text: &str, with: &[u8]) -> Sealed {
        let mut text = text.as_bytes().to_vec();
        let tag = self.0.seal_in_place_separate_tag(Nonce::assume_unique_for_key(nonce), Aad::from(with), &mut text);
        let tag = tag.expect("a text that isn't gigabytes long").as_ref().try_into().expect("a tag of sixteen bytes");
        Sealed { nonce, tag, text }
    }

    /// `None`: with another key, for something else, or no longer whole.
    pub fn open(&self, Sealed { nonce, tag, text }: &Sealed, with: &[u8]) -> Option<String> {
        let mut text = [&text[..], tag].concat();
        let text = self.0.open_in_place(Nonce::assume_unique_for_key(*nonce), Aad::from(with), &mut text).ok()?;
        String::from_utf8(text.to_vec()).ok()
    }
}

/// In front of what is sealed. Without it a value is from a time, or a server,
/// without a key.
const SEALED: &str = "enc:v1:";

/// Those for columns of the database.
#[derive(Default)]
pub struct Keys {
    now: Option<Key>,
    /// Whoever runs this has had these before. They only open.
    before: Vec<Key>,
}

impl Keys {
    pub fn read(s: &mut Settings<impl Fn(&str) -> Option<String>>) -> Keys {
        const PROBLEM: &str = "must be 32 bytes: 64 hex chars or base64 of 32 bytes";
        let before = |list: &str| list.split(',').map(str::trim).filter(|key| !key.is_empty()).map(key).collect();
        Keys { now: s.or("FIELD_ENCRYPTION_KEY", None, PROBLEM, |text| key(text).map(Some)), before: s.or("FIELD_ENCRYPTION_KEYS_OLD", Vec::new(), PROBLEM, before) }
    }

    pub fn seal(&self, text: &str) -> String {
        let Some(key) = &self.now else { return text.to_owned() };
        let Sealed { nonce, tag, text } = key.seal(text, &[]);
        format!("{SEALED}{}:{}:{}", URL_SAFE_NO_PAD.encode(nonce), URL_SAFE_NO_PAD.encode(tag), URL_SAFE_NO_PAD.encode(text))
    }

    /// `None`: the key is lost.
    pub fn open(&self, kept: &str) -> Option<String> {
        let Some(sealed) = kept.strip_prefix(SEALED) else { return Some(kept.to_owned()) };
        let sealed = Sealed::read(sealed)?;
        self.now.iter().chain(&self.before).find_map(|key| key.open(&sealed, &[]))
    }

    /// What is kept, sealed with the key of now. `None`: it is that already, or
    /// there is no key. An error is for whoever runs the server.
    pub fn again(&self, kept: &str) -> Result<Option<String>, &'static str> {
        let Some(now) = &self.now else { return Ok(None) };
        if kept.strip_prefix(SEALED).and_then(Sealed::read).is_some_and(|sealed| now.open(&sealed, &[]).is_some()) {
            return Ok(None);
        }
        self.open(kept).map(|text| Some(self.seal(&text))).ok_or("it was sealed with a key that this server no longer has")
    }

    pub fn is_on(&self) -> bool {
        self.now.is_some()
    }
}

impl Sealed {
    /// `None`: it isn't whole.
    fn read(text: &str) -> Option<Sealed> {
        let parts: Vec<Vec<u8>> = text.split(':').map(|part| URL_SAFE_NO_PAD.decode(part).ok()).collect::<Option<_>>()?;
        let [nonce, tag, text] = parts.try_into().ok()?;
        Some(Sealed { nonce: nonce.try_into().ok()?, tag: tag.try_into().ok()?, text })
    }
}

/// Written as 64 hexadecimal digits, or as base64.
fn key(text: &str) -> Option<Key> {
    let bytes = hex::read(text).filter(|bytes| bytes.len() == 32).unwrap_or_else(|| js::base64(text));
    Some(Key::new(&bytes.try_into().ok()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEX: &str = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
    const BASE64: &str = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
    const NONCE: [u8; 12] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    /// Made by Node: `createCipheriv('aes-256-gcm', key, nonce)`, put together as
    /// `encryptField` does it.
    const NODES: [(&str, &str); 3] = [
        ("JBSWY3DPEHPK3PXP", "enc:v1:AAECAwQFBgcICQoL:lyacGMlAIjMMWAXXNqxN6A:DUCFTJzWhkvICcfAgrkgPQ"),
        ("é ☃", "enc:v1:AAECAwQFBgcICQoL:pL6cxDHvMlYybNqiPbqFGQ:hKv2-V1m"),
        ("", "enc:v1:AAECAwQFBgcICQoL:9MLbHcOIBaN7khccXQqBzA:"),
    ];

    fn keys(now: &str, before: &str) -> Keys {
        let get = |name: &str| Some(if name == "FIELD_ENCRYPTION_KEY" { now } else { before }.to_owned());
        let mut settings = Settings::new(get);
        let keys = Keys::read(&mut settings);
        assert!(settings.problems.is_empty(), "{:?}", settings.problems);
        keys
    }

    #[test]
    fn opens_what_node_has_sealed_and_seals_the_same_way() {
        for (text, kept) in NODES {
            for key in [HEX, &HEX.to_uppercase(), BASE64] {
                assert_eq!(keys(key, "").open(kept).as_deref(), Some(text));
            }
            let Sealed { nonce, tag, text } = key(HEX).unwrap().seal_as(NONCE, text, &[]);
            let parts: Vec<String> = [&nonce[..], &tag, &text].iter().map(|part| URL_SAFE_NO_PAD.encode(part)).collect();
            assert_eq!(format!("{SEALED}{}", parts.join(":")), kept);
        }
        let keys = keys(HEX, "");
        let (one, two) = (keys.seal("the same"), keys.seal("the same"));
        assert_ne!(one, two);
        assert_eq!([keys.open(&one), keys.open(&two)], [Some("the same".into()), Some("the same".into())]);
    }

    #[test]
    fn opens_with_the_keys_of_before() {
        let other = "ff".repeat(32);
        let kept = NODES[0].1;
        assert_eq!(keys(&other, "").open(kept), None);
        assert_eq!(keys(&other, &format!("{}, {BASE64} ,", "ee".repeat(32))).open(kept).as_deref(), Some(NODES[0].0));
        // Only the new one seals.
        assert_eq!(keys(HEX, "").open(&keys(&other, HEX).seal("x")), None);
        // And without any a value is as it was before there were keys.
        let none = keys("", "");
        assert_eq!((none.seal("x"), none.open("x"), none.open(kept)), ("x".into(), Some("x".into()), None));
    }

    #[test]
    fn seals_again_with_the_key_of_now() {
        let (of_now, other) = (keys(HEX, &"ff".repeat(32)), keys(&"ff".repeat(32), ""));
        assert!(of_now.is_on());
        assert_eq!(of_now.again(&of_now.seal("x")), Ok(None));
        for kept in ["x", &other.seal("x")] {
            let again = of_now.again(kept).unwrap().unwrap();
            assert_eq!(keys(HEX, "").open(&again).as_deref(), Some("x"), "{kept}");
        }
        assert!(other.again(&of_now.seal("x")).is_err());
        let none = keys("", HEX);
        assert_eq!((none.is_on(), none.again("x")), (false, Ok(None)));
    }

    #[test]
    fn opens_nothing_that_somebody_has_changed() {
        let keys = keys(HEX, "");
        let kept = NODES[0].1;
        for i in SEALED.len()..kept.len() {
            let mut other = kept.to_owned();
            other.replace_range(i..=i, if &kept[i..=i] == "A" { "w" } else { "A" });
            assert_eq!(keys.open(&other), None, "{other}");
        }
        for broken in ["enc:v1:", "enc:v1:a:b", "enc:v1:::", "enc:v1:AAAA:AAAA:AAAA", &format!("{kept}:x"), &kept[..kept.len() - 1]] {
            assert_eq!(keys.open(broken), None, "{broken}");
        }
        assert_eq!(key(HEX).unwrap().open(&key(HEX).unwrap().seal("x", b"for one"), b"for another"), None);
    }

    #[test]
    fn refuses_a_key_that_is_none() {
        for bad in ["x", &HEX[1..], "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHg=="] {
            let mut settings = Settings::new(|name: &str| (name == "FIELD_ENCRYPTION_KEYS_OLD").then(|| format!("{HEX},{bad}")));
            Keys::read(&mut settings);
            assert_eq!(settings.problems.len(), 1, "{bad}");
        }
    }
}
