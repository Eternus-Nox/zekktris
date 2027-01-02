//! What a request comes from (apps/api/src/lib/request.ts): what an app or a
//! browser calls itself, and its address. People see both in the list of their
//! devices.

use crate::request::header;
use hyper::HeaderMap;
use std::net::Ipv6Addr;
use zk_core::js;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Device {
    /// Its own word.
    pub agent: Option<String>,
    pub address: Option<String>,
}

impl Device {
    pub fn of(headers: &HeaderMap) -> Device {
        let read = |name| header(headers, name).unwrap_or_default();
        let known = |text: &str| (!text.is_empty()).then(|| text.to_owned());
        // Its address is set for every request (front.rs).
        Device { agent: known(js::cut16(&read("user-agent"), 512)), address: known(js::trim(&read("x-real-ip"))) }
    }

    /// What a limit goes by.
    pub fn counted_as(&self) -> Option<String> {
        self.address.as_deref().map(counted_as)
    }
}

/// What the app says it is: its name and version, "iphone/6.0.18". Only its own
/// word, so nothing may be allowed for it. A newer app may say more behind it;
/// what doesn't begin like this counts as nothing.
pub fn app(headers: &HeaderMap) -> Option<String> {
    let said = header(headers, "x-zekktris-app")?;
    let (name, version) = said.split_once('/')?;
    let is_name = (2..=16).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_lowercase());
    let is_version = version.len() <= 80 && version.starts_with(|c: char| c.is_ascii_alphanumeric()) && version.bytes().all(|b| (b' '..=b'~').contains(&b));
    (is_name && is_version).then_some(said)
}

/// Whoever has one address of the sixth version has a whole network of them
/// (/64). One of the fourth is only itself, in whatever way it is written.
fn counted_as(address: &str) -> String {
    let (bare, zone) = address.split_once('%').unwrap_or((address, "0"));
    let a_zone = !zone.is_empty() && zone.bytes().all(|b| b.is_ascii_alphanumeric() || b"-.:".contains(&b));
    let v6: Option<Ipv6Addr> = bare.parse().ok().filter(|_| a_zone && !address.contains('.'));
    match v6.map(|v6| v6.segments()) {
        None | Some([0, 0, 0, 0, 0, 0xffff, ..]) => address.to_owned(),
        Some([a, b, c, d, ..]) => format!("{a:x}:{b:x}:{c:x}:{d:x}::/64"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::header::HeaderValue;

    #[test]
    fn is_read_as_node_reads_it() {
        let of = |lines: &[(&'static str, &[u8])]| {
            let mut headers = HeaderMap::new();
            for (name, value) in lines {
                headers.append(*name, HeaderValue::from_bytes(value).unwrap());
            }
            Device::of(&headers)
        };
        assert_eq!(of(&[]), Device { agent: None, address: None });
        assert_eq!(of(&[("user-agent", b""), ("x-real-ip", b"")]), Device { agent: None, address: None });
        // Each byte is a character, and two lines are one with a comma.
        let both = of(&[("user-agent", b"a \xe9"), ("user-agent", b"\xc3\xa9"), ("x-real-ip", b"\xa0::1 ")]);
        assert_eq!(both, Device { agent: Some("a \u{e9}, \u{c3}\u{a9}".into()), address: Some("::1".into()) });
        let long = [b'\xe9'; 600];
        assert_eq!(of(&[("user-agent", &long)]).agent, Some("\u{e9}".repeat(512)));
    }

    #[test]
    fn an_app_says_what_it_is() {
        let of = |said: &[u8]| {
            let mut headers = HeaderMap::new();
            headers.insert("x-zekktris-app", HeaderValue::from_bytes(said).unwrap());
            app(&headers)
        };
        assert_eq!(app(&HeaderMap::new()), None);
        let longest = format!("web/{}", "1".repeat(80));
        for said in ["ios/6.0.18", "web/20270101.2035", "android/5.0.8; more=1", "ab/1", &longest] {
            assert_eq!(of(said.as_bytes()).as_deref(), Some(said));
        }
        for said in ["", "ios", "ios/", "/6.0", "a/1", "iOS/6.0", "ios/ 6", "ios/-1", "abcdefghijklmnopq/1", &format!("{longest}1")] {
            assert_eq!(of(said.as_bytes()), None, "{said}");
        }
        assert_eq!(of(b"ios/6\xe9"), None);
        assert_eq!(of(b"ios/6\t0"), None);
    }

    /// What `ipRateLimitKey` says, asked with these.
    #[test]
    fn a_limit_counts_a_network() {
        for (address, counted) in [
            ("2001:db8:1:2::1", "2001:db8:1:2::/64"),
            ("2001:0DB8:0001:0002:FFFF:FFFF:FFFF:FFFF", "2001:db8:1:2::/64"),
            ("2001:db8::5", "2001:db8:0:0::/64"),
            ("::1", "0:0:0:0::/64"),
            ("1::", "1:0:0:0::/64"),
            ("1:2:3:4:5:6:7::", "1:2:3:4::/64"),
            ("fe80::1%eth0", "fe80:0:0:0::/64"),
            ("fe80::1%", "fe80::1%"),
            ("fe80::1%a_b", "fe80::1%a_b"),
            ("203.0.113.7", "203.0.113.7"),
            ("::ffff:203.0.113.7", "::ffff:203.0.113.7"),
            ("::FFFF:cb00:7107", "::FFFF:cb00:7107"),
            ("0:0:0:0:0:ffff:cb00:7107", "0:0:0:0:0:ffff:cb00:7107"),
            ("::fffe:cb00:7107", "0:0:0:0::/64"),
            ("64:ff9b::1.2.3.4", "64:ff9b::1.2.3.4"),
            ("unknown", "unknown"),
            (":::", ":::"),
        ] {
            assert_eq!(counted_as(address), counted, "{address}");
        }
    }
}
