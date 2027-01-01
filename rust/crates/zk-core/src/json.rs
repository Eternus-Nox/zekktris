//! JSON, read and written the way JavaScript does.
//!
//! What clients send is parsed by hand rather than into structs, so that it is
//! accepted and refused exactly as `JSON.parse` followed by a look at the
//! fields would: keys in any order, unknown ones ignored, the last of a
//! repeated key counts, and a field nobody looks at may hold anything. What
//! goes out is written key by key, in the order the API has always had.

use serde::de::{DeserializeSeed, Deserializer as _, MapAccess, Visitor};
use serde_json::value::RawValue;
use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::fmt::{self, Write as _};

/// The values of `names` in the object `text`, as they are written. `None`
/// when it isn't a JSON object.
pub fn fields<'a, const N: usize>(text: &'a str, names: [&str; N]) -> Option<[Option<&'a RawValue>; N]> {
    let mut json = serde_json::Deserializer::from_str(text);
    let found = json.deserialize_map(Fields(names)).ok()?;
    json.end().ok()?;
    Some(found)
}

pub fn string(value: &RawValue) -> Option<String> {
    serde_json::from_str(value.get()).ok()
}

pub fn boolean(value: &RawValue) -> Option<bool> {
    match value.get() {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

/// A number, as the double JavaScript would hold.
pub fn number(value: &RawValue) -> Option<f64> {
    let text = value.get();
    // The value is known to be JSON, so only a number starts like this.
    matches!(text.as_bytes().first(), Some(b'-' | b'0'..=b'9')).then(|| text.parse().ok()).flatten()
}

/// Writes one object, keys in the order they are given.
pub struct Object<'o> {
    out: &'o mut String,
    first: bool,
}

impl<'o> Object<'o> {
    pub fn new(out: &'o mut String) -> Object<'o> {
        out.push('{');
        Object { out, first: true }
    }

    /// The place to write this key's value.
    pub fn key(&mut self, name: &str) -> &mut String {
        if !std::mem::take(&mut self.first) {
            self.out.push(',');
        }
        self.out.push('"');
        self.out.push_str(name);
        self.out.push_str("\":");
        self.out
    }

    /// JSON as it is, or a number.
    pub fn raw(&mut self, name: &str, value: impl std::fmt::Display) -> &mut Self {
        let _ = write!(self.key(name), "{value}");
        self
    }

    pub fn id(&mut self, name: &str, id: i64) -> &mut Self {
        self.raw(name, format_args!("\"{id}\""))
    }

    pub fn text(&mut self, name: &str, text: &str) -> &mut Self {
        write_text(self.key(name), text);
        self
    }

    /// `null` for none.
    pub fn maybe<T>(&mut self, name: &str, value: Option<T>, write: impl FnOnce(&mut Self, T)) -> &mut Self {
        match value {
            Some(v) => write(self, v),
            None => _ = self.raw(name, "null"),
        }
        self
    }

    pub fn maybe_text(&mut self, name: &str, text: Option<&str>) -> &mut Self {
        self.maybe(name, text, |o, t| _ = o.text(name, t))
    }

    pub fn maybe_id(&mut self, name: &str, id: Option<i64>) -> &mut Self {
        self.maybe(name, id, |o, id| _ = o.id(name, id))
    }

    /// Bytes written so far.
    pub fn written(&self) -> usize {
        self.out.len()
    }

    pub fn end(self) {
        self.out.push('}');
    }
}

/// A string, escaped as `JSON.stringify` does it.
pub fn write_text(out: &mut String, text: &str) {
    out.push_str(&serde_json::to_string(text).expect("a string"));
}

/// Items with commas in between, in brackets.
pub fn write_list<T>(out: &mut String, items: impl IntoIterator<Item = T>, mut write: impl FnMut(&mut String, T)) {
    out.push('[');
    for (i, item) in items.into_iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        write(out, item);
    }
    out.push(']');
}

/// JSON text from elsewhere (Postgres puts spaces in it) as `JSON.stringify`
/// would write the same value.
pub fn compact(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(first) = rest.chars().next() {
        let len = match first {
            '"' => {
                let mut escaped = false;
                let end = rest[1..].find(|c| {
                    let ends = c == '"' && !escaped;
                    escaped = c == '\\' && !escaped;
                    ends
                });
                end.map_or(rest.len(), |e| e + 2)
            }
            '-' | '0'..='9' => rest.find(|c: char| !matches!(c, '-' | '+' | '.' | 'e' | 'E' | '0'..='9')).unwrap_or(rest.len()),
            _ => first.len_utf8(),
        };
        let (token, after) = rest.split_at(len);
        match first {
            ' ' | '\n' | '\t' | '\r' => {}
            '-' | '0'..='9' => match token.parse::<f64>() {
                Ok(n) => Value::Number(n).write(&mut out),
                Err(_) => out.push_str(token),
            },
            _ => out.push_str(token),
        }
        rest = after;
    }
    out
}

/// A number as JavaScript prints it.
pub fn print_number(n: f64) -> String {
    if n.is_infinite() {
        return if n > 0.0 { "Infinity" } else { "-Infinity" }.to_owned();
    }
    match n.abs() {
        1e21.. => format!("{n:e}").replace('e', "e+"),
        0.0 => "0".to_owned(),
        1e-6.. => n.to_string(),
        _ => format!("{n:e}"),
    }
}

/// Any JSON, as `JSON.parse` gives it.
#[derive(Debug, Clone, PartialEq)]
pub enum Value {
    Null,
    Flag(bool),
    Number(f64),
    Text(String),
    List(Vec<Value>),
    /// Each name once, in the order JavaScript goes through them.
    Object(Vec<(String, Value)>),
}

/// How many lists and objects may be in each other (as in Node: lib/validate.ts).
/// Nothing of ours has more than a handful; without an end the stack would be it.
const DEEPEST: usize = 127;
/// Each takes many times its length once it is read: a request full of empty
/// lists would take hundreds of megabytes. The largest file that a server can be
/// made from has less than half of it.
const MOST_VALUES: usize = 300_000;

impl Value {
    /// Half a surrogate pair becomes U+FFFD, as it does on its way into the
    /// database anyway.
    pub fn parse(text: &str) -> Option<Value> {
        if text.bytes().filter(|b| matches!(b, b',' | b'[' | b'{')).count() > MOST_VALUES {
            return None;
        }
        let mut reader = Reader { text, at: 0 };
        let value = reader.value(DEEPEST)?;
        reader.space();
        (reader.at == text.len()).then_some(value)
    }

    /// As `JSON.stringify` does it.
    pub fn write(&self, out: &mut String) {
        match self {
            Value::Null => out.push_str("null"),
            Value::Flag(flag) => out.push_str(if *flag { "true" } else { "false" }),
            Value::Number(n) if n.is_finite() => out.push_str(&print_number(*n)),
            Value::Number(_) => out.push_str("null"),
            Value::Text(text) => write_text(out, text),
            Value::List(items) => write_list(out, items, |out, item| item.write(out)),
            Value::Object(fields) => {
                out.push('{');
                for (i, (name, value)) in fields.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    write_text(out, name);
                    out.push(':');
                    value.write(out);
                }
                out.push('}');
            }
        }
    }
}

