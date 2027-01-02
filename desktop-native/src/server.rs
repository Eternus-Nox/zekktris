//! The addresses of Zekktris servers. Anyone can run their own, and the app shows whichever one somebody chose:
//! zekktris.com until they do. The same rules as on the phones and in the Electron app.

use serde_json::Value;
use std::net::{Ipv4Addr, Ipv6Addr};
use url::{Host, Url};

/// The server every install begins with.
pub const DEFAULT: &str = "https://zekktris.com";

/// Whether a host can only be reached in the local network. Names are never looked up: besides localhost and *.local
/// they all count as public.
fn is_local(host: &Host<&str>) -> bool {
    match host {
        Host::Domain(name) => {
            let name = name.to_lowercase();
            name == "localhost" || name.ends_with(".local")
        }
        Host::Ipv4(ip) => is_local_v4(*ip),
        Host::Ipv6(ip) => is_local_v6(*ip),
    }
}

fn is_local_v4(ip: Ipv4Addr) -> bool {
    ip.is_loopback() || ip.is_private() || ip.is_link_local()
}

fn is_local_v6(ip: Ipv6Addr) -> bool {
    ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local()
}

/// Makes an origin of what somebody typed: "chat.example.com", "203.0.113.5", "https://chat.example.com:8443/",
/// "http://192.168.1.20:5550". Without a scheme it is https. Plain http only for a server in the local network.
pub fn origin(typed: &str) -> Result<String, String> {
    let text = typed.trim();
    if text.is_empty() {
        return Err("Enter a server address.".into());
    }
    let with_scheme = if text.contains("://") { text.to_owned() } else { format!("https://{text}") };
    let url = Url::parse(&with_scheme).ok().filter(|u| matches!(u.scheme(), "http" | "https"));
    let Some((url, host)) = url.as_ref().and_then(|u| Some((u, u.host()?))) else {
        return Err("That doesn't look like a server address.".into());
    };
    if url.scheme() == "http" && !is_local(&host) {
        return Err("Plain http:// only works for a server on your home network. Use https://.".into());
    }
    Ok(url.origin().ascii_serialization())
}

/// "chat.example.com:8443", for people to read.
pub fn host(origin: &str) -> String {
    origin.split_once("://").map_or(origin, |(_, host)| host).to_owned()
}

/// What came back from an address, after all redirects.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reply {
    pub address: String,
    pub status: u16,
    pub body: String,
}

/// Why nothing came back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoReply {
    /// Something is there, but it doesn't speak https.
    NotHttps,
    Certificate,
    Unreachable,
}

/// More than this no server says about itself.
pub const LONGEST_REPLY: usize = 100_000;

/// Asks an address once, for some seconds at most. The system does it: it knows the proxy and the certificates this
/// computer trusts.
pub type Get<'a> = &'a dyn Fn(&str) -> Result<Reply, NoReply>;

/// Asks whether a Zekktris server answers there. Gives the origin it answered from, which is another one when the
/// server redirects: the window may only stay on the origin it is told, so it has to be told the last one.
pub fn ask(origin: &str, get: Get) -> Result<String, String> {
    let info = get(&format!("{origin}/api/v1/instance/info")).map_err(|why| explain(why).to_owned())?;
    if succeeded(&info) && json(&info)["software"] == "zekktris" {
        return answered_from(&info.address);
    }
    // Servers from before that address existed still answer their health check like this.
    if let Ok(health) = get(&format!("{origin}/health")) {
        let said = json(&health);
        if succeeded(&health) && said["status"] == "ok" && said["uptimeSeconds"].is_number() {
            return answered_from(&health.address);
        }
    }
    Err("Something answered at that address, but it isn't a Zekktris server.".into())
}

fn succeeded(reply: &Reply) -> bool {
    (200..300).contains(&reply.status)
}

fn json(reply: &Reply) -> Value {
    serde_json::from_str(&reply.body).unwrap_or_default()
}

