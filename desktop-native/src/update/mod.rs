//! A newer version of the app: is there one, is it for this computer, and is it ours?
//!
//! One small file beside the programs says so, `desktop.json`. It holds a text and a signature over it. Whoever holds
//! the server, or a place on the way to it, can keep an update back. They can't make one up, nor pass an old one off as
//! new: the secret key is on no server, and only a higher version counts.
//!
//! The text, as JSON of its own:
//!
//! ```json
//! { "version": "2.0.1", "share": 25,
//!   "windows": { "file": "Zekktris-2.0.1.exe", "size": 8123456, "sha256": "…" },
//!   "mac":     { "file": "Zekktris-2.0.1.zip", "size": 12123456, "sha256": "…" } }
//! ```
//!
//! `examples/sign-feed.rs` writes the file, and reads it again by what stands here.

use crate::server::Get;
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{cmp::Ordering, fmt, io, io::Read};

pub mod kept;
pub mod when;

pub const FILE: &str = "desktop.json";

pub type Key = [u8; 32];

/// Where a newer version comes from, and who has to have signed it.
pub struct Source {
    /// Here lies the file, and everything it names.
    pub place: String,
    /// Whoever has the secret half of one of these can give everybody another app. The second is for the day the
    /// first is lost: its secret half lies neither where the first does nor on a server.
    pub keys: Vec<Key>,
    /// The name of this computer's system in the file.
    pub system: &'static str,
}

impl Source {
    /// Without any key, as now, the app never updates.
    pub fn ours() -> Source {
        let system = if cfg!(windows) {
            "windows"
        } else if cfg!(target_os = "linux") {
            "linux"
        } else {
            "mac"
        };
        Source { place: "https://zekktris.com/desktop/updates/".into(), keys: vec![], system }
    }

    /// Asks for it. An error is for the log, and says nothing about who did it: a server that is being changed looks
    /// the same.
    pub fn look(&self, get: Get, than: Version) -> Result<Option<Offer>, &'static str> {
        let reply = get(&format!("{}{FILE}", self.place)).map_err(|_| "there was no answer")?;
        if reply.status != 200 { Err("there is none") } else { self.newer(&reply.body, than) }
    }

    /// What the file offers this computer, whose app has the version `than`. `None`: nothing newer.
    pub fn newer(&self, file: &str, than: Version) -> Result<Option<Offer>, &'static str> {
        let text = signed(file, &self.keys)?;
        let version = version_of(&text)?;
        let share = text["share"].as_u64().filter(|share| *share <= 100).ok_or("it doesn't say for how many it is")?;
        let Some(program) = text.get(self.system).filter(|_| version > than) else { return Ok(None) };
        let name = program["file"].as_str().filter(|name| is_plain(name)).ok_or("it names no file")?;
        Ok(Some(Offer {
            version,
            address: format!("{}{name}", self.place),
            file: name.to_owned(),
            size: program["size"].as_u64().filter(|size| (1..=LARGEST).contains(size)).ok_or("it gives no size")?,
            hash: program["sha256"].as_str().and_then(from_hex).ok_or("it gives no hash")?,
            share: share as u8,
            signed: file.to_owned(),
        }))
    }
}

/// Signed in front of the text, so that a signature for anything else says nothing here.
const LABEL: &str = "Zekktris desktop update\n";

/// Larger than any program of ours will be.
const LARGEST: u64 = 500_000_000;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct Version([u32; 3]);

impl Version {
    pub fn own() -> Version {
        Version::read(env!("CARGO_PKG_VERSION")).expect("three numbers, by Cargo.toml")
    }

    pub fn read(text: &str) -> Option<Version> {
        let number = |part: &str| part.bytes().all(|b| b.is_ascii_digit()).then(|| part.parse().ok()).flatten();
        let mut parts = text.split('.').map(number);
        let version = [parts.next()??, parts.next()??, parts.next()??];
        parts.next().is_none().then_some(Version(version))
    }
}

impl fmt::Display for Version {
    fn fmt(&self, to: &mut fmt::Formatter) -> fmt::Result {
        let Version([a, b, c]) = self;
        write!(to, "{a}.{b}.{c}")
    }
}

/// A newer version for this computer.
#[derive(Debug, Clone)]
pub struct Offer {
    pub version: Version,
    pub address: String,
    /// The last part of it.
    pub file: String,
    pub size: u64,
    hash: [u8; 32],
    share: u8,
    /// The whole file that says so, to believe it again later.
    signed: String,
}

/// The same program is the same offer, for however many computers it is by now.
impl PartialEq for Offer {
    fn eq(&self, other: &Offer) -> bool {
        (self.version, self.hash) == (other.version, other.hash)
    }
}

