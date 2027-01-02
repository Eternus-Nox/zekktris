//! Forms with a file in them (multipart/form-data), read as they come: the
//! file goes straight to the disk.
//!
//! What can be read is up to Node. Its reader has ways of its own (undici's
//! formdata-parser.js), and older Android apps are helped along
//! (apps/api/src/middleware/multipartCompat.ts).

use crate::refusal::{Refusal, bad_request, internal, too_large, too_often};
use crate::request::{Cx, content_type};
use crate::store::{Arriving, Sent};
use bytes::{Buf as _, Bytes, BytesMut};
use http_body_util::BodyExt as _;
use memchr::memmem;
use std::io;
use std::time::Duration;
use tokio::time::timeout;
use zk_core::js;

/// For all of it to arrive. The apps give up after the same time.
const PATIENCE: Duration = Duration::from_secs(15 * 60);
/// So many may be on their way from one person. Each holds memory and an open
/// file, also if nothing more of it comes.
pub const MOST_AT_ONCE: usize = 20;
const UNTIL_ANOTHER: Duration = Duration::from_secs(5);
const LONGEST_BOUNDARY: usize = 70;
/// Of the content type, in UTF-8.
const LONGEST_KIND: usize = 256;
/// What Node has no limits for: the parts, the lines above one of them, and all
/// texts together.
const MOST_PARTS: usize = 200;
const MOST_LINES: usize = 16 * 1024;
const MOST_TEXT: usize = 8 * 1024 * 1024;

const BLANKS: [char; 2] = [' ', '\t'];

fn malformed() -> Refusal {
    bad_request("Malformed multipart body")
}

/// All fields, in their order. If there are several with one name the last of
/// them counts.
#[derive(Default)]
pub struct Form(pub Vec<(String, Field)>);

pub enum Field {
    Text(String),
    File(Sent),
}

