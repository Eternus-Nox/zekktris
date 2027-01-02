//! The app's own page, for when the website can't be shown. It holds no script and can ask for nothing: what somebody can
//! click are two ordinary links.

use crate::{server, trust};

/// Why there is no website.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Why {
    /// The computer has no network.
    Offline,
    /// Nothing answers.
    Unreachable,
    /// Something answers, but it doesn't speak https.
    NotHttps,
    Certificate,
    /// The server answers with this error. Most often it is just starting.
    Busy(u16),
    /// The page's process ended, and then ended again.
    Stopped,
    /// An empty page came. That happens at the few ports that no browser uses for web pages.
    Refused,
    /// Anything else, with the engine's own number for it.
    Other(i64),
}

impl Why {
    /// Whether trying again can help.
    pub fn goes_away(self) -> bool {
        self != Why::Refused
    }
}

fn words(why: Why, host: &str) -> (String, String) {
    match why {
        Why::Offline => ("You're offline".into(), "There is no network connection right now.".into()),
        Why::Unreachable => (
            format!("Can't reach {host}"),
            "Check your connection. The server may also be down for a moment.".into(),
        ),
        Why::NotHttps => (
            format!("No secure connection to {host}"),
            "Something answers there, but it doesn't use HTTPS. The server's owner can set it up.".into(),
        ),
        Why::Certificate => (
            format!("{host} can't prove who it is"),
            "Its certificate isn't valid, so Zekktris doesn't open it. Only the server's owner can fix that.".into(),
        ),
        Why::Busy(status) => {
            (format!("{host} isn't ready"), format!("It answers with error {status}. It may be starting again."))
        }
        Why::Stopped => ("Zekktris stopped working".into(), "This page ended unexpectedly, twice in a short time.".into()),
        Why::Refused => (
            format!("Can't open {host}"),
            "No browser shows web pages at this port, so Zekktris can't either. The server's owner can choose another one.".into(),
        ),
        Why::Other(number) => (format!("Can't open {host}"), format!("The connection failed with error {number}.")),
    }
}

/// The whole page. `address` is where "Try now" leads.
pub fn page(why: Why, address: &str, server: &str) -> String {
    let (title, text) = words(why, &server::host(server));
    include_str!("../pages/offline.html")
        .replace("{title}", &escaped(&title))
        .replace("{text}", &escaped(&text))
        .replace("{address}", &escaped(address))
        .replace("{servers}", trust::SERVERS)
        .replace("{again}", if why.goes_away() { "Zekktris also tries again by itself." } else { "" })
}

fn escaped(text: &str) -> String {
    text.chars().fold(String::with_capacity(text.len()), |mut out, c| {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(c),
        }
        out
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SERVER: &str = "https://chat.example.com";

    #[test]
    fn it_says_why_and_leads_back() {
        let page = page(Why::Unreachable, "https://chat.example.com/channels/1", SERVER);
        assert!(page.contains("<h1>Can't reach chat.example.com</h1>"));
        assert!(page.contains(r#"<a href="https://chat.example.com/channels/1">"#));
        for why in [Why::Offline, Why::NotHttps, Why::Certificate, Why::Busy(502), Why::Stopped, Why::Refused, Why::Other(-1)] {
            let page = super::page(why, SERVER, SERVER);
            for left in ["{title}", "{text}", "{address}", "{servers}", "{again}"] {
                assert!(!page.contains(left), "{why:?} {left}");
            }
            assert_eq!(page.contains("by itself"), why != Why::Refused);
        }
        assert!(super::page(Why::Busy(502), SERVER, SERVER).contains("error 502"));
    }

    #[test]
    fn an_address_cant_break_out_of_the_link() {
        let page = page(Why::Offline, r#"https://chat.example.com/?"><script>alert(1)</script>&x"#, SERVER);
        assert!(page.contains(r#"<a href="https://chat.example.com/?&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&amp;x">"#));
        assert!(!page.contains("<script"));
    }

    #[test]
    fn it_can_do_nothing_but_lead_back_or_to_another_server() {
        let page = page(Why::Offline, SERVER, SERVER);
        assert!(page.contains("default-src 'none'") && !page.contains("script-src"));
        assert!(page.contains(&format!(r#"<a href="{}""#, trust::SERVERS)));
        assert_eq!(page.matches("href=").count(), 2);
    }
}