impl Offer {
    /// Whether it is this computer's turn. Each has drawn a number from 0 to 99 once. A new version goes to a few at
    /// first, so that a fault in it doesn't meet everybody.
    pub fn is_for(&self, drawn: u8) -> bool {
        drawn < self.share
    }

    /// Whether this is the file that was signed, to the last byte.
    pub fn is(&self, file: impl Read) -> io::Result<bool> {
        let (size, hash) = measure(file.take(self.size + 1))?;
        Ok(size == self.size && hash == self.hash)
    }
}

#[cfg(test)]
pub fn made_up(version: &str, share: u8) -> Offer {
    let version = Version::read(version).unwrap();
    let hash = Sha256::digest(version.to_string()).into();
    Offer { version, address: String::new(), file: String::new(), size: 1, hash, share, signed: String::new() }
}

fn measure(mut file: impl Read) -> io::Result<(u64, [u8; 32])> {
    let (mut size, mut hash, mut piece) = (0, Sha256::new(), vec![0; 64 * 1024]);
    loop {
        match file.read(&mut piece)? {
            0 => return Ok((size, hash.finalize().into())),
            read => {
                size += read as u64;
                hash.update(&piece[..read]);
            }
        }
    }
}

/// The text of the file, if one of these keys has signed it.
fn signed(file: &str, keys: &[Key]) -> Result<Value, &'static str> {
    let file: Value = serde_json::from_str(file).map_err(|_| "it isn't JSON")?;
    let text = file["text"].as_str().ok_or("there is no text in it")?;
    let signature = file["signature"].as_str().and_then(from_hex).ok_or("there is no signature in it")?;
    if !keys.iter().any(|key| is_signed(text, &signature, key)) {
        return Err("none of our keys has signed it");
    }
    serde_json::from_str(text).map_err(|_| "its text isn't JSON")
}

fn version_of(text: &Value) -> Result<Version, &'static str> {
    text["version"].as_str().and_then(Version::read).ok_or("it names no version")
}

fn is_signed(text: &str, signature: &[u8; 64], key: &Key) -> bool {
    let signed = [LABEL, text].concat();
    VerifyingKey::from_bytes(key).is_ok_and(|key| key.verify_strict(signed.as_bytes(), &Signature::from_bytes(signature)).is_ok())
}

/// A name that stays in its folder, here and on the server.
fn is_plain(name: &str) -> bool {
    name.len() <= 100
        && name.starts_with(|c: char| c.is_ascii_alphanumeric())
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b))
}

/// Whether `next` may take the place of the file that is out `now`. The same version may go to more computers or to
/// fewer, but only with the same programs: nobody who has it already would ever get another one under its number.
pub fn may_follow(now: &str, next: &str, keys: &[Key]) -> Result<(), &'static str> {
    let (mut now, mut next) = (signed(now, keys)?, signed(next, keys)?);
    let (old, new) = (version_of(&now)?, version_of(&next)?);
    now["share"] = Value::Null;
    next["share"] = Value::Null;
    match new.cmp(&old) {
        Ordering::Less => Err("a higher version is out already"),
        Ordering::Equal if now != next => Err("this version is out already, with other programs"),
        _ => Ok(()),
    }
}

/// Both halves of a key. For `sign-feed` alone.
pub struct Secret(SigningKey);

impl Secret {
    pub fn new(bytes: &[u8; 32]) -> Secret {
        Secret(SigningKey::from_bytes(bytes))
    }

    pub fn public(&self) -> Key {
        self.0.verifying_key().to_bytes()
    }

    pub fn sign(&self, text: &str) -> String {
        let signature = self.0.sign([LABEL, text].concat().as_bytes());
        let file = json!({ "signature": to_hex(&signature.to_bytes()), "text": text });
        serde_json::to_string_pretty(&file).expect("only text") + "\n"
    }
}

/// How `desktop.json` describes one program.
pub fn describe(name: &str, file: impl Read) -> io::Result<Value> {
    let (size, hash) = measure(file)?;
    Ok(json!({ "file": name, "size": size, "sha256": to_hex(&hash) }))
}

