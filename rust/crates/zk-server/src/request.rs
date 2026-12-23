//! One request, as a route sees it.

use crate::app::App;
use crate::refusal::{Issue, Refusal, internal, validation};
use hyper::http::request::Parts;
use serde::{Serialize, Serializer};
use std::ops::{Deref, RangeInclusive};
use std::sync::{Arc, OnceLock};
use zk_core::id::Id;
use zk_core::js;

/// JSON.
pub type Answer = Result<String, Refusal>;

pub fn ok(value: &impl Serialize) -> Answer {
    serde_json::to_string(value).map_err(internal)
}

/// With a single thing in it: `{"name": value}`.
pub fn ok_with(name: &'static str, value: &impl Serialize) -> Answer {
    struct With<'a, T>(&'static str, &'a T);
    impl<T: Serialize> Serialize for With<'_, T> {
        fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
            s.collect_map([(self.0, self.1)])
        }
    }
    ok(&With(name, value))
}

pub struct Cx {
    app: Arc<App>,
    pub head: Parts,
    /// What stands in the path where the route has a `:name`.
    names: Vec<(&'static str, String)>,
    /// Who asks, once that is known.
    pub signed_in: OnceLock<Id>,
}

impl Deref for Cx {
    type Target = App;
    fn deref(&self) -> &App {
        &self.app
    }
}

impl Cx {
    pub fn new(app: Arc<App>, head: Parts, names: Vec<(&'static str, String)>) -> Cx {
        Cx { app, head, names, signed_in: OnceLock::new() }
    }

    /// For work that goes on after the answer.
    pub fn app(&self) -> Arc<App> {
        self.app.clone()
    }

    /// The id of the request, in our log and Node's.
    pub fn id(&self) -> &str {
        self.head.headers.get("x-request-id").and_then(|v| v.to_str().ok()).unwrap_or_default()
    }

    pub fn path(&self) -> Fields {
        Fields::new(self.names.iter().map(|(name, value)| ((*name).to_owned(), value.clone())).collect())
    }

    /// The only id in the path.
    pub fn path_id(&self, name: &'static str) -> Result<Id, Refusal> {
        let mut path = self.path();
        let id = path.id(name);
        path.done().map(|()| id)
    }

    pub fn query(&self) -> Fields {
        Fields::new(self.head.uri.query().map(js::query).unwrap_or_default())
    }
}

/// Values that came with a request. Each getter notes what is wrong and goes
/// on; `done` refuses with all of it, in the words of zod, which Node uses.
pub struct Fields {
    values: Vec<(String, String)>,
    issues: Vec<Issue>,
    /// Something isn't even of the right kind. Then zod doesn't look at how
    /// the values go together.
    of_another_kind: bool,
}

impl Fields {
    fn new(values: Vec<(String, String)>) -> Fields {
        Fields { values, issues: Vec::new(), of_another_kind: false }
    }

    /// What was given under a name; more than one if it was given twice.
    fn given(&self, name: &str) -> Vec<&str> {
        self.values.iter().filter(|(n, _)| n == name).map(|(_, v)| v.as_str()).collect()
    }

    fn note(&mut self, name: &'static str, code: &'static str, message: String) {
        self.of_another_kind |= code == "invalid_type";
        self.issues.push(Issue { path: vec![name], message, code });
    }

    /// 0 if it isn't one: `done` refuses then.
    pub fn id(&mut self, name: &'static str) -> Id {
        self.maybe_id(name).unwrap_or(Id(0))
    }

    pub fn maybe_id(&mut self, name: &'static str) -> Option<Id> {
        let id = match self.given(name)[..] {
            [] => return None,
            [one] => Id::parse(one).ok_or(("custom", "Invalid snowflake id")),
            _ => Err(("invalid_type", "Invalid input: expected string, received array")),
        };
        Some(id.unwrap_or_else(|(code, message)| {
            self.note(name, code, message.into());
            Id(0)
        }))
    }

    /// Empty if there is none: `done` refuses then.
    pub fn text(&mut self, name: &'static str, length: RangeInclusive<usize>) -> String {
        self.maybe_text(name, length).unwrap_or_else(|| {
            self.note(name, "invalid_type", "Invalid input: expected string, received undefined".into());
            String::new()
        })
    }

