//! One request, as a route sees it.

use crate::app::App;
use crate::download::Download;
use crate::pictures::Picture;
use crate::refusal::{Refusal, bad_request, internal, too_large, too_often};
use crate::routes::Names;
use crate::rules::Fields;
use crate::signin::SignIn;
use crate::upload::{Incomplete, Upload, all_of};
use hyper::http::request::Parts;
use hyper::{HeaderMap, Method, StatusCode};
use serde::{Serialize, Serializer};
use std::ops::Deref;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::sync::OwnedSemaphorePermit;
use tokio::time::timeout;
use zk_core::id::Id;
use zk_core::js;
use zk_core::json::Value;

/// As much as Node reads (apps/api/src/server.ts), but for forms with files.
pub const LARGEST_BODY: u64 = 8 * 1024 * 1024;
/// For all of a body to arrive.
const PATIENCE: Duration = Duration::from_secs(300);
/// So many changes of one person are worked on at a time. Each may hold a body
/// of that size, and one of the few places for transactions: whoever sends a
/// thousand at once is to wait for themself, and nobody else for them.
pub const MOST_CHANGES: usize = 4;
const UNTIL_NEXT: Duration = Duration::from_secs(5);

pub type Answer = Result<Reply, Refusal>;

#[derive(Default)]
pub struct Reply {
    pub status: StatusCode,
    /// JSON, or nothing.
    pub body: String,
    /// The seconds until it makes sense to ask again.
    pub wait: Option<u64>,
    /// Instead of the body.
    pub file: Option<Download>,
    /// One from elsewhere, instead of the body.
    pub picture: Option<Picture>,
    /// It is the same for everybody, and whoever hands it on may keep it for so
    /// many seconds.
    pub kept: Option<u32>,
}

impl From<Refusal> for Reply {
    fn from(refusal: Refusal) -> Reply {
        Reply { status: refusal.status, body: refusal.body(), wait: refusal.wait, ..Reply::default() }
    }
}

pub fn ok(value: &impl Serialize) -> Answer {
    let body = serde_json::to_string(value).map_err(internal)?;
    Ok(Reply { body, ..Reply::default() })
}

/// There is nothing to tell but that it was done.
pub fn just_ok() -> Answer {
    ok_with("ok", &true)
}

/// Something new, and how it looks.
pub fn created(value: &impl Serialize) -> Answer {
    Ok(Reply { status: StatusCode::CREATED, ..ok(value)? })
}

pub fn nothing() -> Answer {
    Ok(Reply { status: StatusCode::NO_CONTENT, ..Reply::default() })
}

/// With a single thing in it: `{"name": value}`.
pub fn ok_with(name: &'static str, value: &impl Serialize) -> Answer {
    ok(&With(name, value))
}

pub struct With<'a, T>(pub &'static str, pub &'a T);

impl<T: Serialize> Serialize for With<'_, T> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_map([(self.0, self.1)])
    }
}

pub struct Cx {
    app: Arc<App>,
    pub head: Parts,
    /// `None` while somebody reads it, and afterwards if it can't be had again.
    body: Mutex<Option<Upload>>,
    names: Names,
    /// Who asks, once that is known.
    pub signed_in: OnceLock<SignIn>,
    turn: Mutex<Option<OwnedSemaphorePermit>>,
    cookie: Mutex<Option<String>>,
}

impl Deref for Cx {
    type Target = App;
    fn deref(&self) -> &App {
        &self.app
    }
}

impl Cx {
    pub fn new(app: Arc<App>, head: Parts, names: Names, body: Upload) -> Cx {
        Cx { app, head, body: Mutex::new(Some(body)), names, signed_in: OnceLock::new(), turn: Mutex::default(), cookie: Mutex::default() }
    }

    /// For whoever asks to keep, whatever the answer will be.
    pub fn set_cookie(&self, cookie: String) {
        *self.cookie.lock().expect("never poisoned") = Some(cookie);
    }

    pub fn cookie(&self) -> Option<String> {
        self.cookie.lock().expect("never poisoned").clone()
    }

    /// Until whoever asks has no more than so many changes under way. Whether
    /// they had to wait.
    pub async fn wait_for_turn(&self) -> Result<bool, Refusal> {
        let Some(me) = self.signed_in.get().filter(|_| self.head.method != Method::GET) else { return Ok(false) };
        let (turn, waited) = match self.changes.now(me.who) {
            Some(turn) => (turn, false),
            None => (timeout(UNTIL_NEXT, self.changes.next(me.who)).await.map_err(|_| too_often(UNTIL_NEXT))?, true),
        };
        *self.turn.lock().expect("never poisoned") = Some(turn);
        Ok(waited)
    }

    /// For something that has turns of its own.
    pub fn give_up_turn(&self) {
        self.turn.lock().expect("never poisoned").take();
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
        Fields::written(self.names.iter().map(|(name, value)| ((*name).to_owned(), value.clone())).collect())
    }

    /// The only id in the path.
    pub fn path_id(&self, name: &'static str) -> Result<Id, Refusal> {
        let mut path = self.path();
        let id = path.id(name);
        path.done().map(|()| id)
    }

    pub fn query(&self) -> Fields {
        Fields::written(self.head.uri.query().map(js::query).unwrap_or_default())
    }

