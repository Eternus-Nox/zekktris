//! One JSON object per line, in the shape of the API's log
//! (apps/api/src/lib/log.ts), so one tool reads both.
//!
//! Never logged, at any level: tokens, what an event says, addresses above
//! `debug`, passwords from connection strings. Errors from the database carry
//! values, so only their code is.

use crate::id::Id;
use crate::time::{iso, unix_ms};
use std::io::Write as _;
use std::sync::atomic::{AtomicU8, Ordering};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u8)]
pub enum Level {
    Trace,
    Debug,
    Info,
    Warn,
    Error,
}

impl Level {
    pub fn parse(name: &str) -> Option<Level> {
        Some(match name {
            "trace" => Level::Trace,
            "debug" => Level::Debug,
            "info" => Level::Info,
            "warn" => Level::Warn,
            "error" => Level::Error,
            _ => return None,
        })
    }

    fn name(self) -> &'static str {
        match self {
            Level::Trace => "trace",
            Level::Debug => "debug",
            Level::Info => "info",
            Level::Warn => "warn",
            Level::Error => "error",
        }
    }
}

static LEAST: AtomicU8 = AtomicU8::new(Level::Info as u8);

pub fn set_level(least: Level) {
    LEAST.store(least as u8, Ordering::Relaxed);
}

pub fn enabled(level: Level) -> bool {
    level as u8 >= LEAST.load(Ordering::Relaxed)
}

/// A value in a line. Ids are strings, as everywhere; what there is none of
/// is left out.
pub trait Field {
    fn json(&self) -> Option<String>;
}

macro_rules! numbers {
    ($($t:ty),*) => {$(
        impl Field for $t {
            fn json(&self) -> Option<String> {
                Some(self.to_string())
            }
        }
    )*};
}
numbers!(u16, u32, u64, usize, i32, bool);

impl Field for Id {
    fn json(&self) -> Option<String> {
        Some(format!("\"{}\"", self.0))
    }
}
impl Field for str {
    fn json(&self) -> Option<String> {
        serde_json::to_string(self).ok()
    }
}
impl Field for String {
    fn json(&self) -> Option<String> {
        self.as_str().json()
    }
}
impl<T: Field + ?Sized> Field for &T {
    fn json(&self) -> Option<String> {
        (**self).json()
    }
}
impl<T: Field> Field for Option<T> {
    fn json(&self) -> Option<String> {
        self.as_ref()?.json()
    }
}

pub fn line(level: Level, message: &str, fields: &[(&str, &dyn Field)]) -> String {
    let message = message.json().unwrap_or_default();
    let mut out = format!(r#"{{"ts":"{}","level":"{}","msg":{message}"#, iso(unix_ms() as i64), level.name());
    for (name, value) in fields {
        if let Some(value) = value.json() {
            out.push_str(&format!(",\"{name}\":{value}"));
        }
    }
    out.push_str("}\n");
    out
}

pub fn write(level: Level, line: &str) {
    // Nothing to be done about a log that can't be written.
    let _ = if level >= Level::Warn {
        std::io::stderr().lock().write_all(line.as_bytes())
    } else {
        std::io::stdout().lock().write_all(line.as_bytes())
    };
}

/// `log!(Info, "gateway: identified", userId = Id(user))`
#[macro_export]
macro_rules! log {
    ($level:ident, $message:expr $(, $name:ident = $value:expr)* $(,)?) => {{
        let level = $crate::log::Level::$level;
        if $crate::log::enabled(level) {
            let line = $crate::log::line(level, $message, &[$((stringify!($name), &$value)),*]);
            $crate::log::write(level, &line);
        }
    }};
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_is_one_json_object_whatever_is_in_it() {
        let l = line(
            Level::Warn,
            "a \"b\"",
            &[("userId", &Id(7)), ("n", &3u32), ("err", &"line\nbreak"), ("none", &None::<u64>), ("on", &true)],
        );
        assert_eq!(l.matches('\n').count(), 1);
        let v: serde_json::Value = serde_json::from_str(&l).unwrap();
        assert_eq!(v["msg"], "a \"b\"");
        assert_eq!((&v["userId"], &v["n"], &v["on"]), (&"7".into(), &3.into(), &true.into()));
        assert_eq!(v["err"], "line\nbreak");
        assert!(v.get("none").is_none());
        assert!(l.starts_with("{\"ts\":\"20") && l.contains("Z\",\"level\":\"warn\",\"msg\":"));
    }
}