    /// The length is in characters, as zod and Postgres count them.
    pub fn maybe_text(&mut self, name: &'static str, length: RangeInclusive<usize>) -> Option<String> {
        let text = match self.given(name)[..] {
            [] => return None,
            [one] => one.to_owned(),
            _ => {
                self.note(name, "invalid_type", "Invalid input: expected string, received array".into());
                return Some(String::new());
            }
        };
        let characters = text.chars().count();
        if characters < *length.start() {
            self.note(name, "too_small", format!("Too small: expected string to have >={} characters", length.start()));
        } else if characters > *length.end() {
            self.note(name, "too_big", format!("Too big: expected string to have <={} characters", length.end()));
        }
        Some(text)
    }

    /// What `read` makes of a text.
    pub fn maybe_as<T>(&mut self, name: &'static str, length: RangeInclusive<usize>, read: impl Fn(&str) -> Option<T>, otherwise: &str) -> Option<T> {
        let text = self.maybe_text(name, length)?;
        let read = read(&text);
        if read.is_none() && self.given(name).len() == 1 {
            self.note(name, "custom", otherwise.into());
        }
        read
    }

    pub fn maybe_one_of(&mut self, name: &'static str, options: &[&'static str]) -> Option<&'static str> {
        let given = self.given(name);
        let one = match given[..] {
            [] => return None,
            [one] => options.iter().find(|o| **o == one).copied(),
            _ => None,
        };
        if one.is_none() {
            self.note(name, "invalid_value", format!("Invalid option: expected one of \"{}\"", options.join("\"|\"")));
        }
        one
    }

    /// `true` or `false`, and nothing else.
    pub fn maybe_flag(&mut self, name: &'static str) -> Option<bool> {
        match self.given(name)[..] {
            [] => None,
            ["true"] => Some(true),
            ["false"] => Some(false),
            _ => {
                self.note(name, "invalid_union", "Invalid input".into());
                None
            }
        }
    }

    /// A whole number, written in any way JavaScript takes for one. Up to
    /// `i64::MAX`: there is no limit of ours.
    pub fn maybe_number(&mut self, name: &'static str, within: RangeInclusive<i64>) -> Option<i64> {
        const LARGEST: f64 = 9_007_199_254_740_991.0;
        let n = match self.given(name)[..] {
            [] => return None,
            [one] => js::number(one),
            _ => f64::NAN,
        };
        let (least, most) = (*within.start() as f64, if *within.end() == i64::MAX { f64::INFINITY } else { *within.end() as f64 });
        if !n.is_finite() {
            let what = zk_core::json::print_number(n);
            self.note(name, "invalid_type", format!("Invalid input: expected number, received {what}"));
        } else if n.fract() != 0.0 {
            self.note(name, "invalid_type", "Invalid input: expected int, received number".into());
        } else {
            for (kind, least, most) in [("int", -LARGEST, LARGEST), ("number", least, most)] {
                if n < least {
                    self.note(name, "too_small", format!("Too small: expected {kind} to be >={least}"));
                } else if n > most {
                    self.note(name, "too_big", format!("Too big: expected {kind} to be <={most}"));
                }
            }
        }
        Some(n as i64)
    }

    /// The values are fine one by one, but not together.
    pub fn refuse(&mut self, message: &str) {
        if !self.of_another_kind {
            self.issues.push(Issue { path: Vec::new(), message: message.into(), code: "custom" });
        }
    }

