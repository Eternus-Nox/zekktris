//! Answering a request here.

use crate::device::Device;
use crate::download::Download;
use crate::pictures::Picture;
use crate::proof::Answer;
use crate::refusal::{Fault, Refusal, too_often};
use crate::request::{Cx, Reply, UNTIL_NEXT, UNTIL_NEXT_READ};
use crate::routes::{Place, Route};
use crate::turns::in_place;
use crate::upload::Upload;
use bytes::Bytes;
use http_body_util::{Either, Full};
use hyper::header::{self, HeaderName, HeaderValue};
use hyper::Response;
use std::pin::pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::OwnedSemaphorePermit;
use tokio::time::timeout;
use zk_core::db::counting_changes;
use zk_core::limits::Counted;
use zk_core::log::{self, Level};

/// Longer than reading ever takes, and short enough to ask Node still.
const PATIENCE: Duration = Duration::from_secs(5);

/// What is longer waits in memory until it was read, and so much of it, in KB,
/// for one person or one address at a time: nobody can ask for more and more of it
/// and read nothing. One alone may be of any length. Pictures from elsewhere count
/// for themselves (pictures/elsewhere.rs).
const SHORT: usize = 64 * 1024;
pub const MOST_UNREAD: usize = 64 * 1024;

/// What every answer of Node's says (Hono's secureHeaders, and
/// apps/api/src/middleware/noStore.ts).
const ALWAYS: [(HeaderName, &str); 13] = [
    (header::CONTENT_TYPE, "application/json"),
    (header::CACHE_CONTROL, "no-store"),
    (HeaderName::from_static("cross-origin-opener-policy"), "same-origin"),
    (HeaderName::from_static("cross-origin-resource-policy"), "same-origin"),
    (HeaderName::from_static("origin-agent-cluster"), "?1"),
    (header::REFERRER_POLICY, "no-referrer"),
    (header::STRICT_TRANSPORT_SECURITY, "max-age=15552000; includeSubDomains"),
    (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
    (HeaderName::from_static("x-dns-prefetch-control"), "off"),
    (HeaderName::from_static("x-download-options"), "noopen"),
    (header::X_FRAME_OPTIONS, "SAMEORIGIN"),
    (HeaderName::from_static("x-permitted-cross-domain-policies"), "none"),
    (header::X_XSS_PROTECTION, "0"),
];

/// For a route that only reads. An error says what went wrong, and Node can be
/// asked instead.
pub async fn read(place: &Place, cx: Cx, counted: &Counted) -> Result<Answer, String> {
    let (started, cx) = (Instant::now(), Arc::new(cx));
    // If it takes too long it runs on: a query that hangs comes to its own
    // limit (zk-core's db.rs), and counts as work for its connection until then.
    let mut work = pin!(run(place.route, &cx, Arc::default(), counted));
    let mut done = timeout(PATIENCE, &mut work).await;
    // For their turn, and that says nothing about us.
    if done.is_err() && cx.had_to_wait() {
        done = timeout(UNTIL_NEXT_READ, &mut work).await;
    }
    if done.is_err() && !cx.leave_to_node() {
        done = Ok(work.await);
    }
    let why = match done {
        Ok(Ok(reply)) => return Ok(finished(&cx, started, reply)),
        Ok(Err(fault)) => fault.why,
        Err(_) => "took too long".into(),
    };
    log!(Error, "could not answer, asking node", requestId = cx.id(), route = place.route.path, err = why);
    Err(why)
}

/// For a route that changes something. It goes on to its end, whoever still
/// waits for that. The body comes back if it went wrong and all is as it was:
/// then Node can be asked instead. Once part of it is done nobody is asked a
/// second time.
pub async fn change(place: &Place, cx: Cx, counted: &Counted) -> Result<Answer, Upload> {
    let (started, cx, changes) = (Instant::now(), Arc::new(cx), Arc::new(AtomicUsize::new(0)));
    let fault = match run(place.route, &cx, changes.clone(), counted).await {
        Ok(reply) => {
            place.standing.right();
            return Ok(finished(&cx, started, reply));
        }
        Err(fault) => fault,
    };
    if !fault.passes {
        place.standing.wrong(&fault.why);
    }
    let is_as_it_was = !fault.passes && changes.load(Ordering::Relaxed) == 0;
    if is_as_it_was && let Some(body) = cx.whole_body() {
        log!(Error, "could not do it, asking node", requestId = cx.id(), route = place.route.path, err = fault.why);
        return Err(body);
    }
    log!(Error, "unhandled error", requestId = cx.id(), route = place.route.path, err = fault.why);
    Ok(finished(&cx, started, Refusal::from(fault).into()))
}

/// Where there is no Node, for any route: an answer in any case.
pub async fn at_last(place: &Place, cx: Cx) -> Answer {
    let (started, cx) = (Instant::now(), Arc::new(cx));
    let done = run(place.route, &cx, Arc::default(), &Counted::default()).await;
    let reply = done.unwrap_or_else(|fault| {
        log!(Error, "unhandled error", requestId = cx.id(), route = place.route.path, err = fault.why);
        if !fault.passes {
            place.standing.wrong(&fault.why);
        }
        Refusal::from(fault).into()
    });
    finished(&cx, started, reply)
}

/// For what no route gets to see.
pub fn refused(cx: &Cx, why: Refusal) -> Answer {
    finished(cx, Instant::now(), why.into())
}

/// What there is to say. An error if something went wrong.
async fn run(route: &Route, cx: &Arc<Cx>, changes: Arc<AtomicUsize>, counted: &Counted) -> Result<Reply, Fault> {
    let ours = |why: &str| Fault { why: why.to_owned(), passes: false };
    let run = route.run.ok_or_else(|| ours("nothing here answers that"))?;
    // As a task of its own: if it panics nothing else ends with it.
    let work = cx.tasks.run({
        let (cx, counted) = (cx.clone(), counted.clone());
        async move { counted.during(counting_changes(changes, run(&cx))).await }
    });
    match work.await.map_err(|_| ours("panicked"))? {
        Ok(reply) => Ok(reply),
        Err(refusal) => refusal.fault.clone().map_or_else(|| Ok(refusal.into()), Err),
    }
}

/// The code of an invite lets anyone in, with the address of a phone go its
/// notifications, whoever has the key of a webhook can write with it, and whoever
/// knows where a file is can load it. Of the last two the id may be told. What
/// somebody typed doesn't belong into it either: a word that nobody may write.
const NOT_FOR_THE_LOG: [(&str, bool); 5] =
    [("/api/v1/invites/", false), ("/api/v1/users/@me/device-tokens/", false), ("/api/v1/admin/security/words/", false), ("/api/webhooks/", true), ("/cdn/", true)];

/// A path for the log.
fn without_secrets(path: &str) -> String {
    for (start, has_id) in NOT_FOR_THE_LOG {
        let Some(rest) = after(start, path).filter(|rest| !rest.is_empty()) else { continue };
        let begins = &path[..path.len() - rest.len()];
        let id = rest.split_once('/').map(|(id, _)| id).filter(|id| has_id && id.bytes().all(|b| b.is_ascii_digit()));
        return format!("{begins}{}[redacted]", id.map(|id| format!("{id}/")).unwrap_or_default());
    }
    // In an address that a library made in its own way the key is still a right one.
    let mut words = path.split('/').filter(|word| !word.is_empty()).skip_while(|word| !word.eq_ignore_ascii_case("webhooks"));
    match words.nth(2).filter(|key| key.len() >= 20) {
        Some(key) => path.replace(key, "[redacted]"),
        None => path.into(),
    }
}

/// What comes after `start`. In capitals or with a slash too many it leads nowhere,
/// and is still what somebody has.
fn after<'a>(start: &str, path: &'a str) -> Option<&'a str> {
    start.split_terminator('/').try_fold(path, |rest, word| {
        let (theirs, rest) = rest.split_once('/')?;
        theirs.eq_ignore_ascii_case(word).then(|| rest.trim_start_matches('/'))
    })
}