struct Reader<'t> {
    text: &'t str,
    at: usize,
}

impl Reader<'_> {
    fn next(&self) -> Option<u8> {
        self.text.as_bytes().get(self.at).copied()
    }

    fn space(&mut self) {
        while let Some(b' ' | b'\n' | b'\r' | b'\t') = self.next() {
            self.at += 1;
        }
    }

    fn take(&mut self, word: &str) -> Option<()> {
        self.text[self.at..].starts_with(word).then(|| self.at += word.len())
    }

    fn value(&mut self, deepest: usize) -> Option<Value> {
        self.space();
        match self.next()? {
            b'"' => self.string().map(Value::Text),
            b'n' => self.take("null").map(|()| Value::Null),
            b't' => self.take("true").map(|()| Value::Flag(true)),
            b'f' => self.take("false").map(|()| Value::Flag(false)),
            b'[' => {
                let mut items = Vec::new();
                self.items(']', deepest, |reader, deepest| Some(items.push(reader.value(deepest)?)))?;
                Some(Value::List(items))
            }
            b'{' => {
                let mut fields = Vec::new();
                self.items('}', deepest, |reader, deepest| {
                    reader.space();
                    let name = reader.string()?;
                    reader.space();
                    reader.take(":")?;
                    Some(fields.push((name, reader.value(deepest)?)))
                })?;
                Some(Value::Object(as_javascript_keeps(fields)))
            }
            _ => self.number().map(Value::Number),
        }
    }

    /// What stands between brackets, with commas.
    fn items(&mut self, end: char, deepest: usize, mut item: impl FnMut(&mut Self, usize) -> Option<()>) -> Option<()> {
        let deepest = deepest.checked_sub(1)?;
        self.at += 1;
        self.space();
        if self.next()? == end as u8 {
            self.at += 1;
            return Some(());
        }
        loop {
            item(self, deepest)?;
            self.space();
            let sign = self.next()?;
            self.at += 1;
            match sign {
                b',' => {}
                _ => return (sign == end as u8).then_some(()),
            }
        }
    }

    fn string(&mut self) -> Option<String> {
        self.take("\"")?;
        let mut out = String::new();
        loop {
            let rest = &self.text[self.at..];
            let len = rest.find(|c: char| matches!(c, '"' | '\\' | '\0'..='\x1f'))?;
            out.push_str(&rest[..len]);
            self.at += len + 1;
            match rest.as_bytes()[len] {
                b'"' => return Some(out),
                b'\\' => out.push(self.escaped()?),
                _ => return None,
            }
        }
    }

    /// What stands behind a backslash.
    fn escaped(&mut self) -> Option<char> {
        let sign = self.next()?;
        self.at += 1;
        Some(match sign {
            b'"' | b'\\' | b'/' => char::from(sign),
            b'b' => '\x08',
            b'f' => '\x0c',
            b'n' => '\n',
            b'r' => '\r',
            b't' => '\t',
            b'u' => {
                let first = self.hex()?;
                let after = self.at;
                let second = if (0xD800..0xDC00).contains(&first) && self.take("\\u").is_some() { Some(self.hex()?) } else { None };
                match second {
                    Some(low @ 0xDC00..0xE000) => char::from_u32(0x10000 + ((first - 0xD800) << 10) + (low - 0xDC00))?,
                    _ => {
                        self.at = after; // that one is for itself
                        char::from_u32(first).unwrap_or(char::REPLACEMENT_CHARACTER)
                    }
                }
            }
            _ => return None,
        })
    }

    fn hex(&mut self) -> Option<u32> {
        let four = self.text.get(self.at..self.at + 4).filter(|t| t.bytes().all(|b| b.is_ascii_hexdigit()))?;
        self.at += 4;
        u32::from_str_radix(four, 16).ok()
    }

    fn number(&mut self) -> Option<f64> {
        let start = self.at;
        self.take("-");
        match self.next()? {
            b'0' => self.at += 1,
            _ => self.digits()?,
        }
        if self.take(".").is_some() {
            self.digits()?;
        }
        if let Some(b'e' | b'E') = self.next() {
            self.at += 1;
            if let Some(b'+' | b'-') = self.next() {
                self.at += 1;
            }
            self.digits()?;
        }
        self.text[start..self.at].parse().ok()
    }

    fn digits(&mut self) -> Option<()> {
        let start = self.at;
        while self.next().is_some_and(|b| b.is_ascii_digit()) {
            self.at += 1;
        }
        (self.at > start).then_some(())
    }
}

