//! What a client asks for in a frame.

use zk_core::json::{self, boolean, number, string};
use zk_core::status::Activity;
use serde_json::value::RawValue;

#[derive(Debug, PartialEq)]
pub enum Request {
    /// With the number of the last event the client has, if it says.
    Heartbeat { seen: Option<u64> },
    Identify(Identify),
    /// `None`: something it needs is missing.
    Resume(Option<Resume>),
    /// What is done with the device. `None`: it said something else.
    Activity(Option<Activity>),
}

/// A field that is missing or of another type is `None`.
#[derive(Debug, PartialEq)]
pub struct Identify {
    pub token: Option<String>,
    pub activity: Option<Activity>,
    /// "web", "ios" or "android" from today's apps.
    pub device: Option<String>,
}

#[derive(Debug, PartialEq)]
pub struct Resume {
    pub token: String,
    /// The name READY gave the session.
    pub session: String,
    /// The number of the last event the client has.
    pub seen: u64,
    pub activity: Option<Activity>,
}

/// Read a frame. On refusal, what to say as the connection closes (4000).
pub fn parse(data: &[u8]) -> Result<Request, String> {
    // Only binary messages can hold bytes that aren't UTF-8 by now.
    let text = String::from_utf8_lossy(data);
    let malformed = || "malformed frame".to_owned();
    let [op, d] = json::fields(&text, ["op", "d"]).ok_or_else(malformed)?;
    let op = op.and_then(number).ok_or_else(malformed)?;
    Ok(match op {
        1.0 => Request::Heartbeat { seen: inside(d, "seq").and_then(number).and_then(seen) },
        2.0 => {
            let device = inside(d, "properties").and_then(|p| inside(Some(p), "device"));
            Request::Identify(Identify {
                token: inside(d, "token").and_then(string).filter(|t| !t.is_empty()),
                activity: activity(inside(d, "presence")),
                device: device.and_then(string),
            })
        }
        3.0 => Request::Activity(activity(d)),
        4.0 => {
            let token = inside(d, "token").and_then(string).filter(|t| !t.is_empty());
            let session = inside(d, "session_id").and_then(string);
            let seq = inside(d, "seq").and_then(number);
            Request::Resume(match (token, session, seq) {
                (Some(token), Some(session), Some(seq)) => {
                    // A number that can't have come from here is one too high.
                    let seen = seen(seq).unwrap_or(u64::MAX);
                    Some(Resume { token, session, seen, activity: activity(inside(d, "presence")) })
                }
                _ => None,
            })
        }
        other => return Err(format!("unsupported op {}", json::print_number(other))),
    })
}

fn inside<'a>(object: Option<&'a RawValue>, name: &str) -> Option<&'a RawValue> {
    json::fields(object?.get(), [name])?[0]
}

/// Counts only as an object with a boolean `active`. Apps from before January
/// 2027 don't say `away`: what they call not active is mostly a phone in a
/// pocket.
fn activity(d: Option<&RawValue>) -> Option<Activity> {
    let says = |name| inside(d, name).and_then(boolean);
    Some(match says("active")? {
        true => Activity::InUse,
        false if says("away") == Some(true) => Activity::Away,
        false => Activity::Absent,
    })
}

