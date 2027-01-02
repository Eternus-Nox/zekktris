//! One request, as a route sees it.

use crate::app::App;
use crate::device::Device;
use crate::download::{Download, Pieces};
use crate::pictures::Picture;
use crate::refusal::{Refusal, bad_request, internal, too_large, too_often};
use crate::routes::Names;
use crate::rules::Fields;
use crate::signin::Caller;
use crate::upload::{Incomplete, Upload, all_while};
use bytes::Bytes;
use hyper::http::request::Parts;
use hyper::{HeaderMap, StatusCode};
use serde::{Serialize, Serializer};
use std::ops::Deref;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::{OwnedSemaphorePermit, SemaphorePermit};
use tokio::time::timeout;
use zk_core::id::Id;
use zk_core::js;
use zk_core::json::Value;

/// As much as Node reads (apps/api/src/server.ts), but for forms with files.
pub const LARGEST_BODY: u64 = 8 * 1024 * 1024;
/// All servers in one file, with their pictures.
pub const LARGEST_BACKUP: u64 = 100 * 1024 * 1024;
/// For all of a body to arrive.
const PATIENCE: Duration = Duration::from_secs(300);
/// The same for a backup. As long as Node waits for anything.
const MORE_PATIENCE: Duration = Duration::from_secs(900);
/// So many changes of one person are worked on at a time. Each may hold a body
/// of that size, and one of the few places for transactions: whoever sends a
/// thousand at once is to wait for themself, and nobody else for them.
pub const MOST_CHANGES: usize = 4;
/// The same for what they want to read: an app asks for a lot at its start, but
/// each answer may be large, and all reading shares a few connections.
pub const MOST_READS: usize = 8;
pub(crate) const UNTIL_NEXT: Duration = Duration::from_secs(5);
/// Each of those questions takes a second when Redis is there and says nothing. An
/// app at its start is slow then, and has to get its answers all the same.
pub(crate) const UNTIL_NEXT_READ: Duration = Duration::from_secs(15);
/// Whoever isn't known has little to say, and there is nobody to count what they
/// say at once for. What turns out to be longer, as a webhook's may be, is taken in
/// only so many at a time from all of them, and nobody can have all of those.
const LITTLE: usize = 64 * 1024;
pub const MOST_FROM_STRANGERS: usize = 32;
pub const MOST_FROM_ONE_ADDRESS: usize = 8;
/// Most requests are here in full before that.
const A_MOMENT: Duration = Duration::from_secs(1);

pub type Answer = Result<Reply, Refusal>;

#[derive(Default)]
pub struct Reply {
    pub status: StatusCode,
    /// JSON, or nothing.
    pub body: String,
    /// What the body is instead.
    pub kind: Option<&'static str>,
    /// JSON that is made while it goes out, instead of the body.
    pub made: Option<Pieces>,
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

/// It can't be done just now, and this is what there is to say about it.
pub fn not_now(value: &impl Serialize) -> Answer {
    Ok(Reply { status: StatusCode::SERVICE_UNAVAILABLE, ..ok(value)? })
}

/// For a program that doesn't read JSON.
pub fn text(status: u16, kind: &'static str, body: impl Into<String>) -> Answer {
    let status = StatusCode::from_u16(status).map_err(internal)?;
    Ok(Reply { status, body: body.into(), kind: Some(kind), ..Reply::default() })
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
    began: Instant,
    pub head: Parts,
    /// `None` while somebody reads it, and afterwards if it can't be had again.
    body: Mutex<Option<Upload>>,
    names: Names,
    /// Who asks, once that is known.
    pub caller: OnceLock<Caller>,
    turn: Mutex<Option<OwnedSemaphorePermit>>,
    waited: AtomicBool,
    cookie: Mutex<Option<String>>,
    /// Whether the answer to something that only reads is ours or Node's.
    ours: OnceLock<bool>,
}

impl Deref for Cx {
    type Target = App;
    fn deref(&self) -> &App {
        &self.app
    }
}

impl Cx {
    pub fn new(app: Arc<App>, head: Parts, names: Names, body: Upload) -> Cx {
        Cx {
            app,
            began: Instant::now(),
            head,
            body: Mutex::new(Some(body)),
            names,
            caller: OnceLock::new(),
            turn: Mutex::default(),
            waited: AtomicBool::default(),
            cookie: Mutex::default(),
            ours: OnceLock::new(),
        }
    }

