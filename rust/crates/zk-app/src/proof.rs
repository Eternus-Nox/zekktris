//! Whether our answers are right with the data that is really there.
//!
//! The twin run knows no rows that an old version has left behind. So Node is
//! asked as well for what only reads: at first every time, later now and then.
//! If the two don't say the same, the client gets Node's answer. And a route that
//! goes wrong too often is left to Node for a while.

use crate::download::Pieces;
use crate::routes::Place;
use bytes::Bytes;
use http_body_util::{BodyExt as _, Either, Full, Limited};
use hyper::body::Body;
use hyper::http::request;
use hyper::{Response, StatusCode};
use serde_json::Value;
use std::error::Error;
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;
use tokio::time::{Instant, timeout};
use zk_core::time;

/// So many right answers in a row, and only one of `NOW_AND_THEN` is compared.
const SURE: u32 = 100;
const NOW_AND_THEN: u32 = 50;
/// So often without being sure in between, and Node has it for `A_WHILE`. So
/// often in a row without an answer from Node, and it is asked now and then.
const TOO_OFTEN: u32 = 3;
const A_WHILE: Duration = Duration::from_secs(60 * 60);
/// For Node's answer. Without one, ours counts.
const PATIENCE: Duration = Duration::from_secs(5);
const LARGEST: usize = 8 * 1024 * 1024;

pub type Answer = Response<Either<Full<Bytes>, Pieces>>;

/// How a route has fared since the start.
pub struct Standing {
    /// Node is asked as well, and has it for a while if it goes wrong too often.
    /// Without that it is always ours.
    watched: bool,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    asked: u32,
    /// In a row.
    right: u32,
    /// Since it was sure for the last time.
    wrong: u32,
    /// In a row.
    unanswered: u32,
    node_until: Option<Instant>,
    compared: u32,
    /// How often in all, and what it was the last time.
    trouble: Option<(u32, String)>,
}

impl Standing {
    pub fn new(watched: bool) -> Standing {
        Standing { watched, state: Mutex::default() }
    }

    fn now(&self) -> MutexGuard<'_, State> {
        self.state.lock().expect("never poisoned")
    }

    pub fn is_left_to_node(&self) -> bool {
        self.watched && self.now().node_until.is_some_and(|until| Instant::now() < until)
    }

    /// Whether this answer is one to be compared.
    fn is_due(&self) -> bool {
        if !self.watched {
            return false;
        }
        let mut s = self.now();
        s.asked = s.asked.wrapping_add(1);
        (s.right < SURE && s.unanswered < TOO_OFTEN) || s.asked.is_multiple_of(NOW_AND_THEN)
    }

    pub fn right(&self) {
        let mut s = self.now();
        s.right += 1;
        if s.right >= SURE {
            (s.right, s.wrong) = (SURE, 0);
        }
    }

    /// `what` is for whoever runs this: nothing in it may be anybody's.
    pub fn wrong(&self, what: &str) {
        let mut s = self.now();
        s.right = 0;
        s.wrong += 1;
        s.trouble = Some((s.trouble.as_ref().map_or(1, |(times, _)| times + 1), what.to_owned()));
        if self.watched && s.wrong >= TOO_OFTEN {
            (s.wrong, s.node_until) = (0, Some(Instant::now() + A_WHILE));
        }
    }

    fn compared_and(&self, is_right: bool, what: &str) {
        {
            let mut s = self.now();
            (s.compared, s.unanswered) = (s.compared.wrapping_add(1), 0);
        }
        if is_right { self.right() } else { self.wrong(what) }
    }

    /// Someone has waited `PATIENCE` for nothing.
    fn unanswered(&self) {
        let mut s = self.now();
        s.unanswered = s.unanswered.saturating_add(1);
    }

    /// Whether Node takes too long for this to be compared.
    pub fn is_unproven(&self) -> bool {
        self.now().unanswered >= TOO_OFTEN
    }

    /// How many of its answers were compared.
    pub fn compared(&self) -> u32 {
        self.now().compared
    }

    /// What went wrong, if anything did.
    pub fn trouble(&self) -> Option<String> {
        let s = self.now();
        let (times, what) = s.trouble.as_ref()?;
        let left = s.node_until.map_or(Duration::ZERO, |until| until.saturating_duration_since(Instant::now()));
        let minutes = left.as_secs().div_ceil(60);
        let now = if minutes > 0 { format!(", with Node for another {minutes} min") } else { String::new() };
        Some(format!("{times}x {what}{now}"))
    }
}

