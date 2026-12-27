//! What a page says about itself (apps/api/src/services/htmlMeta.ts).
//!
//! It is read once from its beginning, roughly in the way of a browser: tags,
//! values in quotes, which may hold a `>`, comments, and scripts and styles,
//! whose text is jumped over. So it takes as long as the page is long, whatever
//! somebody has put into it.

use memchr::{memchr, memmem};
use std::collections::HashMap;
use zk_core::js::{self, cut16, len16};

/// Most say it at the beginning, some further down. In UTF-16 units, as Node
/// counts.
const MOST_READ: usize = 1024 * 1024;
const MOST_TAGS: usize = 50_000;
/// Those that are looked at. Real pages have a few hundred.
const MOST_LOOKED_AT: usize = 2000;
const LONGEST_VALUE: usize = 8 * 1024;

/// What it is asked for (https://ogp.me).
const KEYS: [&str; 6] = ["og:title", "og:description", "description", "og:site_name", "og:image", "twitter:image"];
const ICONS: [&str; 3] = ["icon", "shortcut icon", "apple-touch-icon"];
/// What is in them is text up to their end, whatever it looks like.
const TEXT: [&str; 8] = ["script", "style", "title", "textarea", "xmp", "iframe", "noembed", "noframes"];

/// As it stands there, with its `&amp;`.
#[derive(Default)]
pub struct Page<'a> {
    properties: HashMap<&'static str, &'a str>,
    names: HashMap<&'static str, &'a str>,
    title: Option<&'a str>,
    icon: Option<&'a str>,
}

impl<'a> Page<'a> {
    pub fn read(text: &'a str) -> Page<'a> {
        let mut page = Page::default();
        page.read_on(cut16(text, MOST_READ));
        page
    }

    /// `<meta property="…">`, as it should be, or else `<meta name="…">`.
    pub fn says(&self, key: &str) -> Option<String> {
        self.properties.get(key).or_else(|| self.names.get(key)).map(|value| decoded(value))
    }

    pub fn title(&self) -> Option<String> {
        self.title.map(js::trim).filter(|title| !title.is_empty()).map(decoded)
    }

    pub fn icon(&self) -> Option<String> {
        self.icon.map(decoded)
    }

    /// `None`: it ends in the middle of something.
    fn read_on(&mut self, text: &'a str) -> Option<()> {
        let bytes = text.as_bytes();
        let (mut at, mut tags, mut looked_at) = (0, 0, 0);
        loop {
            at += memchr(b'<', &bytes[at..])?;
            let is_end = bytes.get(at + 1) == Some(&b'/');
            let name = at + 1 + usize::from(is_end);
            match bytes.get(name)? {
                b'!' if !is_end => {
                    at = after_comment(bytes, at)?;
                    continue;
                }
                first if first.is_ascii_alphabetic() => {}
                // `<?xml …>`, or an end of nothing.
                b'?' => {
                    at = after(bytes, at + 2)?;
                    continue;
                }
                _ if is_end => {
                    at = after(bytes, name)?;
                    continue;
                }
                _ => {
                    at += 1;
                    continue;
                }
            }
            tags += 1;
            if tags > MOST_TAGS {
                return None;
            }
            let rest = &bytes[name..];
            let end = name + rest.iter().position(|b| is_space(*b) || matches!(b, b'/' | b'>')).unwrap_or(rest.len());
            // The longest that means something here has ten letters.
            let tag = if is_end || end - name > 10 { String::new() } else { text[name..end].to_ascii_lowercase() };
            let mut wanted = ["meta", "link"].contains(&tag.as_str()).then(Values::default);
            let (after_it, is_closed) = values(text, end, wanted.as_mut())?;
            at = after_it;
            if let Some(values) = wanted {
                looked_at += 1;
                if looked_at > MOST_LOOKED_AT {
                    return None;
                }
                if tag == "meta" { self.take(&values) } else { self.take_icon(&values) }
            } else if tag == "plaintext" {
                return None;
            } else if !is_closed && TEXT.contains(&tag.as_str()) {
                let end = end_of(bytes, &tag, at)?;
                if tag == "title" && self.title.is_none() {
                    self.title = Some(cut16(&text[at..end], LONGEST_VALUE));
                }
                at = end;
            }
        }
    }

    fn take(&mut self, values: &Values<'a>) {
        let Some(content) = values.content.map(js::trim).filter(|content| !content.is_empty()) else { return };
        for (given, all) in [(values.property, &mut self.properties), (values.name, &mut self.names)] {
            let given = js::trim(given.unwrap_or_default());
            if let Some(key) = KEYS.into_iter().find(|key| key.eq_ignore_ascii_case(given)) {
                all.entry(key).or_insert(content);
            }
        }
    }

    fn take_icon(&mut self, values: &Values<'a>) {
        let kind: Vec<&str> = js::trim(values.rel.unwrap_or_default()).split(|c: char| c.is_ascii() && is_space(c as u8)).filter(|word| !word.is_empty()).collect();
        let is_one = ICONS.iter().any(|icon| icon.eq_ignore_ascii_case(&kind.join(" ")));
        self.icon = self.icon.or(values.href.map(js::trim).filter(|href| is_one && !href.is_empty()));
    }
}

/// What a tag says about the things that count here.
#[derive(Default)]
struct Values<'a> {
    property: Option<&'a str>,
    name: Option<&'a str>,
    content: Option<&'a str>,
    rel: Option<&'a str>,
    href: Option<&'a str>,
}

impl<'a> Values<'a> {
    fn place(&mut self, name: &str) -> Option<&mut Option<&'a str>> {
        let is = |word: &str| word.eq_ignore_ascii_case(name);
        match name.len() {
            3 if is("rel") => Some(&mut self.rel),
            4 if is("name") => Some(&mut self.name),
            4 if is("href") => Some(&mut self.href),
            7 if is("content") => Some(&mut self.content),
            8 if is("property") => Some(&mut self.property),
            _ => None,
        }
    }
}