fn explain(why: NoReply) -> &'static str {
    match why {
        NoReply::NotHttps => {
            "That address doesn't use HTTPS. If the server is on your home network, type it with http:// in front."
        }
        NoReply::Certificate => {
            "That server's HTTPS certificate isn't valid. Its owner needs to finish setting up HTTPS."
        }
        NoReply::Unreachable => "Couldn't reach that server. Check the address, and that the server is running.",
    }
}

/// A redirect is held to the same rules as a typed address.
fn answered_from(address: &str) -> Result<String, String> {
    origin(address).map_err(|_| "That server redirects to an address the app can't use.".into())
}

/// Finds the server somebody means. Nobody has to know the scheme or the port: without a typed scheme https comes
/// first, and then, for an address in the local network, http: at the typed port, or at 80 and 5550, where the
/// installer puts a server without a name.
pub fn find(typed: &str, get: Get) -> Result<String, String> {
    let first = origin(typed)?;
    // The built-in server needs no asking.
    if first == DEFAULT || first == "https://www.zekktris.com" {
        return Ok(DEFAULT.into());
    }
    let mut failure = None;
    for candidate in candidates(typed, &first) {
        match ask(&candidate, get) {
            Ok(found) => return Ok(found),
            Err(why) => failure = failure.or(Some(why)),
        }
    }
    Err(failure.unwrap_or_else(|| explain(NoReply::Unreachable).into()))
}

fn candidates(typed: &str, first: &str) -> Vec<String> {
    let mut all = vec![first.to_owned()];
    let Ok(url) = Url::parse(first) else { return all };
    if !typed.contains("://") && url.host().is_some_and(|h| is_local(&h)) {
        let host = host(first);
        all.push(format!("http://{host}"));
        if url.port().is_none() {
            all.push(format!("http://{host}:5550"));
        }
    }
    all
}

/// Whether the saved server `from` sending the app to `to` is the same server at a new address, which the app may
/// follow by itself: the same host, now with https, or with or without "www.". Everything else is for the person to
/// decide. Whoever calls this still asks `to` whether it is a Zekktris server.
pub fn is_move(from: &str, to: &str) -> bool {
    let (Ok(from), Ok(to)) = (Url::parse(from), Url::parse(to)) else { return false };
    let bare = |u: &Url| u.host_str().map(|h| h.strip_prefix("www.").unwrap_or(h).to_owned());
    from.origin() != to.origin()
        && (to.scheme() == "https" || to.scheme() == from.scheme())
        && origin(to.as_str()).is_ok()
        && bare(&from) == bare(&to)
}