    /// The JSON object that came with the request. In the way of Hono, on which
    /// Node is built: what isn't said to be JSON counts as an empty one.
    pub async fn body(&self) -> Result<Fields, Refusal> {
        if !is_json(&content_type(&self.head.headers))? {
            return Ok(Fields::new(Vec::new()));
        }
        Fields::of(self.json().await?)
    }

    /// Whatever it is said to be, and one that is broken counts as an empty one.
    pub async fn body_of_any_kind(&self) -> Result<Fields, Refusal> {
        match self.json().await {
            Ok(value) => Fields::of(value),
            Err(why) if why.status == StatusCode::PAYLOAD_TOO_LARGE => Err(why),
            _ => Ok(Fields::new(Vec::new())),
        }
    }

    /// For a route that got none from older apps: whatever isn't an object
    /// counts as an empty one.
    pub async fn body_or_none(&self) -> Result<Fields, Refusal> {
        match self.json().await {
            Ok(Value::Object(values)) => Ok(Fields::new(values)),
            Err(why) if why.status == StatusCode::PAYLOAD_TOO_LARGE => Err(why),
            _ => Ok(Fields::new(Vec::new())),
        }
    }

    /// There is one only the first time.
    pub fn take_body(&self) -> Upload {
        self.whole_body().unwrap_or_else(Upload::none)
    }

    /// All of what was sent, for somebody else to look at.
    pub fn whole_body(&self) -> Option<Upload> {
        self.body.lock().expect("never poisoned").take()
    }

    async fn json(&self) -> Result<Value, Refusal> {
        let malformed = || bad_request("Malformed JSON in request body");
        let bytes = match timeout(PATIENCE, all_of(self.take_body(), LARGEST_BODY as usize)).await {
            Ok(Ok(bytes)) => bytes,
            Ok(Err(Incomplete::TooLong)) => return Err(too_large()),
            _ => return Err(malformed()),
        };
        *self.body.lock().expect("never poisoned") = Some(Upload::read(bytes.clone()));
        let text = String::from_utf8_lossy(&bytes);
        Value::parse(text.strip_prefix('\u{FEFF}').unwrap_or(&text)).ok_or_else(malformed)
    }
}

#[cfg(any(test, feature = "for-tests"))]
impl Cx {
    /// With these in its path and some JSON for a body.
    pub fn for_tests(app: &Arc<App>, names: Names, body: &'static str) -> Cx {
        let head = hyper::Request::post("/").header("content-type", "application/json").body(()).expect("nothing odd in it").into_parts().0;
        Cx::new(app.clone(), head, names, Upload::read(body.into()))
    }
}

pub fn content_type(headers: &HeaderMap) -> String {
    header(headers, "content-type").unwrap_or_default()
}

/// As Node reads one: each byte a character, and a comma between two of them.
pub fn header(headers: &HeaderMap, name: &str) -> Option<String> {
    let lines = headers.get_all(name).iter().map(|v| v.as_bytes().iter().map(|b| char::from(*b)).collect());
    Some(lines.collect::<Vec<String>>()).filter(|lines| !lines.is_empty()).map(|lines| lines.join(", "))
}

/// `application/json` and `application/…+json`, whatever is behind a semicolon.
fn is_json(kind: &str) -> Result<bool, Refusal> {
    let mut quoted = false;
    let mut escaped = false;
    for c in kind.chars() {
        match c {
            _ if escaped => escaped = false,
            '\\' if quoted => escaped = true,
            '"' => quoted = !quoted,
            ',' if !quoted => return Err(bad_request("Invalid Content-Type")),
            _ => {}
        }
    }
    let kind = js::trim(kind.split(';').next().unwrap_or_default()).to_lowercase();
    let Some(kind) = kind.strip_prefix("application/") else { return Ok(false) };
    let special = |s: &str| s.strip_suffix('+').is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b)));
    Ok(kind == "json" || kind.strip_suffix("json").is_some_and(special))
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::header::{CONTENT_TYPE, HeaderValue};

    /// As Hono's validator does it, asked with these.
    #[test]
    fn knows_what_is_said_to_be_json() {
        for kind in [
            "application/json", "application/json; charset=utf-8", " Application/JSON ;", "application/problem+json", "application/a.b-c_1+json", "application/json;a=\"x,y\"",
            "application/json;a=\"\\\",\"",
        ] {
            assert!(is_json(kind).is_ok_and(|is| is), "{kind}");
        }
        for kind in ["", "text/plain", "application/jsonp", "application/+json", "application/x json", "application/a/b+json", "text/json", "json", "multipart/form-data; boundary=json", "application/é+json"] {
            assert!(is_json(kind).is_ok_and(|is| !is), "{kind}");
        }
        let mut headers = HeaderMap::new();
        for kind in [&b"application/json"[..], b"text/plain; a=\xe9"] {
            headers.append(CONTENT_TYPE, HeaderValue::from_bytes(kind).unwrap());
        }
        assert_eq!(content_type(&headers), "application/json, text/plain; a=é");
        for kind in ["application/json, application/json", "text/plain,", "application/json;a=\"x\",b"] {
            assert!(is_json(kind).is_err(), "{kind}");
        }
    }
}