pub fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn from_hex<const N: usize>(text: &str) -> Option<[u8; N]> {
    let digits: Vec<u8> = text.chars().map(|c| c.to_digit(16).map(|digit| digit as u8)).collect::<Option<_>>()?;
    let bytes: Vec<u8> = digits.chunks(2).map(|pair| pair[0] << 4 | pair.get(1).unwrap_or(&0)).collect();
    (digits.len() == 2 * N).then(|| bytes.try_into().ok()).flatten()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::{NoReply, Reply};

    pub const PROGRAM: &[u8] = b"a program";
    pub const OWN: Version = Version([2, 0, 0]);

    fn ours() -> Secret {
        Secret::new(&[7; 32])
    }

    fn version(text: &str) -> Version {
        Version::read(text).unwrap()
    }

    pub fn source() -> Source {
        Source { place: "https://example.com/".into(), keys: vec![ours().public()], system: "mac" }
    }

    /// What a server says of a version 2.0.1 for the Mac, with one thing in it exchanged.
    fn text(name: &str, other: Value) -> String {
        let mut text = json!({ "version": "2.0.1", "share": 25, "mac": describe("Zekktris-2.0.1.zip", PROGRAM).unwrap() });
        match name.split_once('.') {
            Some((of, name)) => text[of][name] = other,
            None => text[name] = other,
        }
        text.to_string()
    }

    fn says(file: &str) -> Result<Option<Offer>, &'static str> {
        source().newer(file, OWN)
    }

    pub fn offered() -> Offer {
        says(&ours().sign(&text("more", json!("that this version doesn't know")))).unwrap().unwrap()
    }

    #[test]
    fn a_newer_version_is_offered() {
        let offer = offered();
        assert_eq!(offer.version.to_string(), "2.0.1");
        assert_eq!((&*offer.address, &*offer.file), ("https://example.com/Zekktris-2.0.1.zip", "Zekktris-2.0.1.zip"));
        assert_eq!(offer.size, PROGRAM.len() as u64);
    }

    #[test]
    fn it_is_asked_for_at_its_place() {
        let reply = |status, body: &str| Reply { address: String::new(), status, body: body.into() };
        let good = ours().sign(&text("share", json!(25)));
        let get = |address: &str| {
            assert_eq!(address, "https://example.com/desktop.json");
            Ok(reply(200, &good))
        };
        assert_eq!(source().look(&get, OWN), Ok(Some(offered())));
        assert!(source().look(&|_| Ok(reply(404, &good)), OWN).is_err());
        assert!(source().look(&|_| Ok(reply(200, "<html>")), OWN).is_err());
        assert!(source().look(&|_| Err(NoReply::Unreachable), OWN).is_err());
    }

    #[test]
    fn nothing_is_offered_that_isnt_newer() {
        let file = ours().sign(&text("share", json!(100)));
        for (own, offered) in [("2.0.0", true), ("1.9.9", true), ("2.0.1", false), ("2.0.2", false), ("2.1.0", false), ("10.0.0", false)] {
            assert_eq!(source().newer(&file, version(own)).unwrap().is_some(), offered, "{own}");
        }
        assert_eq!(Source { system: "linux", ..source() }.newer(&file, OWN), Ok(None));
    }

    #[test]
    fn only_a_key_of_ours_counts() {
        let (first, spare, foreign) = (ours(), Secret::new(&[8; 32]), Secret::new(&[9; 32]));
        let text = text("share", json!(100));
        let believes = |keys: &[Key], file: &str| Source { keys: keys.to_vec(), ..source() }.newer(file, OWN).is_ok();
        let keys = [first.public(), spare.public()];
        assert!(believes(&keys, &first.sign(&text)) && believes(&keys, &spare.sign(&text)));
        assert!(!believes(&keys, &foreign.sign(&text)));
        assert!(!believes(&[], &first.sign(&text)) && !believes(&[spare.public()], &first.sign(&text)));
        assert!(Source::ours().newer(&first.sign(&text), OWN).is_err());
        // A key that isn't one, and the one that fits every signature.
        assert!(!believes(&[[0xff; 32]], &first.sign(&text)));
        let mut one = [0; 32];
        one[0] = 1;
        let nothing = json!({ "signature": to_hex(&[one, [0; 32]].concat()), "text": text }).to_string();
        assert!(!believes(&[one], &nothing));
    }

    #[test]
    fn whatever_is_changed_is_noticed() {
        let file = ours().sign(&text("share", json!(25)));
        assert!(says(&file).is_ok());
        for (from, to) in [("2.0.1", "2.0.2"), ("25", "99"), ("Zekktris-", "Zekktrix-"), ("\":\"", "\": \"")] {
            let mut changed: Value = serde_json::from_str(&file).unwrap();
            let text = changed["text"].as_str().unwrap().replace(from, to);
            assert_ne!(changed["text"], text, "nothing to exchange: {from}");
            changed["text"] = text.into();
            assert_eq!(says(&changed.to_string()), Err("none of our keys has signed it"), "{from}");
        }
        // Signed by our key, but for something else.
        let other = ours().0.sign(text("share", json!(25)).as_bytes());
        let file = json!({ "signature": to_hex(&other.to_bytes()), "text": text("share", json!(25)) });
        assert!(says(&file.to_string()).is_err());
    }

    #[test]
    fn what_makes_no_sense_is_refused() {
        for file in ["", "<html>", "[]", "{}", r#"{"text":"{}"}"#, r#"{"text":"{}","signature":"00"}"#, r#"{"text":7,"signature":"é"}"#] {
            assert!(says(file).is_err(), "{file}");
        }
        assert!(says(&ours().sign("no JSON")).is_err());
        for (name, other) in [
            ("version", json!(2)),
            ("version", json!("2.0")),
            ("share", json!(101)),
            ("share", json!("all")),
            ("share", Value::Null),
            ("mac", json!(1)),
            ("mac.file", json!("../Zekktris.zip")),
            ("mac.file", json!(".hidden")),
            ("mac.file", json!("a/b")),
            ("mac.file", json!("a\\b")),
            ("mac.file", json!("a b?c#d")),
            ("mac.file", json!("")),
            ("mac.file", json!("a".repeat(101))),
            ("mac.size", json!(0)),
            ("mac.size", json!(-1)),
            ("mac.size", json!(LARGEST + 1)),
            ("mac.sha256", json!("00")),
            ("mac.sha256", json!("g".repeat(64))),
        ] {
            assert!(says(&ours().sign(&text(name, other.clone()))).is_err(), "{name} {other}");
        }
    }

    #[test]
    fn what_is_out_is_only_followed_by_more() {
        let may = |next: String| may_follow(&ours().sign(&text("share", json!(25))), &ours().sign(&next), &[ours().public()]);
        for share in [0, 25, 100] {
            assert_eq!(may(text("share", json!(share))), Ok(()));
        }
        assert_eq!(may(text("version", json!("2.0.2"))), Ok(()));
        assert!(may(text("version", json!("2.0.0"))).is_err());
        assert!(may(text("mac.size", json!(1))).is_err());
        assert!(may(text("windows", json!({}))).is_err());
        let foreign = Secret::new(&[9; 32]).sign(&text("version", json!("2.0.2")));
        assert!(may_follow(&foreign, &ours().sign(&text("version", json!("2.0.3"))), &[ours().public()]).is_err());
    }

    #[test]
    fn a_file_is_compared_to_the_last_byte() {
        let offer = offered();
        let is = |bytes: &[u8]| offer.is(bytes).unwrap();
        assert!(is(PROGRAM));
        assert!(!is(b"") && !is(b"a progra") && !is(b"a programm") && !is(b"b program"));
        // One that never ends is given up after the first byte too many.
        assert!(!offer.is(io::repeat(0)).unwrap());
    }

    #[test]
    fn the_hash_is_the_one_everybody_else_gets() {
        // A million times "a", from the standard of SHA-256.
        let hash = "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0";
        let program = describe("a", io::repeat(b'a').take(1_000_000)).unwrap();
        assert_eq!(program, json!({ "file": "a", "size": 1_000_000, "sha256": hash }));
    }

    #[test]
    fn a_few_get_it_first() {
        let offer = offered();
        assert!(offer.is_for(0) && offer.is_for(24));
        assert!(!offer.is_for(25) && !offer.is_for(99));
        let share = |share: u8| says(&ours().sign(&text("share", json!(share)))).unwrap().unwrap();
        assert!(share(100).is_for(99) && !share(0).is_for(0));
        assert_eq!(share(100), share(0));
        assert_ne!(made_up("2.0.1", 1), made_up("2.0.2", 1));
    }

    #[test]
    fn versions_are_three_numbers() {
        assert!(version("2.0.10") > version("2.0.9") && version("10.0.0") > version("9.9.9"));
        for text in ["", "2", "2.0", "2.0.0.1000", "2.0.", "2.0.x", "+2.0.0", "2.0.-1", " 2.0.0", "2.0.4294967296", "v2.0.0"] {
            assert_eq!(Version::read(text), None, "{text}");
        }
        assert_eq!(Version::own().to_string(), env!("CARGO_PKG_VERSION"));
    }

    #[test]
    fn hex_is_read_as_it_is_written() {
        assert_eq!(from_hex::<3>(&to_hex(&[0, 0x1f, 0xff])), Some([0, 0x1f, 0xff]));
        assert_eq!(from_hex::<1>("AB"), Some([0xab]));
        for text in ["", "a", "abc", "abcd", "+1", "é1"] {
            assert_eq!(from_hex::<1>(text), None, "{text}");
        }
    }
}