/// The place in the website a link leads to: `zekktris://channel/123` is "/channel/123".
pub fn route(link: &str) -> Option<String> {
    let url = Url::parse(link).ok().filter(|u| u.scheme() == "zekktris")?;
    // Without a host the path would begin with "//", and that is another server's address.
    let host = url.host_str()?;
    Some(format!("/{host}{}", url.path()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /// What is asked for, and what comes back: the address in the end, the status and the text.
    type Answer = (&'static str, Result<(&'static str, u16, &'static str), NoReply>);

    /// Made-up computers.
    struct Net {
        answers: Vec<Answer>,
        asked: RefCell<Vec<String>>,
    }

    impl Net {
        fn new(answers: &[Answer]) -> Net {
            Net { answers: answers.to_vec(), asked: RefCell::default() }
        }

        fn get(&self, address: &str) -> Result<Reply, NoReply> {
            self.asked.borrow_mut().push(address.to_owned());
            let found = self.answers.iter().find(|(a, _)| *a == address).map_or(Err(NoReply::Unreachable), |(_, r)| *r);
            found.map(|(address, status, body)| Reply { address: address.into(), status, body: body.into() })
        }

        fn find(&self, typed: &str) -> Result<String, String> {
            find(typed, &|address| self.get(address))
        }

        fn asked(&self) -> Vec<String> {
            self.asked.take()
        }
    }

    const ZEKKTRIS: &str = r#"{"software":"zekktris"}"#;

    #[test]
    fn a_typed_address_becomes_an_origin() {
        for (typed, is) in [
            ("chat.example.com", "https://chat.example.com"),
            ("  Chat.Example.com/ ", "https://chat.example.com"),
            ("203.0.113.5", "https://203.0.113.5"),
            ("https://chat.example.com:8443/", "https://chat.example.com:8443"),
            ("https://chat.example.com:443/app?x#y", "https://chat.example.com"),
            ("http://192.168.1.20:5550", "http://192.168.1.20:5550"),
            ("http://localhost:5550", "http://localhost:5550"),
            ("http://server.local", "http://server.local"),
            ("http://[fd00::1]:5550/", "http://[fd00::1]:5550"),
            ("bücher.example", "https://xn--bcher-kva.example"),
        ] {
            assert_eq!(origin(typed).as_deref(), Ok(is), "{typed}");
        }
    }

    #[test]
    fn what_isnt_an_address_is_said_so() {
        assert_eq!(origin("  ").unwrap_err(), "Enter a server address.");
        for typed in ["ftp://chat.example.com", "file:///etc/passwd", "a b", "https://", "javascript://x/"] {
            assert_eq!(origin(typed).unwrap_err(), "That doesn't look like a server address.", "{typed}");
        }
    }

    #[test]
    fn plain_http_is_for_the_local_network_only() {
        for local in ["10.0.0.1", "127.0.0.1", "172.16.0.1", "172.31.0.1", "192.168.0.1", "169.254.1.1", "[::1]", "[fe80::1]"] {
            assert!(origin(&format!("http://{local}")).is_ok(), "{local}");
        }
        for public in ["chat.example.com", "203.0.113.5", "192.0.2.1", "localhost.example.com", "[2001:db8::1]", "mylocal"] {
            assert!(origin(&format!("http://{public}")).unwrap_err().starts_with("Plain http://"), "{public}");
        }
    }

    // The next four hold the cases of desktop/test/server.test.ts.

    #[test]
    fn the_typed_origin_stays_when_it_serves_the_app_itself() {
        let info = "http://127.0.0.1:4000/api/v1/instance/info";
        let net = Net::new(&[(info, Ok((info, 200, ZEKKTRIS)))]);
        assert_eq!(net.find("http://127.0.0.1:4000"), Ok("http://127.0.0.1:4000".into()));
    }

    #[test]
    fn the_origin_a_redirect_ends_at_is_kept_and_not_the_typed_one() {
        let net = Net::new(&[(
            "http://127.0.0.1:4001/api/v1/instance/info",
            Ok(("http://127.0.0.1:4000/api/v1/instance/info", 200, ZEKKTRIS)),
        )]);
        assert_eq!(net.find("http://127.0.0.1:4001"), Ok("http://127.0.0.1:4000".into()));
    }

    #[test]
    fn a_redirect_is_held_to_the_same_rules_as_a_typed_address() {
        for (answered, is) in [
            ("https://www.chat.example.com/api/v1/instance/info", "https://www.chat.example.com"),
            ("http://192.168.1.20:5550/health", "http://192.168.1.20:5550"),
        ] {
            assert_eq!(answered_from(answered).as_deref(), Ok(is));
        }
        assert!(answered_from("http://chat.example.com/api/v1/instance/info").is_err());
    }

    #[test]
    fn only_the_same_host_is_a_move() {
        for (from, to) in [
            ("http://192.168.1.20", "https://192.168.1.20"),
            ("http://192.168.1.20:5550", "https://192.168.1.20"),
            ("https://example.com", "https://www.example.com"),
            ("https://www.example.com", "https://example.com"),
        ] {
            assert!(is_move(from, to), "{from} {to}");
        }
        for to in [
            "https://chat.example.com",
            "https://example.com.evil.test",
            "https://evil.test",
            "http://example.com",
            "http://www.example.com",
            "https://example.com/other",
            "file:///etc/passwd",
            "not a url",
        ] {
            assert!(!is_move("https://example.com", to), "{to}");
        }
        // Never back to plain http, also not at home.
        assert!(!is_move("https://192.168.1.20", "http://192.168.1.20"));
    }

    #[test]
    fn a_server_from_before_the_info_address_is_known_by_its_health() {
        let health = "https://old.example.com/health";
        let net = Net::new(&[
            ("https://old.example.com/api/v1/instance/info", Ok((health, 404, ""))),
            (health, Ok((health, 200, r#"{"status":"ok","uptimeSeconds":12}"#))),
        ]);
        assert_eq!(net.find("old.example.com"), Ok("https://old.example.com".into()));
    }

    #[test]
    fn another_website_isnt_a_server() {
        let (info, health) = ("https://example.com/api/v1/instance/info", "https://example.com/health");
        for (body, status) in [("<html>", 200), (r#"{"software":"other"}"#, 200), (ZEKKTRIS, 500), (r#"{"status":"ok"}"#, 200)] {
            let net = Net::new(&[(info, Ok((info, status, body))), (health, Ok((health, status, body)))]);
            assert!(net.find("example.com").unwrap_err().contains("isn't a Zekktris server"), "{body}");
        }
    }

    #[test]
    fn nobody_has_to_know_the_port_of_a_server_at_home() {
        let info = "http://192.168.1.20:5550/api/v1/instance/info";
        let net = Net::new(&[(info, Ok((info, 200, ZEKKTRIS)))]);
        assert_eq!(net.find("192.168.1.20"), Ok("http://192.168.1.20:5550".into()));
        let asked = ["https://192.168.1.20/", "http://192.168.1.20/", "http://192.168.1.20:5550/"];
        assert_eq!(net.asked(), asked.map(|a| format!("{a}api/v1/instance/info")));

        assert_eq!(net.find("192.168.1.20:5550"), Ok("http://192.168.1.20:5550".into()));
        assert_eq!(net.asked()[0], "https://192.168.1.20:5550/api/v1/instance/info");
    }

    #[test]
    fn a_typed_scheme_is_final_and_a_public_address_never_falls_back_to_http() {
        let net = Net::new(&[]);
        for typed in ["https://192.168.1.20", "chat.example.com", "203.0.113.5"] {
            net.find(typed).unwrap_err();
            assert_eq!(net.asked().len(), 1, "{typed}");
        }
    }

    #[test]
    fn the_first_reason_is_the_one_people_read() {
        let net = Net::new(&[("https://192.168.1.20/api/v1/instance/info", Err(NoReply::Certificate))]);
        assert!(net.find("192.168.1.20").unwrap_err().contains("certificate"));
        let net = Net::new(&[("https://203.0.113.5/api/v1/instance/info", Err(NoReply::NotHttps))]);
        assert!(net.find("203.0.113.5").unwrap_err().contains("doesn't use HTTPS"));
        assert!(Net::new(&[]).find("203.0.113.5").unwrap_err().contains("Couldn't reach"));
    }

    #[test]
    fn the_built_in_server_isnt_asked() {
        let net = Net::new(&[]);
        for typed in ["zekktris.com", "www.zekktris.com", "https://zekktris.com/login"] {
            assert_eq!(net.find(typed), Ok(DEFAULT.into()));
        }
        assert!(net.asked().is_empty());
    }

    #[test]
    fn a_link_leads_to_a_place_in_the_website() {
        assert_eq!(route("zekktris://invite/aB3xY").as_deref(), Some("/invite/aB3xY"));
        assert_eq!(route("zekktris://channel/123").as_deref(), Some("/channel/123"));
        assert_eq!(route("zekktris://friends").as_deref(), Some("/friends"));
        assert_eq!(route("zekktris://channel/1?x=1#y").as_deref(), Some("/channel/1"));
    }

    #[test]
    fn a_link_never_leads_to_another_server() {
        for link in ["zekktris:///evil.test/x", "zekktris:////evil.test", "zekktris:", "https://evil.test/x", "file:///x", "x", ""] {
            assert_eq!(route(link), None, "{link}");
        }
        // Whatever a link says, it stays a place on the chosen server.
        for link in ["zekktris://x//evil.test", "zekktris://x/../../y", "zekktris://a@evil.test/x", "zekktris://x/\\evil.test"] {
            let route = route(link).unwrap();
            assert!(crate::trust::same_origin(&format!("{DEFAULT}{route}"), DEFAULT), "{route}");
            assert!(route.starts_with('/') && !route.starts_with("//") && !route.starts_with("/\\"), "{route}");
        }
    }
}