/// The last of a name counts, and stands where the first was. What looks like
/// the place in a list comes before all others, by its number.
fn as_javascript_keeps(all: Vec<(String, Value)>) -> Vec<(String, Value)> {
    let mut places: HashMap<String, usize> = HashMap::with_capacity(all.len());
    let mut kept: Vec<(String, Value)> = Vec::with_capacity(all.len());
    for (name, value) in all {
        match places.entry(name) {
            Entry::Occupied(place) => kept[*place.get()].1 = value,
            Entry::Vacant(place) => {
                kept.push((place.key().clone(), value));
                place.insert(kept.len() - 1);
            }
        }
    }
    let number = |name: &str| name.parse().ok().filter(|n: &u32| *n < u32::MAX && n.to_string() == name);
    kept.sort_by_key(|(name, _)| number(name).unwrap_or(u32::MAX));
    kept
}

struct Fields<'n, const N: usize>([&'n str; N]);

impl<'de, const N: usize> Visitor<'de> for Fields<'_, N> {
    type Value = [Option<&'de RawValue>; N];
    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("an object")
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        let mut found = [None; N];
        while let Some(which) = map.next_key_seed(Which(&self.0))? {
            let value: &'de RawValue = map.next_value()?;
            if let Some(i) = which {
                found[i] = Some(value);
            }
        }
        Ok(found)
    }
}