impl Form {
    pub fn file(&mut self) -> Result<Sent, Refusal> {
        match self.take("file") {
            Some(Field::File(file)) => Ok(file),
            _ => Err(bad_request(r#"Missing file (expected multipart field "file")"#)),
        }
    }

    pub fn text(&mut self, name: &str) -> Option<String> {
        match self.take(name)? {
            Field::Text(text) => Some(text),
            Field::File(_) => None,
        }
    }

    fn take(&mut self, name: &str) -> Option<Field> {
        let at = self.0.iter().rposition(|(n, _)| n == name)?;
        Some(self.0.remove(at).1)
    }
}

/// A field that is on its way here.
enum Coming {
    Text(Vec<u8>),
    File(Arriving),
}

impl Coming {
    async fn take(&mut self, data: &[u8]) -> io::Result<()> {
        match self {
            Coming::Text(text) => text.extend_from_slice(data),
            Coming::File(file) => file.take(data).await?,
        }
        Ok(())
    }

    async fn ended(self) -> io::Result<Field> {
        Ok(match self {
            Coming::Text(text) => Field::Text(String::from_utf8_lossy(&text).into_owned()),
            Coming::File(file) => Field::File(file.ended().await?),
        })
    }
}

impl Cx {
    pub fn sends_a_form(&self) -> bool {
        is_form(&content_type(&self.head.headers))
    }

    /// The form that came with the request, with one file in it.
    pub async fn form(&self, most: u64) -> Result<Form, Refusal> {
        self.form_with(most, |name| name == "file").await
    }

    /// Of a file with more than `most` bytes there is no more than its size, nor
    /// of one that nobody asked for.
    pub async fn form_with(&self, most: u64, is_asked_for: fn(&str) -> bool) -> Result<Form, Refusal> {
        let kind = content_type(&self.head.headers);
        if !is_form(&kind) {
            return Ok(Form::default());
        }
        let parts = Parts::new(&boundary(&kind).ok_or_else(malformed)?);
        // It can be on its way for minutes.
        self.give_up_turn();
        let _theirs = match self.caller.get() {
            Some(me) => Some(self.forms.now(me.who).ok_or_else(|| too_often(UNTIL_ANOTHER))?),
            None => None,
        };
        let form = timeout(PATIENCE, self.read(parts, most, is_asked_for)).await.unwrap_or_else(|_| Err(malformed()))?;
        self.must_still_be_theirs().await?;
        Ok(form)
    }

    async fn read(&self, mut parts: Parts, most: u64, is_asked_for: fn(&str) -> bool) -> Result<Form, Refusal> {
        let (mut form, mut body) = (Form::default(), self.take_body());
        let mut coming = None;
        let most_in_all = self.uploads.most_in(&self.head);
        let (mut all, mut texts) = (0, 0);
        while let Some(frame) = body.frame().await {
            let Ok(data) = frame.map_err(|_| malformed())?.into_data() else { continue };
            all += data.len() as u64;
            if all > most_in_all {
                return Err(too_large());
            }
            parts.rest.extend_from_slice(&data);
            drop(data);
            while let Some(piece) = parts.next()? {
                let (data, last) = match piece {
                    Piece::Content(data) => (data, false),
                    Piece::Last(data) => (data, true),
                    Piece::Head(Head { name, file, kind }) => {
                        let field = match file {
                            None => Coming::Text(Vec::new()),
                            Some(file) if !is_asked_for(&name) => Coming::File(Arriving::nowhere(file, kind)),
                            Some(file) => Coming::File(Arriving::start(self, file, kind, most).await.map_err(internal)?),
                        };
                        coming = Some((name, field));
                        continue;
                    }
                };
                let (name, mut field) = coming.take().expect("a part begins with its lines");
                if let Coming::Text(_) = field {
                    texts += data.len();
                    if texts > MOST_TEXT {
                        return Err(too_large());
                    }
                }
                field.take(&data).await.map_err(internal)?;
                if last {
                    form.0.push((name, field.ended().await.map_err(internal)?));
                } else {
                    coming = Some((name, field));
                }
            }
        }
        if matches!(parts.at, At::End) { Ok(form) } else { Err(malformed()) }
    }
}

const BLANK: [char; 4] = [' ', '\t', '\r', '\n'];

fn is_form(kind: &str) -> bool {
    kind.split(';').next().is_some_and(|kind| kind.trim_matches(BLANK).eq_ignore_ascii_case("multipart/form-data"))
}

/// What stands between the parts, out of the content type. The rules for that
/// are those of browsers (https://mimesniff.spec.whatwg.org/#parsing-a-mime-type).
fn boundary(kind: &str) -> Option<String> {
    let (_, mut rest) = kind.split_once(';').filter(|_| kind.len() <= LONGEST_KIND)?;
    loop {
        let (name, after) = rest.split_at(rest.find([';', '='])?);
        rest = &after[1..];
        if after.starts_with(';') {
            continue;
        }
        let mut value = String::new();
        let quoted = rest.strip_prefix('"');
        if let Some(quoted) = quoted {
            let mut chars = quoted.chars();
            while let Some(c) = chars.next().filter(|c| *c != '"') {
                value.push(if c == '\\' { chars.next().unwrap_or(c) } else { c });
            }
            rest = chars.as_str().split_once(';').map_or("", |(_, rest)| rest);
        } else {
            let (bare, after) = rest.split_once(';').unwrap_or((rest, ""));
            value.push_str(bare.trim_end_matches(BLANK));
            rest = after;
        }
        if name.trim_start_matches(BLANK).eq_ignore_ascii_case("boundary") && (quoted.is_some() || !value.is_empty()) {
            return Some(value).filter(|v| (1..=LONGEST_BOUNDARY).contains(&v.chars().count()));
        }
    }
}

// ── Taking it apart ─────────────────────────────────────────────────────────

struct Parts {
    /// Two dashes and the boundary.
    mark: Vec<u8>,
    /// What came and wasn't looked at yet.
    rest: BytesMut,
    at: At,
    /// So many have begun.
    count: usize,
}

enum At {
    /// Whatever stands before the first mark is nobody's.
    Start,
    AfterMark,
    Lines,
    Content,
    End,
}

enum Piece {
    Head(Head),
    Content(Bytes),
    /// With this the part is complete.
    Last(Bytes),
}

impl Parts {
    fn new(boundary: &str) -> Parts {
        Parts { mark: format!("--{boundary}").into(), rest: BytesMut::new(), at: At::Start, count: 0 }
    }

    /// `None`: more has to come first.
    fn next(&mut self) -> Result<Option<Piece>, Refusal> {
        loop {
            match self.at {
                At::Start => {
                    let Some(at) = memmem::find(&self.rest, &self.mark) else {
                        // What is left may be its beginning.
                        self.rest.advance(self.rest.len().saturating_sub(self.mark.len() - 1));
                        return Ok(None);
                    };
                    self.rest.advance(at + self.mark.len());
                    self.at = At::AfterMark;
                }
                At::AfterMark => {
                    self.at = match self.rest.get(..2) {
                        None => return Ok(None),
                        Some(b"--") => At::End,
                        Some(b"\r\n") => At::Lines,
                        Some(_) => return Err(malformed()),
                    }
                }
                // They begin with the line break after the mark: if there are
                // none it is right before the one that ends them.
                At::Lines => match memmem::find(&self.rest, b"\r\n\r\n") {
                    Some(end) if end <= MOST_LINES && self.count < MOST_PARTS => {
                        let head = Head::read(&String::from_utf8_lossy(&self.rest[..end])).ok_or_else(malformed)?;
                        self.rest.advance(end + 4);
                        self.count += 1;
                        self.at = At::Content;
                        return Ok(Some(Piece::Head(head)));
                    }
                    None if self.rest.len() <= MOST_LINES => return Ok(None),
                    _ => return Err(malformed()),
                },
                At::Content => {
                    // Node looks for the boundary alone, and where it finds it
                    // the rest of the mark has to be before it.
                    let Some(at) = memmem::find(&self.rest, &self.mark[2..]) else {
                        let content = self.rest.len().saturating_sub(self.mark.len() + 1);
                        let content = self.rest.split_to(content).freeze();
                        return Ok((!content.is_empty()).then_some(Piece::Content(content)));
                    };
                    let end = at.checked_sub(4).filter(|end| self.rest[*end..at] == *b"\r\n--").ok_or_else(malformed)?;
                    let content = self.rest.split_to(end).freeze();
                    self.rest.advance(2 + self.mark.len());
                    self.at = At::AfterMark;
                    return Ok(Some(Piece::Last(content)));
                }
                // Whatever comes after it is nobody's either.
                At::End => {
                    self.rest.clear();
                    return Ok(None);
                }
            }
        }
    }
}

/// What the lines above a part say.
struct Head {
    name: String,
    /// What it is called where it comes from. `None`: it isn't a file.
    file: Option<String>,
    /// What it is said to be.
    kind: String,
}

impl Head {
    fn read(lines: &str) -> Option<Head> {
        let (mut field, mut kind) = (None, "text/plain");
        for line in lines.split("\r\n").filter(|l| !l.is_empty()) {
            if line.contains(['\r', '\n']) {
                return None;
            }
            let (name, value) = line.split_once(':')?;
            let (name, value) = (name.trim_matches(BLANKS), value.trim_start_matches(BLANKS));
            if name.is_empty() || name.contains(ends_a_word) {
                return None;
            }
            match name.to_ascii_lowercase().as_str() {
                "content-disposition" => field = Some(disposition(value).or_else(|| disposition(&with_quotes(value)))?),
                "content-type" => kind = value.trim_end_matches(BLANKS),
                // Node would take it out of that. Nobody has sent it for decades.
                "content-transfer-encoding" if value.trim_end_matches(BLANKS) == "base64" => return None,
                _ => {}
            }
        }
        let (name, file) = field?;
        let kind = if kind.contains(|c| !matches!(c, ' '..='~')) { "" } else { kind };
        Some(Head { name, file, kind: kind.to_ascii_lowercase() })
    }
}

fn ends_a_word(c: char) -> bool {
    !c.is_ascii_graphic() || "()<>@,;:\\\"/[]?=".contains(c)
}

/// The name of a field and of its file:
/// `form-data; name="file"; filename="a.png"`. Not everything that can be read
/// makes sense: in `filename=a b.png` it is `a`, for Node too.
fn disposition(text: &str) -> Option<(String, Option<String>)> {
    let word = |text: &str| text.find(ends_a_word).unwrap_or(text.len());
    let (kind, mut rest) = text.split_at(word(text));
    if !kind.eq_ignore_ascii_case("form-data") {
        return None;
    }
    let (mut name, mut file, mut better) = (None, None, None);
    while !rest.is_empty() {
        rest = rest.strip_prefix(';').unwrap_or(rest).trim_start_matches(BLANKS);
        let (key, after) = rest.split_at(rest.find('*').unwrap_or(usize::MAX).min(word(rest)));
        rest = after;
        if key.is_empty() {
            break;
        }
        // `filename*=UTF-8''%C3%BC.png`
        let escaped = rest.strip_prefix('*');
        rest = escaped.unwrap_or(rest);
        let Some(value) = rest.strip_prefix('=') else { break };
        let value = value.trim_start_matches(BLANKS);
        let text = if escaped.is_some() {
            let (value, after) = value.split_at(value.find([' ', ';']).unwrap_or(value.len()));
            rest = after;
            if !value.get(..5)?.eq_ignore_ascii_case("utf-8") {
                return None;
            }
            js::decode_component(without_mark(value.get(7..).unwrap_or_default()))?
        } else if let Some(quoted) = value.strip_prefix('"') {
            let (value, after) = quoted.split_once('"')?;
            rest = after;
            let lines = without_mark(value).replace("%0A", "\n").replace("%0a", "\n").replace("%0D", "\r").replace("%0d", "\r");
            lines.replace("%22", "\"")
        } else {
            let (value, after) = value.split_at(word(value));
            rest = after;
            value.to_owned()
        };
        match key.to_ascii_lowercase().as_str() {
            "name" => name = Some(text),
            "filename" if escaped.is_some() => better = Some(text),
            "filename" => file = Some(text),
            _ => {}
        }
    }
    rest.is_empty().then_some((name?, better.or(file)))
}

/// The three bytes that some write before UTF-8.
fn without_mark(text: &str) -> &str {
    text.strip_prefix('\u{FEFF}').unwrap_or(text)
}

/// Older Android apps leave quotes out where they are needed: `name=files[0]`.
fn with_quotes(disposition: &str) -> String {
    let mut out = String::new();
    let mut rest = disposition;
    while let Some(at) = rest.find([';', '"']) {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        let mut stays = 1;
        if let Some((key, value, after)) = bare(rest) {
            out.push_str(&format!("; {key}=\"{value}\""));
            rest = after;
            continue;
        } else if let Some(end) = rest[1..].find('"').filter(|_| rest.starts_with('"')) {
            stays = end + 2;
        }
        out.push_str(&rest[..stays]);
        rest = &rest[stays..];
    }
    out + rest
}

/// `; name=value`, and what comes after it.
fn bare(text: &str) -> Option<(&'static str, &str, &str)> {
    let (key, value) = text.strip_prefix(';')?.split_once('=')?;
    let key = ["name", "filename"].into_iter().find(|k| key.trim_matches(BLANKS).eq_ignore_ascii_case(k))?;
    let value = value.trim_start_matches(BLANKS);
    let (value, rest) = value.split_at(value.find([';', '"']).unwrap_or(value.len()));
    (!value.is_empty() && !rest.starts_with('"')).then(|| (key, value.trim_end_matches(BLANKS), rest))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    /// The form, its bytes written as the characters that have their numbers,
    /// given to the reader in pieces of `size`.
    fn read(kind: &str, body: &str, size: usize) -> Value {
        let body: Vec<u8> = body.chars().map(|c| u8::try_from(u32::from(c)).unwrap()).collect();
        let read = || {
            if !is_form(kind) {
                return Ok(Vec::new());
            }
            let mut parts = Parts::new(&boundary(kind).ok_or_else(malformed)?);
            let mut fields: Vec<(String, Option<String>, String, Vec<u8>)> = Vec::new();
            for data in body.chunks(size) {
                parts.rest.extend_from_slice(data);
                while let Some(piece) = parts.next()? {
                    match piece {
                        Piece::Head(Head { name, file, kind }) => fields.push((name, file, kind, Vec::new())),
                        Piece::Content(data) | Piece::Last(data) => fields.last_mut().unwrap().3.extend(data),
                    }
                }
            }
            if matches!(parts.at, At::End) { Ok(fields) } else { Err(malformed()) }
        };
        read().map_or(Value::Null, |fields| {
            let field = |(name, file, kind, content): (String, Option<String>, String, Vec<u8>)| match file {
                None => json!([name, String::from_utf8_lossy(&content)]),
                Some(file) => json!([name, file, kind, content.iter().map(|b| char::from(*b)).collect::<String>()]),
            };
            fields.into_iter().map(field).collect()
        })
    }

    #[test]
    fn reads_what_node_reads() {
        let vectors: Value = serde_json::from_str(include_str!("../tests/vectors/forms.json")).unwrap();
        let mut wrong = Vec::new();
        for form in vectors.as_array().unwrap() {
            let (kind, body) = (form[0].as_str().unwrap(), form[1].as_str().unwrap());
            for size in [1, 2, 7, 64, usize::MAX] {
                let here = read(kind, body, size.min(body.len().max(1)));
                if here != form[2] {
                    wrong.push(format!("{kind:?} {body:?} in pieces of {size}\n  node {}\n  here {here}", form[2]));
                    break;
                }
            }
        }
        assert!(vectors.as_array().unwrap().len() > 300 && wrong.is_empty(), "{} are wrong\n{}", wrong.len(), wrong[..wrong.len().min(12)].join("\n"));
    }

    #[test]
    fn stops_where_node_would_go_on() {
        let form = |lines: &str| read("multipart/form-data; boundary=b", &format!("--b\r\n{lines}\r\n\r\nx\r\n--b--"), 9);
        assert_eq!(form("Content-Disposition: form-data; name=\"a\""), json!([["a", "x"]]));
        assert_eq!(form("Content-Disposition: form-data; name=\"a\"\r\nContent-Transfer-Encoding: base64"), Value::Null);
        assert_eq!(form(&format!("Content-Disposition: form-data; name=\"{}\"", "a".repeat(MOST_LINES))), Value::Null);
        let parts = |many: usize| read("multipart/form-data; boundary=b", &format!("{}--b--", "--b\r\nContent-Disposition: form-data; name=\"a\"\r\n\r\nx\r\n".repeat(many)), 512);
        assert_eq!(parts(MOST_PARTS).as_array().map(Vec::len), Some(MOST_PARTS));
        assert_eq!(parts(MOST_PARTS + 1), Value::Null);
        for (kind, there) in [("a", true), (&"a".repeat(70), true), (&"a".repeat(71), false), ("\"\"", false), ("", false), (" ", false)] {
            assert_eq!(boundary(&format!("multipart/form-data; boundary={kind}")).is_some(), there, "{kind}");
        }
    }
}