    /// For a route that only reads and still leaves a line behind: asked right
    /// before that. If not, it took so long that Node is asked by now, and leaves
    /// one, too.
    pub fn stays_ours(&self) -> bool {
        *self.ours.get_or_init(|| true)
    }

    /// The other side of it: whether Node can be asked instead. If so, nothing is
    /// left behind here any more.
    pub fn leave_to_node(&self) -> bool {
        !self.ours.get_or_init(|| false)
    }

    /// For whoever asks to keep, whatever the answer will be.
    pub fn set_cookie(&self, cookie: String) {
        *self.cookie.lock().expect("never poisoned") = Some(cookie);
    }

    pub fn cookie(&self) -> Option<String> {
        self.cookie.lock().expect("never poisoned").clone()
    }

    /// Until whoever asks has no more than so much under way. Whether they had
    /// to wait.
    pub async fn wait_for_turn(&self) -> Result<bool, Refusal> {
        let Some(me) = self.caller.get() else { return Ok(false) };
        let (turns, patience) = if self.head.method.is_safe() { (&self.reads, UNTIL_NEXT_READ) } else { (&self.changes, UNTIL_NEXT) };
        let turn = match turns.now(me.who) {
            Some(turn) => turn,
            None => {
                self.waited.store(true, Ordering::Relaxed);
                timeout(patience, turns.next(me.who)).await.map_err(|_| too_often(UNTIL_NEXT))?
            }
        };
        *self.turn.lock().expect("never poisoned") = Some(turn);
        Ok(self.had_to_wait())
    }

    pub fn had_to_wait(&self) -> bool {
        self.waited.load(Ordering::Relaxed)
    }

    /// For something that has turns of its own.
    pub fn give_up_turn(&self) {
        self.turn.lock().expect("never poisoned").take();
    }

    /// Files can be on their way for minutes. What was asked about somebody
    /// before that has to be asked again.
    pub fn took_its_time(&self) -> bool {
        self.began.elapsed() > A_MOMENT
    }

    /// Once all of a body is here. Meanwhile they may have been banned.
    pub(crate) async fn must_still_be_theirs(&self) -> Result<(), Refusal> {
        match self.caller.get() {
            Some(me) if self.took_its_time() => me.must_still_be(&self.db.connection().await?).await,
            _ => Ok(()),
        }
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

    /// Whether the ids in the path are all numbers.
    pub fn has_numbers_for_ids(&self) -> bool {
        self.names.iter().all(|(_, id)| id.bytes().all(|b| b.is_ascii_digit()))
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
            Err(why) if why.status != StatusCode::BAD_REQUEST => Err(why),
            _ => Ok(Fields::new(Vec::new())),
        }
    }