    pub fn done(self) -> Result<(), Refusal> {
        if self.issues.is_empty() { Ok(()) } else { Err(validation(&self.issues)) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The query of the message list. The right side is what zod said.
    #[test]
    fn refuses_in_the_words_of_zod() {
        let number = |message: &str, code: &str| format!(r#"{{"path":["limit"],"message":"{message}","code":"{code}"}}"#);
        let around = |message: &str, code: &str| format!(r#"{{"path":["around"],"message":"{message}","code":"{code}"}}"#);
        let too_small = number("Too small: expected number to be >=1", "too_small");
        let too_big = number("Too big: expected number to be <=100", "too_big");
        let not_an_id = around("Invalid snowflake id", "custom");
        let together = r#"{"path":[],"message":"around is mutually exclusive with before/after","code":"custom"}"#.to_owned();
        for (query, issues) in [
            ("", vec![]),
            ("limit=0x10&before=1&after=00000000000000000001", vec![]),
            ("limit=+5&around=9223372036854775807", vec![]),
            ("limit=", vec![&too_small]),
            ("limit=-0", vec![&too_small]),
            ("limit=101", vec![&too_big]),
            ("limit=abc", vec![&number("Invalid input: expected number, received NaN", "invalid_type")]),
            ("limit=1&limit=2", vec![&number("Invalid input: expected number, received NaN", "invalid_type")]),
            ("limit=-1e400", vec![&number("Invalid input: expected number, received -Infinity", "invalid_type")]),
            ("limit=5.5", vec![&number("Invalid input: expected int, received number", "invalid_type")]),
            ("limit=1e21", vec![&number("Too big: expected int to be <=9007199254740991", "too_big"), &too_big]),
            ("limit=-1e21", vec![&number("Too small: expected int to be >=-9007199254740991", "too_small"), &too_small]),
            ("around=9223372036854775808", vec![&not_an_id]),
            ("around=000000000000000000001", vec![&not_an_id]),
            ("around=", vec![&not_an_id]),
            ("around=1&before=2", vec![&together]),
            ("limit=101&around=x&before=1", vec![&not_an_id, &too_big, &together]),
            ("limit=abc&around=x&before=1", vec![&not_an_id, &number("Invalid input: expected number, received NaN", "invalid_type")]),
            ("around=1&around=2&before=1", vec![&around("Invalid input: expected string, received array", "invalid_type")]),
        ] {
            let mut fields = Fields::new(js::query(query));
            let [before, after, around] = ["before", "after", "around"].map(|name| fields.maybe_id(name));
            fields.maybe_number("limit", 1..=100);
            if around.is_some() && (before.is_some() || after.is_some()) {
                fields.refuse("around is mutually exclusive with before/after");
            }
            let issues: Vec<&str> = issues.into_iter().map(String::as_str).collect();
            assert_eq!(refused_for(fields), issues.join(","), "{query}");
        }
    }

    /// What `done` finds wrong.
    fn refused_for(fields: Fields) -> String {
        let body = fields.done().err().map_or(String::new(), |r| r.body());
        let issues = body.split_once(r#""details":{"issues":["#).and_then(|(_, rest)| rest.strip_suffix("]}}}"));
        assert_eq!(issues.is_none(), body.is_empty(), "{body}");
        issues.unwrap_or_default().to_owned()
    }

    /// The right side is what zod said.
    #[test]
    fn takes_texts_and_choices_as_zod_does() {
        let long = |c: &str, n: usize| format!("q={}", c.repeat(n));
        let issue = |message: &str, code: &str| format!(r#"{{"path":["q"],"message":"{message}","code":"{code}"}}"#);
        let list = "Invalid input: expected string, received array";
        for (query, expected) in [
            ("".into(), issue("Invalid input: expected string, received undefined", "invalid_type")),
            ("q=".into(), issue("Too small: expected string to have >=1 characters", "too_small")),
            (long("x", 200), String::new()),
            (long("🌷", 200), String::new()),
            (long("x", 201), issue("Too big: expected string to have <=200 characters", "too_big")),
            ("q=a&q=b".into(), issue(list, "invalid_type")),
        ] {
            let mut fields = Fields::new(js::query(&query));
            fields.text("q", 1..=200);
            assert_eq!(refused_for(fields), expected, "{query}");
        }
        let not_one = issue(r#"Invalid option: expected one of \"open\"|\"all\""#, "invalid_value");
        for (query, one, expected) in [("", None, ""), ("q=open", Some("open"), ""), ("q=", None, &not_one), ("q=open&q=all", None, &not_one)] {
            let mut fields = Fields::new(js::query(query));
            assert_eq!(fields.maybe_one_of("q", &["open", "all"]), one);
            assert_eq!(refused_for(fields), expected, "{query}");
        }
        let neither = issue("Invalid input", "invalid_union");
        for (query, flag, expected) in [("", None, ""), ("q=true", Some(true), ""), ("q=false", Some(false), ""), ("q=1", None, &neither), ("q=true&q=true", None, &neither)] {
            let mut fields = Fields::new(js::query(query));
            assert_eq!(fields.maybe_flag("q"), flag);
            assert_eq!(refused_for(fields), expected, "{query}");
        }
    }
}