/// Reads on from behind the name of a tag to behind its `>`, and whether there
/// was a `/` right before that. What is said twice counts the first time.
fn values<'a>(text: &'a str, from: usize, mut wanted: Option<&mut Values<'a>>) -> Option<(usize, bool)> {
    let bytes = text.as_bytes();
    let (mut at, mut slash) = (from, false);
    let past_space = |mut at: usize| {
        while is_space(*bytes.get(at)?) {
            at += 1;
        }
        Some(at)
    };
    loop {
        match *bytes.get(at)? {
            b'>' => return Some((at + 1, slash)),
            byte if byte == b'/' || is_space(byte) => {
                slash = byte == b'/';
                at += 1;
                continue;
            }
            _ => slash = false,
        }
        // A `=` in front belongs to the name.
        let rest = &bytes[at + 1..];
        let end = at + 1 + rest.iter().position(|b| is_space(*b) || matches!(b, b'/' | b'>' | b'='))?;
        let place = wanted.as_mut().and_then(|wanted| wanted.place(&text[at..end])).filter(|place| place.is_none());
        at = past_space(end)?;
        let mut value = "";
        if bytes[at] == b'=' {
            at = past_space(at + 1)?;
            let (start, end, next) = match bytes[at] {
                quote @ (b'"' | b'\'') => {
                    let end = at + 1 + memchr(quote, &bytes[at + 1..])?;
                    (at + 1, end, end + 1)
                }
                _ => {
                    let end = at + bytes[at..].iter().position(|b| is_space(*b) || *b == b'>')?;
                    (at, end, end)
                }
            };
            (value, at) = (&text[start..end], next);
        }
        if let Some(place) = place {
            *place = Some(cut16(value, LONGEST_VALUE));
        }
    }
}

fn is_space(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\n' | b'\x0c' | b'\r')
}

/// Behind the next `>`.
fn after(bytes: &[u8], from: usize) -> Option<usize> {
    Some(from + memchr(b'>', bytes.get(from..)?)? + 1)
}

/// Behind something that begins with `<!`.
fn after_comment(bytes: &[u8], at: usize) -> Option<usize> {
    let Some(inside) = bytes[at..].strip_prefix(b"<!--") else { return after(bytes, at + 2) };
    // These two are whole ones.
    let short = [&b">"[..], b"->"].into_iter().find(|end| inside.starts_with(end));
    let length = short.map_or_else(|| memmem::find(inside, b"-->").map(|end| end + 3), |end| Some(end.len()))?;
    Some(at + 4 + length)
}

/// Where `</name` stands, and nothing more of a name behind it.
fn end_of(bytes: &[u8], name: &str, from: usize) -> Option<usize> {
    memmem::find_iter(&bytes[from..], b"</").map(|at| from + at).find(|at| {
        let rest = &bytes[at + 2..];
        let is_it = rest.get(..name.len()).is_some_and(|word| word.eq_ignore_ascii_case(name.as_bytes()));
        is_it && rest.get(name.len()).is_some_and(|b| is_space(*b) || matches!(b, b'/' | b'>'))
    })
}

/// The few that turn up in titles and addresses, one after the other.
fn decoded(text: &str) -> String {
    let all = [("&amp;", "&"), ("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""), ("&#39;", "'"), ("&#x27;", "'"), ("&nbsp;", " ")];
    all.into_iter().fold(text.to_owned(), |text, (written, meant)| text.replace(written, meant))
}

/// At most so many UTF-16 units, the last of them a `…` where it was longer.
pub fn shortened(text: &str, most: usize) -> String {
    if len16(text) <= most { text.to_owned() } else { format!("{}…", cut16(text, most - 1)) }
}

/// What Node makes of all kinds of pages is in the test of previews.rs.
#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn reads_only_so_far() {
        const TITLE: &str = "<title>T</title>";
        let is_found = |before: &str, times: usize| Page::read(&(before.repeat(times) + TITLE)).title().is_some();
        for (before, most) in [("<p>", MOST_TAGS - 1), ("<meta>", MOST_LOOKED_AT), ("\u{e9}", MOST_READ - TITLE.len())] {
            assert_eq!([most, most + 1].map(|times| is_found(before, times)), [true, false], "{before}");
        }
        let long = "x".repeat(LONGEST_VALUE + 1);
        let page = format!("<title>{long}</title><meta name=description content={long}>");
        let page = Page::read(&page);
        assert_eq!([page.title(), page.says("description")].map(|text| text.unwrap().len()), [LONGEST_VALUE; 2]);
    }

    /// Made to hold up whoever goes back again and again.
    #[test]
    fn takes_no_longer_for_a_page_made_to_attack_it() {
        for part in [
            "<", "</", "<!", "<!-", "<!--", "<!-- --", "<a", "<a ", "<a b", "<a b=", "<a b=\"", "<a b=\"c\" ", "<a b='c'/", "< ", "=", "\"", "&amp;", " ", "/", "<title>", "<title>&amp;", "</title", "<title></titl",
            "<script></scrip", "<script></script", "<meta content=\"x\" ", "<meta property=og:title content=", "<meta property=og:title content='x'>", "<link rel=icon href=", "<link rel='icon icon icon", "<plaintext", "\u{e9}", "\u{1f337}<",
        ] {
            let (page, began) = (part.repeat(2 * MOST_READ / part.len()), Instant::now());
            let page = Page::read(&page);
            (page.title(), page.icon(), page.says("og:title"));
            assert!(began.elapsed() < Duration::from_secs(1), "{part}: {:?}", began.elapsed());
        }
    }
}