    /// For a route that got none from older apps: whatever isn't an object
    /// counts as an empty one.
    pub async fn body_or_none(&self) -> Result<Fields, Refusal> {
        match self.json().await {
            Ok(Value::Object(values)) => Ok(Fields::new(values)),
            Err(why) if why.status != StatusCode::BAD_REQUEST => Err(why),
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
        let bytes = self.bytes(LARGEST_BODY, PATIENCE).await?;
        *self.body.lock().expect("never poisoned") = Some(Upload::read(bytes.clone()));
        self.must_still_be_theirs().await?;
        let text = String::from_utf8_lossy(&bytes);
        Value::parse(unmarked(&text)).ok_or_else(malformed)
    }

    /// A whole backup, as it was sent. It is there only once, and Node can't be
    /// asked any more.
    pub async fn backup(&self) -> Result<String, Refusal> {
        let bytes = Vec::from(self.bytes(LARGEST_BACKUP, MORE_PATIENCE).await?);
        self.must_still_be_theirs().await?;
        let mut text = String::from_utf8(bytes).unwrap_or_else(|broken| String::from_utf8_lossy(broken.as_bytes()).into_owned());
        let marks = text.len() - unmarked(&text).len();
        text.drain(..marks);
        Ok(text)
    }

    async fn bytes(&self, most: u64, patience: Duration) -> Result<Bytes, Refusal> {
        let (is_known, mut place) = (self.caller.get().is_some(), None);
        let may_be = |length| {
            if length > most as usize {
                return Err(too_large());
            }
            if length > LITTLE && !is_known && place.is_none() {
                place = Some(self.strangers_place().ok_or_else(|| too_often(UNTIL_NEXT))?);
            }
            Ok(())
        };
        timeout(patience, all_while(self.take_body(), may_be)).await.unwrap_or_else(|_| Err(malformed()))
    }

    fn strangers_place(&self) -> Option<(OwnedSemaphorePermit, SemaphorePermit<'_>)> {
        let address = Device::of(&self.head.headers).counted_as().unwrap_or_default();
        Some((self.from_one_address.now(address)?, self.from_strangers.try_acquire().ok()?))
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

impl From<Incomplete> for Refusal {
    fn from(why: Incomplete) -> Refusal {
        match why {
            Incomplete::TooLong => too_large(),
            Incomplete::BrokenOff => malformed(),
        }
    }
}

/// Node takes away the mark that says which bytes come first, and then another.
fn unmarked(text: &str) -> &str {
    let without_one = |text| str::strip_prefix(text, '\u{FEFF}').unwrap_or(text);
    without_one(without_one(text))
}

fn malformed() -> Refusal {
    bad_request("Malformed JSON in request body")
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
    use crate::scene::Scene;
    use crate::signin::Known;
    use hyper::header::{CONTENT_TYPE, HeaderValue};

    const GONE: [&str; 1] = ["DELETE FROM users WHERE id = 7807"];
    const THERE: [&str; 2] = [
        "INSERT INTO users (id, username, display_name, email, password_hash) VALUES (7807, 'zk7807', 'P', '7807@zk.invalid', 'x')",
        "INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at) VALUES (7807, 7807, 'zk7807', now() + interval '1 day')",
    ];
    const FORM: &str = "--b\r\nContent-Disposition: form-data; name=\"a\"\r\n\r\nx\r\n--b--";

    /// What was on its way for a while, however it is read.
    #[tokio::test]
    async fn whoever_is_out_before_it_is_there_is_refused() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let asks = |kind, body: &'static str, seconds| {
            let head = hyper::Request::post("/").header(CONTENT_TYPE, kind).body(()).unwrap().into_parts().0;
            let mut cx = Cx::new(scene.app.clone(), head, Names::new(), Upload::read(body.into()));
            cx.began -= Duration::from_secs(seconds);
            cx.caller.set(Caller { who: Id(7807), by: Known::SignIn(Id(7807)) }).ok();
            cx
        };
        let told = async |seconds| {
            let json = || asks("application/json", "{}", seconds);
            let form = asks("multipart/form-data; boundary=b", FORM, seconds).form(1).await.map(drop);
            [json().body().await.map(drop), json().body_of_any_kind().await.map(drop), json().body_or_none().await.map(drop), json().backup().await.map(drop), form]
                .map(|read| read.map_or_else(|no| no.status.as_u16(), |()| 200))
        };
        assert_eq!(told(2).await, [200; 5]);
        scene.run(&["UPDATE users SET banned_at = now() WHERE id = 7807"]).await;
        assert_eq!((told(0).await, told(2).await), ([200; 5], [401; 5]));
        scene.ends().await;
    }

    /// Only what is long waits, and only for others like it.
    #[tokio::test]
    async fn so_many_long_ones_are_taken_from_those_who_are_not_known() {
        let Some(app) = App::for_tests() else { return };
        let says = async |length: usize, who: Option<i64>, address: &str| {
            let head = hyper::Request::post("/").header("x-real-ip", address).body(()).unwrap().into_parts().0;
            let cx = Cx::new(app.clone(), head, Names::new(), Upload::read(vec![b' '; length].into()));
            if let Some(who) = who {
                cx.caller.set(Caller { who: Id(who), by: Known::SignIn(Id(who)) }).ok();
            }
            cx.body_or_none().await.map_or_else(|no| no.status.as_u16(), |_| 200)
        };
        let (one, another) = ("2001:db8::1", "10.0.0.7");
        let told = async || [says(LITTLE, None, one).await, says(LITTLE + 1, None, one).await, says(LITTLE + 1, None, another).await, says(LITTLE + 1, Some(1), one).await];
        let all = app.from_strangers.try_acquire_many(MOST_FROM_STRANGERS as u32).unwrap();
        assert_eq!(told().await, [200, 429, 429, 200]);
        drop(all);
        let theirs = [(); MOST_FROM_ONE_ADDRESS].map(|()| app.from_one_address.now("2001:db8:0:0::/64".into()).unwrap());
        assert_eq!(told().await, [200, 429, 200, 200]);
        drop(theirs);
        assert_eq!(told().await, [200; 4]);
        assert_eq!(app.from_strangers.available_permits(), MOST_FROM_STRANGERS);
    }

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
