//! How much one socket may send, and whom a limit counts.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// A socket may send this many small messages at once, and this many a second
/// after that. The busiest honest client is a desktop app in a call on a
/// machine that is otherwise idle, some twenty a second.
const BURST: f64 = 120.0;
const PER_SECOND: f64 = 60.0;

/// What one socket may still send. Pings and pongs count like messages, and
/// so does every fragment.
#[derive(Clone, Copy)]
pub struct Budget {
    left: f64,
    at_ms: u64,
}

impl Budget {
    pub fn new(now_ms: u64) -> Budget {
        Budget { left: BURST, at_ms: now_ms }
    }

    /// Whether `bytes` more are fine. If not, nothing is taken.
    pub fn spend(&mut self, bytes: usize, now_ms: u64) -> bool {
        let gained = now_ms.saturating_sub(self.at_ms) as f64 * PER_SECOND / 1000.0;
        self.left = (self.left + gained).min(BURST);
        self.at_ms = now_ms;
        let cost = 1.0 + (bytes / 1024) as f64;
        let fine = self.left >= cost;
        if fine {
            self.left -= cost;
        }
        fine
    }
}

/// Whom a limit on an address counts. One IPv6 customer owns a whole /64 and
/// could use a new address for every connection, so those count together.
pub fn limit_key(ip: IpAddr) -> String {
    let ip = match ip {
        IpAddr::V6(v6) => as_ipv4(v6).map_or(ip, IpAddr::V4),
        v4 => v4,
    };
    match ip {
        IpAddr::V4(v4) => v4.to_string(),
        IpAddr::V6(v6) => {
            let [a, b, c, d, ..] = v6.segments();
            format!("{a:x}:{b:x}:{c:x}:{d:x}::/64")
        }
    }
}

/// The IPv4 client behind an address that only wraps one: `::ffff:1.2.3.4`,
/// or `64:ff9b::1.2.3.4` from a NAT64.
fn as_ipv4(ip: Ipv6Addr) -> Option<Ipv4Addr> {
    let [a, b, 0, 0, 0, 0, hi, lo] = ip.segments() else {
        return ip.to_ipv4_mapped();
    };
    ((a, b) == (0x64, 0xff9b)).then(|| Ipv4Addr::from((u32::from(hi) << 16) | u32::from(lo)))
}

/// Where a connection comes from. Behind the proxy (`TRUST_PROXY`) that is
/// what Caddy puts in X-Real-IP, else the last entry of X-Forwarded-For, the
/// one Caddy added. The entries before it are the client's own word.
pub fn client_ip(trust_proxy: bool, peer: IpAddr, real_ip: Option<&str>, forwarded: Option<&str>) -> IpAddr {
    let forwarded = forwarded.and_then(|f| f.rsplit(',').next());
    let said = [real_ip, forwarded].into_iter().flatten().map(str::trim).find(|v| !v.is_empty());
    let said = said.filter(|_| trust_proxy).and_then(|v| v.parse().ok());
    said.unwrap_or(peer).to_canonical()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn vectors() -> Value {
        serde_json::from_str(include_str!("../tests/vectors/protocol.json")).unwrap()
    }

    #[test]
    fn allows_what_the_node_gateway_allowed() {
        let small = |n, at| vec![(at, 8); n];
        let cases = [
            ("121 frames of 8 bytes at 0 ms", small(121, 0)),
            ("120 at 0 ms, one at 16 ms", [small(120, 0), small(1, 16)].concat()),
            ("120 at 0 ms, one at 17 ms", [small(120, 0), small(1, 17)].concat()),
            ("two of 65536 bytes at 0 ms", vec![(0, 65536); 2]),
            (
                "65536 bytes, then 55 small ones, then one more, all at 0 ms",
                [vec![(0, 65536)], small(56, 0)].concat(),
            ),
            ("one 8-byte frame every 10 ms for 10 s", (0..1000).map(|i| (i * 10, 8)).collect()),
        ];
        let v = vectors();
        let recorded = v["budget"].as_array().unwrap();
        assert_eq!(recorded.len(), cases.len());
        for (case, (name, frames)) in recorded.iter().zip(cases) {
            assert_eq!(case["name"], name);
            let mut b = Budget::new(0);
            let refused = frames.iter().position(|(at, bytes)| !b.spend(*bytes, *at));
            assert_eq!(refused.map(|i| i as u64), case["refusedAtIndex"].as_u64(), "{name}");
        }
        // A long silence saves up no more than a burst, and a clock that goes
        // back takes nothing away.
        let mut b = Budget::new(5000);
        assert!((0..120).all(|_| b.spend(8, 10_000_000)) && !b.spend(8, 10_000_000) && !b.spend(8, 0));
    }

    #[test]
    fn counts_the_same_clients_together() {
        // An address that only wraps an IPv4 one is printed as that, and what
        // isn't an address never gets here.
        let differs = ["::ffff:203.0.113.7", "::FFFF:203.0.113.7", "::ffff:cb00:7107", "0:0:0:0:0:ffff:cb00:7108"];
        let mut same = 0;
        for case in vectors()["limitKeys"].as_array().unwrap() {
            let text = case["ip"].as_str().unwrap();
            let Ok(ip) = text.parse::<IpAddr>() else {
                assert!(["garbage", "fe80::1%eth0"].contains(&text), "{text}");
                continue;
            };
            let key = limit_key(ip);
            if differs.contains(&text) {
                assert!(["203.0.113.7", "203.0.113.8"].contains(&key.as_str()), "{text}: {key}");
            } else if text.starts_with("64:ff9b::") {
                assert_eq!(key, "203.0.113.7");
            } else {
                assert_eq!(case["key"], format!("zekktris:ratelimit:gateway-connect-ip:{key}"), "{text}");
                same += 1;
            }
        }
        assert_eq!(same, 9);
        assert_ne!(limit_key("64:ff9b::1.2.3.4".parse().unwrap()), limit_key("64:ff9b::1.2.3.5".parse().unwrap()));
    }

    #[test]
    fn takes_the_address_from_the_proxy_only_when_told_to() {
        for case in vectors()["clientIp"].as_array().unwrap() {
            let header = |name: &str| {
                let lines = case["headers"].as_array().unwrap().iter().filter(|h| h[0] == name);
                lines.map(|h| h[1].as_str().unwrap().to_owned()).reduce(|a, b| format!("{a}, {b}"))
            };
            let (real, forwarded) = (header("X-Real-IP"), header("X-Forwarded-For"));
            let peer: IpAddr = case["peer"].as_str().unwrap().parse().unwrap();
            let ask = |trust| client_ip(trust, peer, real.as_deref(), forwarded.as_deref());
            assert_eq!(case["ip"], ask(true).to_string(), "{case}");
            assert_eq!(ask(false), peer);
        }
        let peer = "::ffff:10.0.0.1".parse().unwrap();
        assert_eq!(client_ip(false, peer, None, None).to_string(), "10.0.0.1");
        assert_eq!(client_ip(true, peer, Some("not an address"), None).to_string(), "10.0.0.1");
    }
}
