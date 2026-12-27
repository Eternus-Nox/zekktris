//! What this server says of itself to an app that has just been given its
//! address.

use serde::Serialize;
use url::{Host, Url};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct About {
    software: &'static str,
    api_version: u32,
    pub public_url: String,
    /// `open`, `invite-only` or `closed`.
    pub registration: String,
    passkeys: bool,
    source_code: String,
}

impl About {
    pub fn new(public_url: String, registration: String, source_code: String) -> About {
        // They belong to a domain. A server that is only known by a number has none.
        let passkeys = Url::parse(&public_url).is_ok_and(|url| matches!(url.host(), Some(Host::Domain(_))));
        About { software: "zekktris", api_version: 1, public_url, registration, passkeys, source_code }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offers_passkeys_where_there_is_a_domain() {
        let passkeys = |url: &str| About::new(url.into(), String::new(), String::new()).passkeys;
        assert!(passkeys("https://chat.example.org") && passkeys("http://localhost:3000"));
        assert!(!passkeys("https://203.0.113.7") && !passkeys("https://[2001:db8::1]:8443") && !passkeys("http://0x7f.1/"));
    }
}
