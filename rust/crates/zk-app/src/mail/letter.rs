//! A mail as the mail server gets it (apps/api/src/lib/mime.ts): one sender, one
//! recipient, a text and the same in HTML. What comes out is ASCII in short
//! lines that end in CRLF, so every mail server takes it as it is.
//!
//! People choose their own address, and it ends up in the commands to the mail
//! server as well as in the message. So it has to look like that of a real
//! mailbox. Quotes in front of the `@` are not taken: mail programs disagree on
//! where such an address ends, which has sent mail to someone else before.

use url::Host;
use zk_core::{random, time};

/// RFC 5321 4.5.3.1.3: 256 with the brackets around it.
const LONGEST_ADDRESS: usize = 254;
/// Of a line of text (RFC 2045 6.7).
const LONGEST_LINE: usize = 76;

pub struct Mail {
    /// Never anything that a person has written, and short enough for a line.
    pub subject: &'static str,
    pub text: String,
    pub html: String,
}

/// The two addresses for the commands, and the message.
#[derive(Debug, PartialEq, Eq)]
pub struct Letter {
    pub(super) from: String,
    pub(super) to: String,
    pub(super) message: String,
}

impl Letter {
    /// `None` if an address isn't one.
    pub fn new(from: &str, to: &str, mail: &Mail) -> Option<Letter> {
        let (from, to) = (address(from)?, address(to)?);
        // `=_` never comes out of `part`, so no text can contain this.
        let apart = format!("=_{}", random::hex());
        let message = format!(
            "From: {from}\r\n\
             To: {to}\r\n\
             Subject: {}\r\n\
             Date: {}\r\n\
             Message-ID: <{}@{}>\r\n\
             MIME-Version: 1.0\r\n\
             Content-Type: multipart/alternative;\r\n boundary=\"{apart}\"\r\n\
             \r\n\
             --{apart}\r\n{}--{apart}\r\n{}--{apart}--\r\n",
            mail.subject,
            time::in_words(time::unix_ms() as i64).replace("GMT", "+0000"),
            random::uuid(),
            from.rsplit_once('@')?.1,
            part("text/plain", &mail.text),
            // The last one is the one to show (RFC 2046 5.1.4).
            part("text/html", &mail.html),
        );
        Some(Letter { from, to, message })
    }
}

/// As mail servers know it.
fn address(written: &str) -> Option<String> {
    let (local, domain) = written.split_once('@')?;
    let mut domain = domain.to_lowercase();
    if !domain.is_ascii() {
        // Only what can be part of a name: this takes it for the host in a URL.
        let is_name = domain.chars().all(|c| matches!(c, 'a'..='z' | '0'..='9' | '.' | '-') || !c.is_ascii());
        domain = Host::parse(&domain).ok().filter(|_| is_name)?.to_string();
    }
    let address = format!("{local}@{domain}");
    (address.len() <= LONGEST_ADDRESS && is_mailbox(local) && is_domain(&domain)).then_some(address)
}

/// A Dot-string (RFC 5321 4.1.2).
fn is_mailbox(local: &str) -> bool {
    local.split('.').all(|atom| !atom.is_empty() && atom.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+/=?^_`{|}~-".contains(&b)))
}

/// The last part starts with a letter, as in every real one: with a number it
/// would pass for an IP address.
pub(super) fn is_domain(domain: &str) -> bool {
    let is_label = |label: &str| {
        (1..=63).contains(&label.len())
            && label.bytes().all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-'))
            && !label.starts_with('-')
            && !label.ends_with('-')
    };
    domain.split('.').all(is_label) && domain.rsplit('.').next().is_some_and(|last| last.starts_with(|c: char| c.is_ascii_lowercase()))
}

/// Quoted-printable (RFC 2045 6.7).
fn part(kind: &str, text: &str) -> String {
    let mut out = format!("Content-Type: {kind}; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n");
    for line in text.replace("\r\n", "\n").split(['\r', '\n']) {
        let mut length = 0;
        let mut chars = line.chars().peekable();
        while let Some(c) = chars.next() {
            // A space at the end of a line gets lost on the way.
            let as_it_is = matches!(c, '!'..='<' | '>'..='~') || matches!(c, ' ' | '\t') && chars.peek().is_some();
            let mut bytes = [0; 4];
            let piece = match as_it_is {
                true => c.to_string(),
                false => c.encode_utf8(&mut bytes).bytes().map(|b| format!("={b:02X}")).collect(),
            };
            // One less than a line may have, for the `=` that says it goes on.
            if length + piece.len() > LONGEST_LINE - 1 {
                out.push_str("=\r\n");
                length = 0;
            }
            out.push_str(&piece);
            length += piece.len();
        }
        out.push_str("\r\n");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    /// tools/mail-vectors.mjs asked Node.
    fn vectors() -> Value {
        serde_json::from_str(include_str!("../../tests/vectors/mails.json")).unwrap()
    }

    #[test]
    fn takes_the_addresses_that_node_takes() {
        let vectors = vectors();
        let all = vectors["addresses"].as_array().unwrap();
        for of in all {
            assert_eq!(address(of[0].as_str().unwrap()).as_deref(), of[1].as_str(), "{of}");
        }
        assert!(all.iter().filter(|of| of[1].is_null()).count() > 40 && all.iter().filter(|of| of[1].is_string()).count() > 20);
    }

    #[test]
    fn writes_texts_as_node_does() {
        for of in vectors()["texts"].as_array().unwrap() {
            assert_eq!(part("text/plain", of[0].as_str().unwrap()), of[1].as_str().unwrap(), "{of}");
        }
    }

    #[test]
    fn puts_it_all_into_short_lines_of_ascii() {
        let mail = Mail { subject: "About it", text: ".\nä\r.\r\n\u{1f511} = \u{7f}\t".repeat(50), html: "<p>x</p>".repeat(200) };
        let letter = Letter::new("us@example.com", "Sam@BÜCHER.example", &mail).unwrap();
        assert_eq!((&*letter.from, &*letter.to), ("us@example.com", "Sam@xn--bcher-kva.example"));
        let lines: Vec<&str> = letter.message.strip_suffix("\r\n").unwrap().split("\r\n").collect();
        let short = |line: &&str| line.len() <= 78 && line.bytes().all(|b| matches!(b, b'\t' | b' '..=b'~'));
        assert!(lines.iter().all(short), "{lines:?}");
        assert_eq!(lines[..3], ["From: us@example.com", "To: Sam@xn--bcher-kva.example", "Subject: About it"]);
        assert!(lines[3].starts_with("Date: ") && lines[3].ends_with(" +0000"));
        assert!(lines[4].starts_with("Message-ID: <") && lines[4].ends_with("@example.com>"));
        let apart = lines[7].strip_prefix(" boundary=\"").unwrap().strip_suffix('"').unwrap();
        assert_eq!(lines.iter().filter(|line| line.contains(apart)).count(), 4);
    }
}
