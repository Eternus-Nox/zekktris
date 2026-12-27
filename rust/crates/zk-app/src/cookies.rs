//! The cookie by which a browser or an app stays signed in
//! (apps/api/src/auth/cookies.ts). No script of a page can read it, and it goes
//! only to the addresses that sign in and out, from pages of this site.

use hyper::HeaderMap;
use hyper::header::COOKIE;
use zk_core::js;

const NAME: &str = "zekktris_refresh";

pub struct Cookies {
    /// All but how long it lasts, before and after that.
    domain: String,
    flags: &'static str,
    seconds: u64,
}

impl Cookies {
    /// `domain`: for the servers below it as well. `secure`: never without TLS.
    pub fn new(seconds: u64, domain: Option<&str>, secure: bool) -> Cookies {
        let flags = if secure { "HttpOnly; Secure; SameSite=Lax" } else { "HttpOnly; SameSite=Lax" };
        Cookies { domain: domain.map(|domain| format!("; Domain={domain}")).unwrap_or_default(), flags, seconds }
    }

    pub fn with(&self, token: &str) -> String {
        self.lasting(token, self.seconds)
    }

    /// Only one with the same domain and path is taken away by it.
    pub fn without(&self) -> String {
        self.lasting("", 0)
    }

    fn lasting(&self, token: &str, seconds: u64) -> String {
        format!("{NAME}={token}; Max-Age={seconds}{}; Path=/api/v1/auth; {}", self.domain, self.flags)
    }
}

/// What a browser has kept, read in the way of Hono: the first of that name
/// that has a right value.
pub fn refresh_token(headers: &HeaderMap) -> Option<String> {
    let blank = |c| c == ' ' || c == '\t';
    let pairs = headers.get_all(COOKIE).iter().flat_map(|line| line.as_bytes().split(|b| *b == b';'));
    let value = pairs.filter_map(|pair| str::from_utf8(pair).ok()?.split_once('=')).find_map(|(name, value)| {
        let value = value.trim_matches(blank);
        let value = value.strip_prefix('"').and_then(|rest| rest.strip_suffix('"')).unwrap_or(value);
        let fits = value.bytes().all(|b| matches!(b, b' '..=b'~') && b != b'"' && b != b'\\');
        (name.trim_matches(blank) == NAME && fits).then_some(value)
    })?;
    Some(js::decode_component(value).unwrap_or_else(|| value.to_owned())).filter(|token| !token.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::header::HeaderValue;

    /// Made by Node: `setRefreshCookie` and `clearRefreshCookie`, with and without
    /// COOKIE_DOMAIN and COOKIE_SECURE.
    #[test]
    fn writes_the_cookie_that_node_writes() {
        let cookies = Cookies::new(2_592_000, Some("chat.example"), true);
        assert_eq!(cookies.with("aB_-9"), "zekktris_refresh=aB_-9; Max-Age=2592000; Domain=chat.example; Path=/api/v1/auth; HttpOnly; Secure; SameSite=Lax");
        assert_eq!(cookies.without(), "zekktris_refresh=; Max-Age=0; Domain=chat.example; Path=/api/v1/auth; HttpOnly; Secure; SameSite=Lax");
        let cookies = Cookies::new(3600, None, false);
        assert_eq!(cookies.with("x"), "zekktris_refresh=x; Max-Age=3600; Path=/api/v1/auth; HttpOnly; SameSite=Lax");
        assert_eq!(cookies.without(), "zekktris_refresh=; Max-Age=0; Path=/api/v1/auth; HttpOnly; SameSite=Lax");
    }

    /// What Hono's `getCookie` finds in these.
    #[test]
    fn finds_the_cookie_that_node_finds() {
        let found = |lines: &[&[u8]]| {
            let mut headers = HeaderMap::new();
            for line in lines {
                headers.append(COOKIE, HeaderValue::from_bytes(line).unwrap());
            }
            refresh_token(&headers)
        };
        for (cookie, token) in [
            ("zekktris_refresh=abc", Some("abc")),
            (" zekktris_refresh = abc ;", Some("abc")),
            ("a=1; zekktris_refresh=\"abc\"; b=2", Some("abc")),
            ("zekktris_refresh=\"a b\"", Some("a b")),
            ("zekktris_refresh=a%5Fb", Some("a_b")),
            ("zekktris_refresh=a%ZZ", Some("a%ZZ")),
            ("zekktris_refresh=a,b; zekktris_refresh=c", Some("a,b")),
            ("zekktris_refresh=a\\b; zekktris_refresh=\"c; zekktris_refresh=d; zekktris_refresh=e", Some("d")),
            ("zekktris_refresh=a=b", Some("a=b")),
            ("\tzekktris_refresh\t=\tabc\t", Some("abc")),
            (";;=;zekktris_refresh;zekktris_refresh=abc", Some("abc")),
            ("Zekktris_refresh=abc", None),
            ("xzekktris_refresh=abc", None),
            ("zekktris_refresh", None),
            ("zekktris_refresh=", None),
            ("zekktris_refresh=\"\"", None),
            ("zekktris_refresh=\"", None),
            // The first counts, though it is empty.
            ("zekktris_refresh=; zekktris_refresh=abc", None),
            ("", None),
        ] {
            assert_eq!(found(&[cookie.as_bytes()]).as_deref(), token, "{cookie}");
        }
        assert_eq!(found(&[]), None);
        assert_eq!(found(&[b"a=1", b"zekktris_refresh=abc"]).as_deref(), Some("abc"));
        assert_eq!(found(&[b"zekktris_refresh=\xe9"]), None);
    }
}