fn finished(cx: &Cx, started: Instant, reply: Reply) -> Answer {
    let length = reply.body.len();
    // That something is done has to be said.
    if length <= SHORT || !cx.head.method.is_safe() {
        return sent(cx, started, reply, None);
    }
    let person = cx.caller.get().map(|me| me.who.to_string());
    let whose = person.or_else(|| Device::of(&cx.head.headers).counted_as()).unwrap_or_default();
    match cx.unread.many_now(whose, length / 1024) {
        None => sent(cx, started, too_often(UNTIL_NEXT).into(), None),
        place => sent(cx, started, reply, place),
    }
}

fn sent(cx: &Cx, started: Instant, Reply { status, body, kind, made, wait, file, picture, kept }: Reply, place: Option<OwnedSemaphorePermit>) -> Answer {
    let mut answer = Response::new(Either::Left(Full::default()));
    *answer.status_mut() = status;
    let headers = answer.headers_mut();
    for (name, value) in ALWAYS {
        headers.insert(name, HeaderValue::from_static(value));
    }
    if let Some(seconds) = wait {
        headers.insert(header::RETRY_AFTER, seconds.into());
    }
    let body = if let Some(Download { pieces, kind, disposition }) = file {
        headers.insert(header::CONTENT_TYPE, kind);
        headers.insert(header::CONTENT_DISPOSITION, disposition);
        // Another file has another address. And only the browser of whoever
        // asked may keep it: once it is deleted, it is to be gone.
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=31536000, immutable"));
        Either::Right(pieces)
    } else if let Some(Picture { kind, file }) = picture {
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(kind));
        // Nobody here has looked at it. A browser that is sent right to it is
        // to do nothing but show it.
        headers.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("default-src 'none'; sandbox; frame-ancestors 'none'"));
        Either::Left(Full::new(file))
    } else if let Some(pieces) = made {
        Either::Right(pieces)
    } else {
        if body.is_empty() {
            headers.remove(header::CONTENT_TYPE);
        } else if let Some(kind) = kind {
            headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(kind));
        }
        let body = Bytes::from(body);
        Either::Left(Full::new(match place {
            Some(place) => in_place(body, place),
            None => body,
        }))
    };
    if let Some(seconds) = kept {
        headers.insert(header::CACHE_CONTROL, HeaderValue::try_from(format!("public, max-age={seconds}")).expect("letters and digits"));
    }
    *answer.body_mut() = body;
    if let Some(id) = cx.head.headers.get("x-request-id") {
        answer.headers_mut().insert("x-request-id", id.clone());
    }
    if let Some(cookie) = cx.cookie().and_then(|cookie| HeaderValue::try_from(cookie).ok()) {
        answer.headers_mut().insert(header::SET_COOKIE, cookie);
    }
    let level = match status.as_u16() {
        500.. => Level::Error,
        400.. => Level::Warn,
        _ => Level::Info,
    };
    if log::enabled(level) {
        let ms = started.elapsed().as_millis() as u64;
        let line = log::line(level, "http", &[
            ("requestId", &cx.id()),
            ("method", &cx.head.method.as_str()),
            ("path", &without_secrets(cx.head.uri.path())),
            ("status", &status.as_u16()),
            ("durationMs", &ms),
            ("userId", &cx.caller.get().map(|me| me.who)),
        ]);
        log::write(level, &line);
    }
    answer
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::App;
    use crate::proof::Standing;
    use crate::refusal::{Refusal, token_invalid};
    use crate::request::{self, MOST_READS, nothing};
    use crate::routes::routes;
    use crate::signin::{Caller, Known};
    use http_body_util::BodyExt as _;
    use std::sync::atomic::AtomicBool;
    use tokio::join;
    use tokio::time::sleep;
    use zk_core::db::{Query, changing};
    use zk_core::id::Id;

    const SLOW: Query = Query { name: "slow", sql: "SELECT pg_sleep(8)" };
    const QUICK: Query = Query { name: "quick", sql: "SELECT 1" };
    const OLD: Query = Query { name: "old", sql: "SELECT NULL::int8" };
    const ROUTES: &[Route] = routes![
        GET "/slow" => nobody(slow),
        POST "/early" => nobody(early),
        POST "/late" => nobody(late),
        POST "/busy" => nobody(busy),
        POST "/panics" => nobody(panics),
        POST "/form" => nobody(form),
        POST "/fine" => nobody(fine),
        POST "/ann" => ann(takes_a_moment),
        POST "/ben" => ben(takes_a_moment),
        POST "/ann/form" => ann(reads_a_form),
        GET "/ann" => ann(takes_a_moment),
        GET "/ben" => ben(takes_a_moment),
        POST "/cat" => cat(takes_a_moment),
        GET "/line" => nobody(leaves_a_line),
        GET "/much" => nobody(says_much),
        GET "/ann/much" => ann(says_much_to_them),
        GET "/ann/slow" => ann(takes_a_minute),
        POST "/ann/much" => ann(says_much_to_them),
        GET "/ben/much" => ben(says_much_to_them),
    ];

    async fn nobody(_: &Cx) -> Result<(), Refusal> {
        Ok(())
    }
    async fn slow(cx: &Cx, (): ()) -> request::Answer {
        cx.db.rows(&SLOW, &[]).await?;
        nothing()
    }
    /// A row that an old version has left behind.
    async fn early(cx: &Cx, (): ()) -> request::Answer {
        cx.body().await?;
        cx.db.ids::<Vec<i64>>(&OLD, &[]).await?;
        nothing()
    }
    async fn late(cx: &Cx, (): ()) -> request::Answer {
        cx.body().await?;
        changing();
        cx.db.ids::<Vec<i64>>(&OLD, &[]).await?;
        nothing()
    }
    async fn busy(_: &Cx, (): ()) -> request::Answer {
        Err(Fault { why: "begin: too many at a time".into(), passes: true }.into())
    }
    async fn panics(_: &Cx, (): ()) -> request::Answer {
        panic!("as it happens")
    }
    async fn form(cx: &Cx, (): ()) -> request::Answer {
        drop(cx.take_body());
        cx.db.ids::<Vec<i64>>(&OLD, &[]).await?;
        nothing()
    }
    async fn fine(_: &Cx, (): ()) -> request::Answer {
        nothing()
    }
    fn known(cx: &Cx, who: i64) -> Id {
        cx.caller.get_or_init(|| Caller { who: Id(who), by: Known::SignIn(Id(who)) }).who
    }
    async fn ann(cx: &Cx) -> Result<Id, Refusal> {
        Ok(known(cx, 1))
    }
    async fn ben(cx: &Cx) -> Result<Id, Refusal> {
        Ok(known(cx, 2))
    }
    static CAT_IS_BANNED: AtomicBool = AtomicBool::new(false);
    async fn cat(cx: &Cx) -> Result<Id, Refusal> {
        let cat = known(cx, 3);
        if CAT_IS_BANNED.load(Ordering::Relaxed) { Err(token_invalid("Session revoked")) } else { Ok(cat) }
    }
    static LINES: AtomicUsize = AtomicUsize::new(0);
    async fn leaves_a_line(cx: &Cx, (): ()) -> request::Answer {
        let mut query = cx.query();
        let mut seconds = |name| Duration::from_secs(query.maybe_number(name, 0..=60).unwrap_or_default() as u64);
        let (before, after) = (seconds("before"), seconds("after"));
        sleep(before).await;
        if cx.stays_ours() {
            LINES.fetch_add(1, Ordering::Relaxed);
        }
        sleep(after).await;
        nothing()
    }
    /// Two of these are too much.
    const MUCH: usize = MOST_UNREAD * 1024 / 2 + 1024;
    async fn says_much(_: &Cx, (): ()) -> request::Answer {
        request::text(200, "text/plain", "x".repeat(MUCH))
    }
    async fn says_much_to_them(cx: &Cx, _: Id) -> request::Answer {
        says_much(cx, ()).await
    }
    async fn takes_a_moment(_: &Cx, _: Id) -> request::Answer {
        sleep(Duration::from_millis(200)).await;
        nothing()
    }
    async fn takes_a_minute(_: &Cx, _: Id) -> request::Answer {
        sleep(Duration::from_secs(60)).await;
        nothing()
    }
    async fn reads_a_form(cx: &Cx, _: Id) -> request::Answer {
        cx.give_up_turn();
        sleep(Duration::from_millis(200)).await;
        nothing()
    }

    #[tokio::test]
    async fn a_change_that_has_not_begun_can_be_left_to_node() {
        const SENT: &str = r#"{"name": "\u00e9"}"#;
        let Some(app) = App::for_tests() else { return };
        for (path, given_back, with, trouble) in [
            ("/early", true, SENT, Some("1x reading a row: ")),
            ("/panics", true, SENT, Some("1x panicked")),
            ("/late", false, "", Some("1x reading a row: ")),
            // What came with it is gone.
            ("/form", false, "", Some("1x reading a row: ")),
            // Node would do no better.
            ("/busy", false, "", None),
            ("/fine", false, "", None),
        ] {
            let route = ROUTES.iter().find(|r| r.path == path).unwrap();
            let place = Place { route, standing: Standing::new(true) };
            let head = hyper::Request::post(path).header("content-type", "application/json").body(()).unwrap().into_parts().0;
            let status = match change(&place, Cx::new(app.clone(), head, Vec::new(), Upload::read(SENT.into())), &Counted::default()).await {
                Err(body) => {
                    assert!(given_back, "{path}");
                    assert_eq!(body.collect().await.unwrap().to_bytes(), with.as_bytes(), "{path}");
                    None
                }
                Ok(answer) => Some(answer.status().as_u16()),
            };
            let expected = if given_back { None } else { Some(if path == "/fine" { 204 } else { 500 }) };
            assert_eq!(status, expected, "{path}");
            assert_eq!(place.standing.trouble().map(|t| trouble.is_some_and(|begins| t.starts_with(begins))), trouble.map(|_| true), "{path} {:?}", place.standing.trouble());
        }
    }

    #[tokio::test]
    async fn without_node_there_is_an_answer_and_what_went_wrong_is_noted() {
        let Some(app) = App::for_tests() else { return };
        for (path, status, trouble) in
            [("/early", 500, Some("1x reading a row: ")), ("/panics", 500, Some("1x panicked")), ("/busy", 500, None), ("/fine", 204, None)]
        {
            let place = Place { route: ROUTES.iter().find(|r| r.path == path).unwrap(), standing: Standing::new(false) };
            let head = hyper::Request::post(path).header("content-type", "application/json").body(()).unwrap().into_parts().0;
            let answer = at_last(&place, Cx::new(app.clone(), head, Vec::new(), Upload::read("{}".into()))).await;
            assert_eq!(answer.status(), status, "{path}");
            let said = place.standing.trouble();
            assert_eq!(said.as_deref().map(|said| trouble.is_some_and(|begins| said.starts_with(begins))), trouble.map(|_| true), "{path} {said:?}");
        }
    }

    #[tokio::test]
    async fn a_request_that_hangs_holds_up_nobody_else() {
        let Some(app) = App::for_tests() else { return };
        let head = hyper::Request::get("/slow").body(()).unwrap().into_parts().0;
        let place = Place { route: &ROUTES[0], standing: Standing::new(true) };
        assert_eq!(read(&place, Cx::new(app.clone(), head, Vec::new(), Upload::none()), &Counted::default()).await.err().unwrap(), "took too long");
        sleep(Duration::from_millis(20)).await;
        let next = timeout(Duration::from_secs(1), app.db.rows(&QUICK, &[])).await;
        assert!(next.expect("on another connection").is_ok());
    }

    /// Whoever of the two answers leaves the line.
    #[tokio::test(start_paused = true)]
    async fn what_leaves_a_line_leaves_one() {
        let Some(app) = App::for_tests() else { return };
        for (before, after, is_ours) in [(1, 1, true), (4, 9, true), (6, 0, false)] {
            let place = Place { route: ROUTES.iter().find(|r| r.path == "/line").unwrap(), standing: Standing::new(false) };
            let head = hyper::Request::get(format!("/line?before={before}&after={after}")).body(()).unwrap().into_parts().0;
            let answer = read(&place, Cx::new(app.clone(), head, Vec::new(), Upload::none()), &Counted::default()).await;
            assert_eq!(answer.is_ok(), is_ours, "{before} {after}");
            // Ours goes on to its end all the same.
            sleep(Duration::from_secs(60)).await;
            assert_eq!(LINES.swap(0, Ordering::Relaxed), usize::from(is_ours), "{before} {after}");
        }
    }

    /// Ann asks for much and reads nothing of it, and so does somebody unknown.
    #[tokio::test]
    async fn so_much_waits_at_a_time_for_whoever_does_not_read_it() {
        let Some(app) = App::for_tests() else { return };
        let ask = async |method: &str, path: &str, address: &str| {
            let place = Place { route: ROUTES.iter().find(|r| r.path == path && r.method == method).unwrap(), standing: Standing::new(false) };
            let head = hyper::Request::builder().method(method).uri(path).header("x-real-ip", address).body(()).unwrap().into_parts().0;
            at_last(&place, Cx::new(app.clone(), head, Vec::new(), Upload::none())).await
        };
        let (here, there) = ("2001:db8::1", "10.0.0.7");
        for (path, others) in [("/ann/much", "/ben/much"), ("/much", "/ann/much")] {
            let unread = ask("GET", path, here).await;
            assert_eq!(unread.status(), 200, "{path}");
            assert_eq!(ask("GET", path, here).await.status(), 429, "{path}");
            assert_eq!(ask("GET", others, here).await.status(), 200, "{others}");
            drop(unread);
            assert_eq!(ask("GET", path, here).await.status(), 200, "{path}");
        }
        let _unread = [ask("GET", "/ann/much", here).await, ask("GET", "/much", here).await];
        // What is short is always said, and so is that something is done.
        for (method, path, address, status) in
            [("GET", "/ann", here, 204), ("POST", "/ann/much", here, 200), ("GET", "/much", there, 200), ("GET", "/ann/much", there, 429)]
        {
            assert_eq!(ask(method, path, address).await.status(), status, "{method} {path} {address}");
        }
    }

    /// Ann does ten things at once, and Ben one: he doesn't wait for her.
    #[tokio::test]
    async fn so_many_changes_of_one_person_at_a_time() {
        let Some(app) = App::for_tests() else { return };
        let after = async |method: &str, path: &'static str, many: usize| {
            let started = Instant::now();
            let one = async || {
                let route = ROUTES.iter().find(|r| r.path == path && r.method == method).unwrap();
                let head = hyper::Request::builder().method(method).uri(path).body(()).unwrap().into_parts().0;
                let reply = run(route, &Arc::new(Cx::new(app.clone(), head, Vec::new(), Upload::none())), Arc::default(), &Counted::default()).await;
                assert_eq!(reply.ok().unwrap().status, 204);
            };
            // Joined by hand: all of them have to be under way together.
            let mut all: Vec<_> = (0..many).map(|_| Box::pin(one())).collect();
            std::future::poll_fn(|cx| {
                all.retain_mut(|one| one.as_mut().poll(cx).is_pending());
                if all.is_empty() { std::task::Poll::Ready(()) } else { std::task::Poll::Pending }
            })
            .await;
            (started.elapsed().as_millis() / 200) as usize
        };
        for (method, many) in [("POST", 10), ("GET", 20)] {
            let (anns, bens) = join!(after(method, "/ann", many), after(method, "/ben", 1));
            assert_eq!((anns, bens), (3, 1), "times that somebody waited for a moment: {method}");
        }
        // A form that is on its way has none, and who only reads doesn't wait for who changes something.
        assert_eq!(after("POST", "/ann/form", 10).await, 1);
        let (changing, reading) = join!(after("POST", "/ann", 10), after("GET", "/ann", 1));
        assert_eq!((changing, reading), (3, 1));
    }

    /// Ann reads eight things already. When one of them is done it is her turn, as
    /// late as that may be, and Node isn't asked for her. It is if what she asked
    /// for takes long, but that keeps its turn until it is done.
    #[tokio::test(start_paused = true)]
    async fn who_waits_for_a_turn_is_not_left_to_node() {
        let Some(app) = App::for_tests() else { return };
        let ask = async |path: &str| {
            let place = Place { route: ROUTES.iter().find(|r| r.path == path && r.only_reads()).unwrap(), standing: Standing::new(true) };
            let head = hyper::Request::get(path).body(()).unwrap().into_parts().0;
            read(&place, Cx::new(app.clone(), head, Vec::new(), Upload::none()), &Counted::default()).await.map(|answer| answer.status().as_u16())
        };
        let mut eight: Vec<_> = (0..MOST_READS).map(|_| app.reads.now(Id(1)).unwrap()).collect();
        assert_eq!(ask("/ann").await, Ok(429));
        let (told, ()) = join!(ask("/ann"), async {
            sleep(UNTIL_NEXT_READ - Duration::from_millis(100)).await;
            eight.pop();
        });
        assert_eq!(told, Ok(204));
        assert_eq!(ask("/ann/slow").await, Err("took too long".into()));
        assert_eq!(ask("/ann").await, Ok(429));
    }

    /// Cat does six things at once, and is banned while two of them wait.
    #[tokio::test]
    async fn whoever_had_to_wait_is_asked_who_they_are_once_more() {
        let Some(app) = App::for_tests() else { return };
        let ask = async || {
            let route = ROUTES.iter().find(|r| r.path == "/cat").unwrap();
            let head = hyper::Request::post("/cat").body(()).unwrap().into_parts().0;
            let reply = run(route, &Arc::new(Cx::new(app.clone(), head, Vec::new(), Upload::none())), Arc::default(), &Counted::default()).await;
            reply.ok().unwrap().status.as_u16()
        };
        let ban = async {
            sleep(Duration::from_millis(100)).await;
            CAT_IS_BANNED.store(true, Ordering::Relaxed);
        };
        let (a, b, c, d, e, f, ()) = join!(ask(), ask(), ask(), ask(), ask(), ask(), ban);
        assert_eq!([a, b, c, d, e, f], [204, 204, 204, 204, 401, 401]);
    }

    #[tokio::test]
    async fn a_picture_from_elsewhere_can_do_nothing_and_be_kept() {
        let Some(app) = App::for_tests() else { return };
        let answer = |reply| {
            let head = hyper::Request::get("/").body(()).unwrap().into_parts().0;
            finished(&Cx::new(app.clone(), head, Vec::new(), Upload::none()), Instant::now(), reply)
        };
        let said = |answer: &Answer, name| answer.headers().get(name).map(|value| value.to_str().unwrap().to_owned());
        let picture = Picture { kind: "image/png", file: "hello".into() };
        let shown = answer(Reply { picture: Some(picture), kept: Some(60), ..Reply::default() });
        assert_eq!(
            [header::CONTENT_TYPE, header::CACHE_CONTROL, header::X_CONTENT_TYPE_OPTIONS, header::CONTENT_SECURITY_POLICY].map(|name| said(&shown, name).unwrap()),
            ["image/png", "public, max-age=60", "nosniff", "default-src 'none'; sandbox; frame-ancestors 'none'"]
        );
        assert_eq!(shown.into_body().collect().await.unwrap().to_bytes(), "hello");
        let none = answer(Reply { status: hyper::StatusCode::BAD_GATEWAY, kept: Some(60), ..Reply::default() });
        assert_eq!((said(&none, header::CONTENT_TYPE), said(&none, header::CACHE_CONTROL).as_deref()), (None, Some("public, max-age=60")));
        assert_eq!(said(&answer(Reply::default()), header::CACHE_CONTROL).as_deref(), Some("no-store"));
    }

    #[test]
    fn a_path_in_the_log_opens_nothing() {
        for (path, logged) in [
            ("/api/v1/invites/aBcD1234", "/api/v1/invites/[redacted]"),
            ("/api/v1/users/@me/device-tokens/a1b2c3", "/api/v1/users/@me/device-tokens/[redacted]"),
            ("/api/v1/users/@me/device-tokens", "/api/v1/users/@me/device-tokens"),
            ("/api/v1/invites/12345678/x", "/api/v1/invites/[redacted]"),
            ("/api/v1/admin/security/words/some%20word", "/api/v1/admin/security/words/[redacted]"),
            ("/api/v1/admin/security/words", "/api/v1/admin/security/words"),
            ("/api/webhooks/5/aBcD1234", "/api/webhooks/5/[redacted]"),
            ("/api/webhooks/aBcD1234", "/api/webhooks/[redacted]"),
            ("/api/webhooks/aBcD/1234", "/api/webhooks/[redacted]"),
            ("/API/Webhooks/5/aBcD1234", "/API/Webhooks/5/[redacted]"),
            ("//api/webhooks/5/aBcD1234", "//api/webhooks/5/[redacted]"),
            ("/api//webhooks//5//aBcD1234", "/api//webhooks//5/[redacted]"),
            ("//cdn/5/AbCdEfGhIjKlMnOpQrSt-_/a.png", "//cdn/5/[redacted]"),
            ("/api/v1//invites/aBcD1234", "/api/v1//invites/[redacted]"),
            ("/cdn/5/AbCdEfGhIjKlMnOpQrSt-_/a.png", "/cdn/5/[redacted]"),
            ("/api/v1/channels/5/invites", "/api/v1/channels/5/invites"),
            ("/api/v10/webhooks/5/aBcD-_0123456789aBcD0123456789aB", "/api/v10/webhooks/5/[redacted]"),
            ("/api/v1//Webhooks//5//aBcD-_0123456789aBcD0123456789aB", "/api/v1//Webhooks//5//[redacted]"),
            ("/webhooks/5/aBcD-_0123456789aBcD0123456789aB", "/webhooks/5/[redacted]"),
            ("/api/v1/webhooks/5/avatar", "/api/v1/webhooks/5/avatar"),
            ("/api/v1/webhooks/123", "/api/v1/webhooks/123"),
        ] {
            assert_eq!(without_secrets(path), logged);
        }
    }
}