/// `ours`, or Node's if that says something else. `again` gets another one of
/// ours, and `nodes` one of Node's. An error says why there isn't any.
pub async fn proven<F, G, B>(place: &Place, head: &request::Parts, ours: Answer, again: impl Fn() -> F, nodes: impl Fn() -> G) -> Result<Answer, String>
where
    F: Future<Output = Result<Answer, String>>,
    G: Future<Output = Option<Response<B>>>,
    B: Body<Data = Bytes, Error: Into<Box<dyn Error + Send + Sync>>>,
{
    // Files are on the disk or not. And what is so large that it comes in pieces
    // Node would have to hold.
    let is_large = matches!(ours.body(), Either::Right(_)) || ours.body().size_hint().lower() > LARGEST as u64;
    if is_large || !place.standing.is_due() {
        return Ok(ours);
    }
    let held = async |answer| Held::of(answer).await.ok_or("no end to it");
    // The first one goes out, whichever of them proves it right: to look at a
    // conversation changes it, where messages disappear once they are read.
    let ours = held(ours).await?;
    let (mut newer, mut last) = (None, None);
    // Something may change between the one and the other: so it takes three
    // times in a row, each time with a newer one.
    for _ in 0..3 {
        let answer = async { Held::of(nodes().await?).await };
        let answer = timeout(PATIENCE, answer).await.ok().flatten();
        let Some(nodes) = answer.filter(|held| !held.status().is_server_error()) else {
            place.standing.unanswered();
            return Ok(ours.given());
        };
        // Node itself takes less than we do: shorter heads, no letters in an
        // address. What it refuses never gets as far as our code there.
        if !nodes.0.headers().contains_key("x-request-id") {
            return Ok(ours.given());
        }
        let mut differs = String::new();
        for once_more in [false, true] {
            if once_more {
                newer = Some(held(again().await?).await?);
            }
            let newest = newer.as_ref().unwrap_or(&ours);
            // Whoever asks too often may be told so by one of them first.
            if [newest.status(), nodes.status()].contains(&StatusCode::TOO_MANY_REQUESTS) {
                return Ok(ours.given());
            }
            let Some(at) = newest.differs_from(&nodes) else {
                place.standing.compared_and(true, "");
                return Ok(ours.given());
            };
            differs = at;
        }
        last = Some((nodes, differs));
    }
    let (nodes, differs) = last.expect("three of them");
    let id = head.headers.get("x-request-id").and_then(|id| id.to_str().ok()).unwrap_or_default();
    log!(Error, "not what node says, which goes out", requestId = id, route = place.route.path, at = differs);
    place.standing.compared_and(false, &format!("not what Node says: {differs}"));
    Ok(nodes.given())
}

/// An answer that is all there.
struct Held(Response<Bytes>);

impl Held {
    async fn of(answer: Response<impl Body<Data = Bytes, Error: Into<Box<dyn Error + Send + Sync>>>>) -> Option<Held> {
        let (head, body) = answer.into_parts();
        // What came as one piece isn't copied.
        let body = Limited::new(body, LARGEST).collect().await.ok()?.to_bytes();
        Some(Held(Response::from_parts(head, body)))
    }

    fn status(&self) -> StatusCode {
        self.0.status()
    }

    fn given(self) -> Answer {
        self.0.map(|body| Either::Left(Full::new(body)))
    }

    /// Where. `None`: nowhere.
    fn differs_from(&self, nodes: &Held) -> Option<String> {
        if self.status() != nodes.status() {
            return Some(format!("{} for {}", self.status().as_u16(), nodes.status().as_u16()));
        }
        if self.0.body() == nodes.0.body() {
            return None;
        }
        let read = |held: &Held| serde_json::from_slice::<Value>(held.0.body()).ok();
        let (Some(ours), Some(theirs)) = (read(self), read(nodes)) else { return Some("not JSON".into()) };
        let mut at = String::new();
        differ(&ours, &theirs, &mut at).then(|| if at.is_empty() { "all of it".into() } else { at })
    }
}

/// Leaves in `at` where they do, in names of fields alone.
fn differ(ours: &Value, nodes: &Value, at: &mut String) -> bool {
    let here = at.len();
    match (ours, nodes) {
        (Value::Object(a), Value::Object(b)) => {
            for name in a.keys().chain(b.keys().filter(|name| !a.contains_key(*name))) {
                at.push('.');
                at.push_str(if is_a_field(name) { name } else { "*" });
                match (a.get(name), b.get(name)) {
                    (Some(a), Some(b)) if !differ(a, b, at) => at.truncate(here),
                    (Some(_), Some(_)) => return true,
                    (one, _) => {
                        at.push_str(if one.is_some() { " (only here)" } else { " (missing)" });
                        return true;
                    }
                }
            }
            false
        }
        (Value::Array(a), Value::Array(b)) => {
            at.push_str("[]");
            if a.len() != b.len() {
                at.push_str(if a.len() < b.len() { " (fewer)" } else { " (more)" });
                return true;
            }
            if a.iter().zip(b).any(|(a, b)| differ(a, b, at)) {
                if a.iter().all(|one| b.contains(one)) {
                    at.truncate(here);
                    at.push_str("[] (in another order)");
                }
                return true;
            }
            at.truncate(here);
            false
        }
        (Value::String(a), Value::String(b)) => a != b && !are_both_now(a, b),
        (Value::Number(a), Value::Number(b)) if at.ends_with(".remainingMs") => !are_a_moment_apart(a.as_i64(), b.as_i64()),
        _ => ours != nodes,
    }
}

