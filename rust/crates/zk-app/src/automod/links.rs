//! Where the links in a text lead, for the rules about them: read in one go,
//! however many rules there are (apps/api/src/services/automodLinks.ts).

use std::collections::HashSet;
use zk_core::js;

/// Longer than any there can be. Of such a one only the ends count.
const LONGEST: usize = 253;

#[derive(Default)]
pub struct Links {
    /// Each with all that it is part of: `a.example.com`, `example.com`, `com`.
    domains: HashSet<String>,
    /// One of them invites into a server.
    invites: bool,
}

/// What an address is made of. Whatever else stands around it ends it.
fn is_of_a_host(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'.' || b == b'-'
}

impl Links {
    pub fn of(text: &str) -> Links {
        let mut links = Links::default();
        let bytes = text.as_bytes();
        let mut at = 0;
        while let Some(start) = bytes[at..].iter().position(|b| is_of_a_host(*b)).map(|n| at + n) {
            let run = bytes[start..].iter().take_while(|b| is_of_a_host(**b)).count();
            at = start + run;
            let Some(host) = host(&text[start..at]) else { continue };
            links.add(host.to_ascii_lowercase());
            // What follows is where it leads to there, and no link of its own.
            if text[start..at].ends_with(host) && text[at..].starts_with('/') {
                let path = text[at..].split(js::is_space).next().unwrap_or_default();
                links.invites |= path.to_ascii_lowercase().contains("/invite/");
                at += path.len();
            }
        }
        links
    }

    fn add(&mut self, host: String) {
        let ends = host.match_indices('.').map(|(dot, _)| &host[dot + 1..]).filter(|end| end.len() <= LONGEST);
        self.domains.extend(ends.map(str::to_owned));
        if host.len() <= LONGEST {
            self.domains.insert(host);
        }
    }

    /// `zk:invite` stands for all invitations, anything else for a domain and
    /// those below it.
    pub fn lead_to(&self, one_of: &[String]) -> bool {
        one_of.iter().map(|pattern| js::trim(pattern).to_lowercase()).any(|pattern| match pattern.as_str() {
            "zk:invite" => self.invites,
            domain => self.domains.contains(domain),
        })
    }
}

/// The host in such a run: from the first letter or digit to the end of the
/// last part that begins with two letters.
fn host(run: &str) -> Option<&str> {
    let dot = run.rmatch_indices('.').map(|(dot, _)| dot).find(|dot| {
        let mut after = run[dot + 1..].bytes();
        after.next().is_some_and(|b| b.is_ascii_alphabetic()) && after.next().is_some_and(|b| b.is_ascii_alphabetic())
    })?;
    let letters = run[dot + 1..].bytes().take_while(u8::is_ascii_alphabetic).count();
    let start = run[..dot].find(|c: char| c.is_ascii_alphanumeric())?;
    Some(&run[start..dot + 1 + letters])
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn finds_the_hosts_that_node_finds() {
        let vectors: Value = serde_json::from_str(include_str!("../../tests/vectors/texts.json")).unwrap();
        for case in vectors["links"].as_array().unwrap() {
            let text = case[0].as_str().unwrap();
            let Links { domains, invites } = Links::of(text);
            let mut domains: Vec<String> = domains.into_iter().collect();
            domains.sort_unstable();
            assert_eq!(serde_json::to_value((domains, invites)).unwrap(), serde_json::json!([case[1], case[2]]), "{text:?}");
        }
    }

    #[test]
    fn knows_a_domain_by_those_above_it() {
        let lead_to = |text: &str, pattern: &str| Links::of(text).lead_to(&["other.example".into(), pattern.into()]);
        assert!(lead_to("see https://login.evil.example/a", " Evil.Example "));
        assert!(!lead_to("see notevil.example", "evil.example") && !lead_to("evil.example", "") && !lead_to("evil.example", "vil.example"));
        assert!(lead_to("chat.example/invite/x", " ZK:Invite ") && !lead_to("chat.example", "zk:invite"));
    }
}
