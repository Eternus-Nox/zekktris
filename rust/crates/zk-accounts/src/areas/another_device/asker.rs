//! What is told about a device that asks to be let in.

use crate::device::Device;
use crate::request::header;
use hyper::HeaderMap;
use serde::{Deserialize, Serialize};
use std::net::IpAddr;
use zk_core::js;

/// All but its address is its own word.
#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Asker {
    pub declared_name: Option<String>,
    pub user_agent: Option<String>,
    pub platform: String,
    pub ip_address: Option<String>,
    pub locale: Option<String>,
}

impl Asker {
    pub fn of(name: Option<&str>, headers: &HeaderMap) -> Asker {
        let Device { agent, address } = Device::of(headers);
        Asker {
            declared_name: name.and_then(plain),
            platform: platform(agent.as_deref().unwrap_or_default()).to_owned(),
            user_agent: agent,
            ip_address: address,
            locale: header(headers, "accept-language").as_deref().and_then(language).map(str::to_owned),
        }
    }
}

/// Without anything by which it could look like more than a name: other
/// alphabets have letters that look like ours, and some characters turn the
/// text around.
fn plain(name: &str) -> Option<String> {
    let letters: String = name.chars().filter(|c| matches!(c, ' '..='~')).collect();
    let mut plain = letters.split_whitespace().collect::<Vec<_>>().join(" ");
    plain.truncate(48);
    (!plain.is_empty()).then_some(plain)
}

fn platform(agent: &str) -> &'static str {
    let agent = agent.to_ascii_lowercase();
    // The first that fits: our desktop app calls itself Chrome as well, and the
    // one made in Rust names no engine, only itself.
    [
        ("desktop", &["electron", "zekktris-desktop"][..]),
        ("android", &["android"]),
        ("ios", &["iphone", "ipad", "ipod", "cfnetwork"]),
        ("web", &["mozilla", "chrome", "safari", "firefox"]),
    ]
    .into_iter()
    .find(|(_, words)| words.iter().any(|word| agent.contains(word)))
    .map_or("unknown", |(platform, _)| platform)
}

/// The first of those a browser would like: `de-AT` of `de-AT,de;q=0.9`.
fn language(accepted: &str) -> Option<&str> {
    let first = js::trim(accepted.split([',', ';']).next()?);
    let mut parts = first.split('-');
    let fits = |part: &str, letter: fn(&u8) -> bool| (1..=8).contains(&part.len()) && part.bytes().all(|b| letter(&b));
    let is_one = fits(parts.next()?, u8::is_ascii_alphabetic) && parts.all(|part| fits(part, u8::is_ascii_alphanumeric));
    (is_one && first.len() <= 35).then_some(first)
}

/// Whether two devices are, as it seems, in one place. A thief far away can't
/// make this true. But it is only a hint: strangers can share a network, and a
/// phone isn't always in that of the house.
pub fn same_network(one: &str, other: &str) -> bool {
    one == other || network(one).is_some_and(|it| network(other) == Some(it))
}