/// A key, as its place in the list of names.
struct Which<'n>(&'n [&'n str]);

impl<'de> DeserializeSeed<'de> for Which<'_> {
    type Value = Option<usize>;
    fn deserialize<D: serde::Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
        d.deserialize_str(self)
    }
}

impl Visitor<'_> for Which<'_> {
    type Value = Option<usize>;
    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a key")
    }
    fn visit_str<E>(self, key: &str) -> Result<Self::Value, E> {
        Ok(self.0.iter().position(|n| *n == key))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_fields_as_javascript_would() {
        let [a, b, c] = fields(r#" {"x":[[1]],"a":1,"b":"\ud800","a" : 2.5e0 ,"bc":3}"#, ["a", "b", "c"]).unwrap();
        assert_eq!(number(a.unwrap()), Some(2.5));
        assert_eq!(b.unwrap().get(), r#""\ud800""#);
        assert!(string(b.unwrap()).is_none() && c.is_none());
        for bad in ["", "null", "1", "[]", "\"s\"", "{", "{}x", "{\"a\":1,}", "\u{feff}{}", "{\"a\":NaN}", "{}\0"] {
            assert!(fields(bad, ["a"]).is_none(), "{bad:?}");
        }
        let of = |text| fields(text, ["a"]).unwrap()[0].unwrap();
        assert_eq!(number(of(r#"{"a":1e999}"#)), Some(f64::INFINITY));
        assert_eq!(number(of(r#"{"a":-1}"#)), Some(-1.0));
        for not in [r#"{"a":"1"}"#, r#"{"a":null}"#, r#"{"a":true}"#, r#"{"a":[1]}"#] {
            assert_eq!(number(of(not)), None);
        }
        assert_eq!(boolean(of(r#"{"a": false }"#)), Some(false));
        assert_eq!(boolean(of(r#"{"a":"true"}"#)), None);
        let deep = format!("{{\"a\":{}{}}}", "[".repeat(3000), "]".repeat(3000));
        assert!(fields(&deep, ["a"]).is_some());
    }

    /// Texts, what `JSON.stringify(JSON.parse(text))` made of them, and `null`
    /// where it would not (rust/tools/js-vectors.mjs).
    #[test]
    fn reads_and_writes_all_json_as_javascript_does() {
        let vectors: serde_json::Value = serde_json::from_str(include_str!("../tests/vectors/js.json")).unwrap();
        let all = vectors["json"].as_array().unwrap();
        for v in all {
            let written = Value::parse(v[0].as_str().unwrap()).map(|value| {
                let mut out = String::new();
                value.write(&mut out);
                out
            });
            assert_eq!(written.as_deref(), v[1].as_str(), "{}", v[0]);
        }
        assert!(all.len() > 400);
        let deep = |n| format!("{}{}", "[".repeat(n), "]".repeat(n));
        assert!(Value::parse(&deep(DEEPEST)).is_some() && Value::parse(&deep(DEEPEST + 1)).is_none());
        let many = |n| format!("[{}0]", "0,".repeat(n));
        assert!(Value::parse(&many(MOST_VALUES - 1)).is_some() && Value::parse(&many(MOST_VALUES)).is_none());
        assert!(Value::parse(&"[".repeat(1_000_000)).is_none());
    }

    #[test]
    fn writes_what_javascript_would() {
        let mut out = String::new();
        let mut o = Object::new(&mut out);
        o.id("a", 7).text("b", "x\"/\u{1f}\u{2028}é").maybe_text("c", None).maybe_id("d", Some(1)).raw("e", true);
        write_list(o.key("f"), [1, 2], |out, n| out.push_str(&n.to_string()));
        o.end();
        assert_eq!(out, "{\"a\":\"7\",\"b\":\"x\\\"/\\u001f\u{2028}é\",\"c\":null,\"d\":\"1\",\"e\":true,\"f\":[1,2]}");
    }

    #[test]
    fn compacts_what_postgres_writes() {
        for (from, to) in [
            (r#"[{"a b": "x, y: \" \\", "n": 1.50}, null, true]"#, r#"[{"a b":"x, y: \" \\","n":1.5},null,true]"#),
            ("[1.0, -0.0, 12345678901, 1E+2, 0.000001]", "[1,0,12345678901,100,0.000001]"),
            (r#""🐾 é""#, r#""🐾 é""#),
            ("{}", "{}"),
            (r#"[1e400, -1e400]"#, "[null,null]"),
        ] {
            assert_eq!(compact(from), to);
        }
    }
}