/// And not an id, or whatever somebody has made up.
fn is_a_field(name: &str) -> bool {
    (1..=40).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_alphabetic())
}

const A_MOMENT: u64 = 20_000;

/// How long something takes yet, in milliseconds.
fn are_a_moment_apart(a: Option<i64>, b: Option<i64>) -> bool {
    a.zip(b).is_some_and(|(a, b)| a.abs_diff(b) < A_MOMENT)
}

/// Times that say when they were asked for.
fn are_both_now(a: &str, b: &str) -> bool {
    let is_now = |text| time::from_iso(text).is_some_and(|at| at.abs_diff(time::unix_ms() as i64) < A_MOMENT);
    is_now(a) && is_now(b)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pass_on::Node;
    use crate::refusal::Refusal;
    use crate::request::{Cx, nothing};
    use crate::routes::{Route, routes};
    use crate::upload::Upload;
    use serde_json::json;
    use std::cell::Cell;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpListener;

    #[test]
    fn says_where_two_answers_differ_and_never_what_they_say() {
        let now = |ago: i64| time::iso(time::unix_ms() as i64 - ago);
        for (ours, nodes, at) in [
            (json!({ "a": 1, "b": [1, "x"] }), json!({ "b": [1, "x"], "a": 1 }), ""),
            (json!({ "at": now(0) }), json!({ "at": now(900) }), ""),
            (json!({ "at": now(0) }), json!({ "at": now(90_000) }), ".at"),
            (json!({ "a": 1 }), json!({ "a": 1.0 }), ".a"),
            (json!({ "remainingMs": 50_000 }), json!({ "remainingMs": 49_000 }), ""),
            (json!({ "remainingMs": 50_000 }), json!({ "remainingMs": 20_000 }), ".remainingMs"),
            (json!({ "durationMs": 50_000 }), json!({ "durationMs": 49_000 }), ".durationMs"),
            (json!({ "a": null }), json!({}), ".a (only here)"),
            (json!({}), json!({ "a": null }), ".a (missing)"),
            (json!({ "list": [{ "name": "one" }, { "name": "two" }] }), json!({ "list": [{ "name": "one" }, { "name": "2" }] }), ".list[].name"),
            (json!([1, 2, 3]), json!([1, 3, 2]), "[] (in another order)"),
            (json!([1, 2]), json!([1]), "[] (more)"),
            (json!([]), json!([1]), "[] (fewer)"),
            (json!({ "who": { "123": "a", "Mum's phone": 1 } }), json!({ "who": { "123": "b", "Mum's phone": 1 } }), ".who.*"),
            (json!({ "who": { "Mum": 1, "x-1": 2 } }), json!({ "who": { "Mum": 1, "x-1": 3 } }), ".who.*"),
        ] {
            let mut place = String::new();
            assert_eq!((differ(&ours, &nodes, &mut place), place.as_str()), (!at.is_empty(), at), "{ours} {nodes}");
        }
    }

    /// It has its place until it was read (here.rs), and not only until then.
    #[tokio::test]
    async fn what_is_compared_stays_the_same_piece() {
        let ours = Bytes::from(vec![b'1'; 100]);
        let held = Held::of(Response::new(Full::new(ours.clone()))).await.unwrap();
        assert_eq!(held.0.body().as_ptr(), ours.as_ptr());
    }

    #[test]
    fn is_compared_until_it_is_sure_and_left_alone_when_it_is_often_wrong() {
        let route = Standing::new(true);
        for _ in 0..SURE {
            assert!(route.is_due());
            route.right();
        }
        let due = (0..500).filter(|_| route.is_due()).count();
        assert_eq!(due, 10);
        // Every one again after a wrong one.
        route.wrong("x");
        assert!((0..60).all(|_| route.is_due()) && !route.is_left_to_node());
        route.wrong("x");
        for _ in 0..SURE {
            route.right();
        }
        route.wrong("x");
        route.wrong("y");
        assert!(!route.is_left_to_node(), "it was sure in between");
        route.wrong("z");
        assert!(route.is_left_to_node());
        assert_eq!(route.trouble().unwrap(), "5x z, with Node for another 60 min");
        route.now().node_until = Some(Instant::now());
        assert!(!route.is_left_to_node() && route.is_due());
        assert_eq!(route.trouble().unwrap(), "5x z");

        // Nobody waits again and again for a Node that takes too long.
        let slow = Standing::new(true);
        for _ in 0..TOO_OFTEN {
            assert!(slow.is_due() && !slow.is_unproven());
            slow.unanswered();
        }
        assert!(slow.is_unproven() && slow.trouble().is_none());
        assert_eq!((0..500).filter(|_| slow.is_due()).count(), 10);
        slow.compared_and(true, "");
        assert!(slow.is_due() && !slow.is_unproven());

        // What goes wrong is counted without Node, too, and that is all.
        let unwatched = Standing::new(false);
        for _ in 0..9 {
            unwatched.wrong("x");
        }
        assert!(!unwatched.is_due() && !unwatched.is_left_to_node());
        assert_eq!(unwatched.trouble().unwrap(), "9x x");
    }

    /// A Node that gives these answers, one after the other, the last one for ever.
    async fn node(answers: &'static [(u16, &'static str)]) -> Node {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let mut at = 0;
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut asked = [0; 4096];
                while stream.read(&mut asked).await.is_ok_and(|n| n > 0) {
                    let (status, body) = answers[at.min(answers.len() - 1)];
                    at += 1;
                    // What doesn't get as far as our code there has neither.
                    let id = if body.is_empty() { "" } else { "X-Request-Id: 1\r\n" };
                    let answer = format!("HTTP/1.1 {status} x\r\nContent-Length: {}\r\nX-From: node\r\n{id}\r\n{body}", body.len());
                    stream.write_all(answer.as_bytes()).await.unwrap();
                }
            }
        });
        Node::new(address)
    }

    async fn nobody(_: &Cx) -> Result<(), Refusal> {
        Ok(())
    }
    async fn never(_: &Cx, (): ()) -> crate::request::Answer {
        nothing()
    }
    const ROUTES: &[Route] = routes![GET "/" => nobody(never)];

    /// What the client gets, and whether it is Node's.
    async fn asked(place: &Place, node: &Node, answers: &[&'static str]) -> (String, bool) {
        let ours = |at: usize| Response::new(Either::Left(Full::from(answers[at.min(answers.len() - 1)])));
        let at = Cell::new(0);
        let again = || {
            at.set(at.get() + 1);
            std::future::ready(Ok(ours(at.get())))
        };
        let head = hyper::Request::get("/").header("host", "a").body(()).unwrap().into_parts().0;
        let nodes = || async { node.ask(head.clone(), Upload::none()).await.ok() };
        let answer = proven(place, &head, ours(0), again, nodes).await.unwrap();
        let from_node = answer.headers().contains_key("x-from");
        let body = answer.into_body().collect().await.unwrap().to_bytes();
        (String::from_utf8(body.to_vec()).unwrap(), from_node)
    }

    #[tokio::test]
    async fn gives_nodes_answer_only_where_ours_stays_different() {
        let place = Place { route: &ROUTES[0], standing: Standing::new(true) };
        let ours = |body: &str| (body.to_owned(), false);
        let nodes = |body: &str| (body.to_owned(), true);
        // The same, written in another way.
        assert_eq!(asked(&place, &node(&[(200, r#"{ "a": 1 }"#)]).await, &[r#"{"a":1}"#]).await, ours(r#"{"a":1}"#));
        // Changed after ours, and after Node's.
        assert_eq!(asked(&place, &node(&[(200, "2")]).await, &["1", "2"]).await, ours("1"));
        assert_eq!(asked(&place, &node(&[(200, "1"), (200, "3")]).await, &["2", "3"]).await, ours("2"));
        // Node has too much to do, counts the requests too, or isn't there.
        assert_eq!(asked(&place, &node(&[(503, "busy")]).await, &["1"]).await, ours("1"));
        assert_eq!(asked(&place, &node(&[(429, "later")]).await, &["1"]).await, ours("1"));
        assert_eq!(asked(&place, &Node::new(([127, 0, 0, 1], 1).into()), &["1"]).await, ours("1"));
        // The head is longer than Node takes, or there is a letter in it that it doesn't.
        assert_eq!(asked(&place, &node(&[(431, "")]).await, &["1"]).await, ours("1"));
        assert_eq!(asked(&place, &node(&[(400, "")]).await, &["1"]).await, ours("1"));
        assert!(place.standing.trouble().is_none() && place.standing.compared() == 3);
        assert_eq!(place.standing.now().unanswered, 2);

        assert_eq!(asked(&place, &node(&[(200, r#"{"a":2}"#)]).await, &[r#"{"a":1}"#]).await, nodes(r#"{"a":2}"#));
        assert_eq!(asked(&place, &node(&[(404, "{}")]).await, &["{}"]).await, nodes("{}"));
        assert_eq!(place.standing.trouble().unwrap(), "2x not what Node says: 200 for 404");
    }
}
