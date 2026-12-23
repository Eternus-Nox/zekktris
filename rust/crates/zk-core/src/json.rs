//! JSON, read and written the way JavaScript does.
//!
//! What clients send is parsed by hand rather than into structs, so that it is
//! accepted and refused exactly as `JSON.parse` followed by a look at the
//! fields would: keys in any order, unknown ones ignored, the last of a
//! repeated key counts, and a field nobody looks at may hold anything. What
//! goes out is written key by key, in the order the API has always had.

use serde::de::{DeserializeSeed, Deserializer as _, MapAccess, Visitor};
use serde_json::value::RawValue;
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

/// JSON text from Postgres (which puts spaces in it) as `JSON.stringify`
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
            '-' | '0'..='9' => out.push_str(&token.parse().map_or_else(|_| token.to_owned(), print_number)),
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
        ] {
            assert_eq!(compact(from), to);
        }
    }
}
