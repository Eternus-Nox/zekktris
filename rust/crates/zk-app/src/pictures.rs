//! Addresses of pictures that lie on other people's servers.
//!
//! An app that loaded them from there would tell that server where its user
//! is. So the apps get an address of ours, and we fetch the picture. It is
//! signed: only what we have put in an answer is fetched. The rules are Node's
//! (apps/api/src/lib/mediaProxyUrl.ts).

mod check;
mod elsewhere;

pub use elsewhere::{Elsewhere, Missing, Picture};

use aws_lc_rs::constant_time::verify_slices_are_equal;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, Mac as _};
use sha2::Sha256;
use url::{Origin, Url};
use zk_core::js;
use zk_core::token::keyed_for;

/// In UTF-16 units.
const LONGEST: usize = 2048;

pub struct Pictures {
    keyed: Hmac<Sha256>,
    ours: Option<Origin>,
}

impl Pictures {
    pub fn new(secret: &str, public_url: &str) -> Pictures {
        Pictures { keyed: keyed_for("zekktris/media-proxy/v1", secret), ours: Url::parse(public_url).ok().map(|url| url.origin()) }
    }

    /// Where the apps find the picture. `None`: there is none to show.
    pub fn address(&self, raw: &str) -> Option<String> {
        // A path on this server. What follows a second slash is a host to a
        // browser, which takes a backslash for one too, and leaves tabs and
        // line breaks out.
        if raw.strip_prefix('/').is_some_and(|rest| !rest.trim_start_matches(['\t', '\n', '\r']).starts_with(['/', '\\'])) {
            return Some(raw.to_owned());
        }
        if raw.is_empty() || js::len16(raw) > LONGEST {
            return None;
        }
        let url = Url::parse(raw).ok().filter(|url| ["http", "https"].contains(&url.scheme()))?;
        if self.ours.as_ref() == Some(&url.origin()) {
            let query = url.query().filter(|q| !q.is_empty()).map_or(String::new(), |q| format!("?{q}"));
            return Some(format!("/{}{query}", url.path().trim_start_matches('/')));
        }
        let signature = self.signature(raw);
        Some(format!("/api/v1/media-proxy?u={}&s={signature}", js::encode_component(raw)))
    }

    /// Whether we have given out this address.
    pub fn is_ours(&self, raw: &str, signature: &str) -> bool {
        verify_slices_are_equal(self.signature(raw).as_bytes(), signature.as_bytes()).is_ok()
    }

    fn signature(&self, raw: &str) -> String {
        URL_SAFE_NO_PAD.encode(&self.keyed.clone().chain_update(raw).finalize().into_bytes()[..16])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn gives_the_addresses_node_gives() {
        let vectors: Value = serde_json::from_str(include_str!("../tests/vectors/pictures.json")).unwrap();
        let pictures = Pictures::new(vectors["secret"].as_str().unwrap(), vectors["public_url"].as_str().unwrap());
        let all = vectors["addresses"].as_array().unwrap();
        let wrong: Vec<String> = all
            .iter()
            .map(|pair| (pair[0].as_str().unwrap(), pair[1].as_str().map(str::to_owned)))
            .filter(|(raw, expected)| pictures.address(raw) != *expected)
            .map(|(raw, expected)| format!("{raw:?}\n  node {expected:?}\n  here {:?}", pictures.address(raw)))
            .collect();
        assert!(all.len() > 100 && wrong.is_empty(), "{}", wrong.join("\n"));
    }

    #[test]
    fn knows_what_it_has_signed() {
        const RAW: &str = "https://a.example/i.png";
        let [ours, theirs] = ["x", "y"].map(|secret| Pictures::new(secret, "https://chat.example"));
        let signature = |pictures: &Pictures| pictures.address(RAW).unwrap().rsplit_once("&s=").unwrap().1.to_owned();
        let right = signature(&ours);
        assert!(ours.is_ours(RAW, &right));
        for wrong in [signature(&theirs), String::new(), right[1..].to_owned(), format!("{right}="), right.to_lowercase()] {
            assert!(!ours.is_ours(RAW, &wrong), "{wrong}");
        }
        assert!(!ours.is_ours("https://a.example/i.png?", &right));
    }
}