/// The part of an address that is the same for a whole house: three bytes of
/// four, or six of sixteen.
fn network(address: &str) -> Option<Vec<u8>> {
    // `[fe80::1%eth0]`
    let bare = address.trim_matches(['[', ']']).split('%').next()?;
    Some(match bare.parse::<IpAddr>().ok()?.to_canonical() {
        IpAddr::V4(v4) => v4.octets()[..3].to_vec(),
        IpAddr::V6(v6) => v6.octets()[..6].to_vec(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::header::HeaderValue;

    /// All of these were asked of Node's functions.
    #[test]
    fn says_of_a_device_what_node_says() {
        for (name, said) in [
            ("Pixel 9", Some("Pixel 9")),
            ("", None),
            (" ", None),
            ("  My \t Mac\n ", Some("My Mac")),
            ("Jörgs Büro ✓ PC", Some("Jrgs Bro PC")),
            ("\u{202e}gnp.exe", Some("gnp.exe")),
            ("\0a", Some("a")),
            ("~\u{7f}", Some("~")),
            (&format!("{}  y", "x".repeat(47)), Some(&format!("{} ", "x".repeat(47)))),
            (&"x".repeat(49), Some(&"x".repeat(48))),
        ] {
            assert_eq!(plain(name).as_deref(), said, "{name:?}");
        }
        for (agent, said) in [
            ("", "unknown"),
            ("Zekktris/17 CFNetwork/1568.100.1 Darwin/24.0.0", "ios"),
            ("Mozilla/5.0 (Linux; Android 15) Chrome/130", "android"),
            ("Mozilla/5.0 (X11; Linux) Chrome/130 Electron/33", "desktop"),
            ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 zekktris-desktop/2.0.0", "desktop"),
            ("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", "ios"),
            ("IPAD", "ios"),
            ("iPod", "ios"),
            ("Mozilla/5.0", "web"),
            ("chrome", "web"),
            ("Safari", "web"),
            ("FireFox", "web"),
            ("curl/8.7.1", "unknown"),
        ] {
            assert_eq!(platform(agent), said, "{agent}");
        }
        let (longest, longer) = (format!("{}a", "a-".repeat(17)), format!("{}ab", "a-".repeat(17)));
        for (accepted, said) in [
            ("de-DE,de;q=0.9", Some("de-DE")),
            ("en", Some("en")),
            ("en_US", None),
            ("*", None),
            ("", None),
            (" en-GB ;q=1", Some("en-GB")),
            ("en\u{a0}", Some("en")),
            ("abcdefgh-12345678", Some("abcdefgh-12345678")),
            ("abcdefghi", None),
            ("de-DE-1996", Some("de-DE-1996")),
            (&longest, Some(&longest)),
            (&longer, None),
            (", en", None),
            ("de-", None),
            ("-de", None),
            ("de--at", None),
            ("é", None),
            ("1a", None),
        ] {
            assert_eq!(language(accepted), said, "{accepted:?}");
        }
    }

    #[test]
    fn a_house_is_one_network() {
        for (one, other, same) in [
            ("203.0.113.7", "203.0.113.200", true),
            ("203.0.113.7", "203.0.114.7", false),
            ("1.2.3", "1.2.3.4", false),
            ("unknown", "unknown", true),
            ("unknown", "other", false),
            ("2001:db8:1:2::1", "2001:0DB8:1:ffff::", true),
            ("2001:db8:1::", "2001:db8:2::", false),
            ("1:2:3:4:5:6:1.2.3.4", "1:2:3::", true),
            ("::2:3:4:5:6:7:8", "0:2:3::", true),
            ("[2001:db8:1::1]", "2001:db8:1::2", true),
            ("fe80::1%eth0", "fe80::2%en1.2", true),
            ("1::2::3", "1::", false),
            (":", "::", false),
            // Some proxies wrap them.
            ("::ffff:1.2.3.4", "1.2.3.5", true),
            ("::ffff:1.2.3.4", "::FFFF:1.2.3.5", true),
            ("::ffff:1.2.3.4", "::ffff:5.6.7.8", false),
            // `1.2.3` are the first bytes of both.
            ("1.2.3.4", "102:300::", false),
        ] {
            assert_eq!((same_network(one, other), same_network(other, one)), (same, same), "{one} {other}");
        }
    }

    #[test]
    fn is_read_from_the_request() {
        let mut headers = HeaderMap::new();
        for (name, value) in [("user-agent", "iPad"), ("x-real-ip", "::1"), ("accept-language", "de-AT,de;q=0.9")] {
            headers.insert(name, HeaderValue::from_static(value));
        }
        let known = |text: &str| Some(text.to_owned());
        let all = Asker { declared_name: known("Mine"), user_agent: known("iPad"), platform: "ios".into(), ip_address: known("::1"), locale: known("de-AT") };
        assert_eq!(Asker::of(Some(" Mine"), &headers), all);
        let nothing = Asker { declared_name: None, user_agent: None, platform: "unknown".into(), ip_address: None, locale: None };
        assert_eq!(Asker::of(None, &HeaderMap::new()), nothing);
    }
}
