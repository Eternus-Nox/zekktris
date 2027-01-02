//! What ops/livekit-guard.sh has found out about the server for calls. It runs on
//! the machine every few minutes, and starts that server anew when it hangs.

use super::{round, written_in};
use std::fs::{self, Metadata};
use std::path::Path;
use zk_core::db::Json;
use zk_core::json::Value;
use zk_core::time::from_iso_zoned;

const LARGEST: u64 = 64 * 1024;
/// Nobody watches over the calls any more.
const SILENT_AFTER_SECONDS: f64 = 900.0;
/// Two clocks are never quite the same.
const AHEAD_AT_MOST_SECONDS: f64 = 300.0;

/// As it was written, and how old that is. `None`: there is no such guard here.
pub fn status(file: &Path, now: f64) -> Option<Json> {
    let about = fs::metadata(file).ok().filter(Metadata::is_file)?;
    let text = if about.len() > LARGEST { String::new() } else { written_in(file)? };
    let (mut said, age) = match Value::parse(&text) {
        Some(Value::Object(said)) => {
            let age = checked_at(&said).map(|at| round((now - at) / 1000.0));
            (said, age)
        }
        // Somebody else has written that.
        _ => (vec![("unreadable".into(), Value::Flag(true))], None),
    };
    let is_silent = age.is_none_or(|age| age > SILENT_AFTER_SECONDS || age < -AHEAD_AT_MOST_SECONDS);
    set(&mut said, "ageSec", age.map_or(Value::Null, |age| Value::Number(age.max(0.0))));
    set(&mut said, "stale", Value::Flag(is_silent));
    Some(Json::from(&Value::Object(said)))
}

/// In milliseconds. It says so twice, in seconds and in words.
fn checked_at(said: &[(String, Value)]) -> Option<f64> {
    let given = |name: &str| said.iter().find(|(key, _)| key == name).map(|(_, value)| value);
    match (given("checkedAtEpoch"), given("checkedAt")) {
        (Some(Value::Number(seconds)), _) if seconds.is_finite() => Some(seconds * 1000.0),
        (_, Some(Value::Text(at))) => from_iso_zoned(at).map(|ms| ms as f64),
        _ => None,
    }
}

fn set(said: &mut Vec<(String, Value)>, name: &str, value: Value) {
    match said.iter_mut().find(|(key, _)| key == name) {
        Some(given) => given.1 = value,
        None => said.push((name.into(), value)),
    }
}