/// A sequence number. Fractions are cut, as no event lies between two.
fn seen(n: f64) -> Option<u64> {
    (0.0..9_007_199_254_740_992.0).contains(&n).then_some(n as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok(text: &str) -> Request {
        parse(text.as_bytes()).unwrap()
    }

    #[test]
    fn reads_what_the_apps_send() {
        assert_eq!(ok(r#"{"op":1,"d":{"seq":12}}"#), Request::Heartbeat { seen: Some(12) });
        for unsaid in [r#"{"op":1}"#, r#"{"op":1,"d":{"seq":null}}"#, r#"{"op":1,"d":{"seq":-1}}"#, r#"{"op":1,"d":7}"#] {
            assert_eq!(ok(unsaid), Request::Heartbeat { seen: None });
        }
        assert_eq!(
            ok(r#"{"d":{"token":"a.b.c","properties":{"os":"mac","browser":"chrome","device":"web"},"presence":{"active":false}},"op":2}"#),
            Request::Identify(Identify { token: Some("a.b.c".into()), activity: Some(Activity::Absent), device: Some("web".into()) })
        );
        assert_eq!(
            ok(r#"{"op":4,"d":{"token":"t","session_id":"s","seq":8,"presence":{"active":true}}}"#),
            Request::Resume(Some(Resume { token: "t".into(), session: "s".into(), seen: 8, activity: Some(Activity::InUse) }))
        );
        for (d, activity) in [
            (r#"{"active":true}"#, Some(Activity::InUse)),
            (r#"{"active":true,"away":true}"#, Some(Activity::InUse)),
            (r#"{"active":false,"away":true}"#, Some(Activity::Away)),
            (r#"{"active":false,"away":false}"#, Some(Activity::Absent)),
            (r#"{"active":false,"away":1}"#, Some(Activity::Absent)),
            (r#"{"active":false}"#, Some(Activity::Absent)),
            (r#"{"away":true}"#, None),
        ] {
            assert_eq!(ok(&format!(r#"{{"op":3,"d":{d}}}"#)), Request::Activity(activity), "{d}");
        }
    }

    #[test]
    fn a_presence_of_another_shape_is_none() {
        for p in ["null", "1", "\"x\"", "[true]", "{}", r#"{"active":1}"#, r#"{"active":"true"}"#] {
            let Request::Identify(i) = ok(&format!(r#"{{"op":2,"d":{{"token":"t","presence":{p}}}}}"#)) else { panic!() };
            assert_eq!((i.token.as_deref(), i.activity), (Some("t"), None), "{p}");
        }
    }

    #[test]
    fn a_resume_needs_all_three() {
        for d in [
            "null",
            r#"{"token":"t","session_id":"s"}"#,
            r#"{"token":"t","session_id":"s","seq":"1"}"#,
            r#"{"token":"","session_id":"s","seq":1}"#,
            r#"{"token":"t","session_id":5,"seq":1}"#,
        ] {
            assert_eq!(ok(&format!(r#"{{"op":4,"d":{d}}}"#)), Request::Resume(None), "{d}");
        }
        for (seq, want) in [("1.5", 1), ("0", 0), ("-1", u64::MAX), ("1e300", u64::MAX), ("1e999", u64::MAX)] {
            let asked = ok(&format!(r#"{{"op":4,"d":{{"token":"t","session_id":"s","seq":{seq}}}}}"#));
            assert!(matches!(asked, Request::Resume(Some(r)) if r.seen == want), "{seq}");
        }
    }

    #[test]
    fn refusals_say_what_the_node_gateway_said() {
        for bad in ["", "x", "null", "1", "\"s\"", "[]", "{}", r#"{"op":"1"}"#, r#"{"op":null}"#, r#"{"op":1"#] {
            assert_eq!(parse(bad.as_bytes()), Err("malformed frame".into()), "{bad}");
        }
        for (op, said) in [
            ("0", "0"),
            ("5", "5"),
            ("-1", "-1"),
            ("1.5", "1.5"),
            ("1e21", "1e+21"),
            ("123456789012", "123456789012"),
            ("1e-7", "1e-7"),
            ("0.001", "0.001"),
            ("1e999", "Infinity"),
        ] {
            assert_eq!(parse(format!("{{\"op\":{op}}}").as_bytes()), Err(format!("unsupported op {said}")));
        }
    }

    #[test]
    fn a_binary_message_may_hold_bytes_that_are_not_utf8() {
        assert_eq!(parse(b"{\"op\":1,\"d\":\"\xff\"}"), Ok(Request::Heartbeat { seen: None }));
    }
}
