//! The door: connections come in here, each request goes to whoever answers it.

use crate::app::App;
use crate::download::Pieces;
use crate::here;
use crate::pass_on::{Missing, Node, for_this_connection_only};
use crate::proof;
use crate::request::Cx;
use crate::routes::{Names, Place};
use crate::stuck::Unstuck;
use crate::upload::Upload;
use bytes::Bytes;
use http_body_util::{Either, Full};
use hyper::body::Incoming;
use hyper::header::{HeaderMap, HeaderName, HeaderValue};
use hyper::http::request::Parts;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use std::convert::Infallible;
use std::net::IpAddr;
use std::pin::{Pin, pin};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio::time::{sleep, timeout};
use zk_core::limits::Counted;
use zk_core::random;

/// Caddy keeps a quiet connection for two minutes. It has to be the one that
/// ends it: a request that comes just as we do would be lost.
const QUIET: Duration = Duration::from_secs(150);
/// So much of an answer waits here for whoever takes it, and so long may the
/// head of a request be. Node takes 16 KB.
const WAITS: usize = 128 * 1024;
/// Without a byte of the answer taken. A phone in a tunnel takes a while, and
/// Caddy holds some for it.
const STUCK: Duration = Duration::from_secs(300);

/// Node's, or one from here.
type Answer = Response<Either<Incoming, Either<Full<Bytes>, Pieces>>>;

pub struct Door {
    /// `None`: there is none, and everything is answered here.
    pub node: Option<Node>,
    /// A proxy is in front of us and says whose request it is.
    pub behind_proxy: bool,
    /// `None`: Node answers everything.
    pub app: Option<Arc<App>>,
}

/// Serves until `stop`, then lets what is under way finish, for as long as
/// `patience`. Whether all of it did.
pub async fn serve(listener: TcpListener, door: Door, stop: impl Future<Output = ()>, patience: Duration) -> bool {
    let door = Arc::new(door);
    let (stopping, _) = watch::channel(false);
    let mut stop = pin!(stop);
    let mut told = false;
    loop {
        let accepted = tokio::select! {
            accepted = listener.accept() => accepted,
            () = &mut stop => break,
        };
        match accepted {
            Ok((stream, peer)) => {
                told = false;
                tokio::spawn(connection(stream, peer.ip(), door.clone(), stopping.subscribe()));
            }
            // Too many open files, as a rule. It passes.
            Err(e) => {
                if !told {
                    log!(Error, "cannot take a connection", err = e.to_string());
                    told = true;
                }
                sleep(Duration::from_millis(100)).await;
            }
        }
    }
    drop(listener);
    stopping.send_replace(true);
    if let Some(app) = &door.app {
        app.tasks.wind_down();
    }
    let done = async {
        stopping.closed().await;
        if let Some(app) = &door.app {
            app.tasks.ended().await;
        }
    };
    timeout(patience, done).await.is_ok()
}

async fn connection(stream: TcpStream, peer: IpAddr, door: Arc<Door>, mut stopping: watch::Receiver<bool>) {
    stream.set_nodelay(true).ok();
    let service = service_fn(|request: Request<Incoming>| {
        let only_reads = request.method().is_safe();
        let work = answer(door.clone(), peer, request);
        let work: Pin<Box<dyn Future<Output = Answer> + Send>> = if only_reads {
            Box::pin(work)
        } else {
            // Is done even if nobody waits for it any more, here and in Node.
            // A client can hang up as soon as all is sent: hyper sees that
            // before it asks for the answer, and drops it.
            let work = tokio::spawn(work);
            Box::pin(async { work.await.expect("no panic") })
        };
        async { Ok::<_, Infallible>(work.await) }
    });
    let mut connection = pin!(
        http1::Builder::new()
            .timer(TokioTimer::new())
            .header_read_timeout(QUIET)
            .max_buf_size(WAITS)
            .serve_connection(TokioIo::new(Unstuck::new(stream, STUCK)), service)
    );
    // An error is a client that went away, or one that doesn't speak HTTP and
    // has been told so.
    tokio::select! {
        _ = connection.as_mut() => return,
        _ = stopping.wait_for(|stop| *stop) => {}
    }
    connection.as_mut().graceful_shutdown();
    connection.await.ok();
}

async fn answer(door: Arc<Door>, peer: IpAddr, mut request: Request<Incoming>) -> Answer {
    // Node asks this now and then, to see whether we still answer
    // (apps/api/src/zkServer.ts), and so does scripts/rust.sh.
    if request.uri().path() == "/health/rust" {
        let report = door.app.as_ref().map_or("Everything is passed on to Node\n".into(), |app| app.report());
        let mut answer = Response::new(Either::Right(Either::Left(Full::from(report))));
        // The comparison with Node (apps/api/twin) waits for what goes on behind an answer.
        if cfg!(feature = "stand-in")
            && let Some(app) = &door.app
        {
            answer.headers_mut().insert("x-under-way", app.tasks.under_way().into());
        }
        return answer;
    }
    let address = address(request.headers(), peer, door.behind_proxy);
    // Before ours go in: `Connection` could name those too, and Node would
    // believe X-Forwarded-For instead.
    for_this_connection_only(request.headers_mut());
    request.headers_mut().insert("x-real-ip", address);
    give_id(request.headers_mut());
    let (head, body) = request.into_parts();
    let mut body = Upload::new(body);
    let node = match (&door.node, &door.app) {
        (Some(node), _) => node,
        (None, Some(app)) => return only_here(app, head, body).await,
        (None, None) => return nobody_there(),
    };
    let mut failed = None;
    let counted = Counted::default();
    if let Some(app) = &door.app
        && let Some((place, names)) = app.route(&head, &body)
    {
        let cx = |body| Cx::new(app.clone(), head.clone(), names.clone(), body);
        if place.route.only_reads() {
            let ours = || here::read(place, cx(Upload::none()), &counted);
            let nodes = || async {
                counted.take_back(&app.redis).await;
                node.ask(head.clone(), Upload::none()).await.ok()
            };
            let answer = match ours().await {
                Ok(answer) => proof::proven(place, &head, answer, ours, nodes).await,
                failed => failed,
            };
            match answer {
                Ok(answer) => return from_here(place, answer),
                Err(why) => failed = Some((place, why)),
            }
        } else {
            match here::change(place, cx(body), &counted).await {
                Ok(answer) => return from_here(place, answer),
                Err(whole) => body = whole,
            }
        }
    }
    if let Some(app) = &door.app {
        counted.take_back(&app.redis).await;
    }
    match node.ask(head, body).await {
        Ok(answer) => {
            if let Some((place, why)) = failed
                && !answer.status().is_server_error()
            {
                // Node can do it.
                place.standing.wrong(&why);
            }
            answer.map(Either::Left)
        }
        Err(why) => {
            if let Missing::Node(why) = why {
                log!(Error, "node did not answer", err = why);
            }
            nobody_there()
        }
    }
}

async fn only_here(app: &Arc<App>, head: Parts, body: Upload) -> Answer {
    let cx = |names, body| Cx::new(app.clone(), head.clone(), names, body);
    match app.only_route(&head, &body) {
        Ok((place, names)) => from_here(place, here::at_last(place, cx(names, body)).await),
        Err(why) => here::refused(&cx(Names::new(), body), why).map(Either::Right),
    }
}

/// What Caddy says when nobody is there. The apps know it.
fn nobody_there() -> Answer {
    let mut answer = Response::new(Either::Right(Either::Left(Full::default())));
    *answer.status_mut() = StatusCode::BAD_GATEWAY;
    answer
}

/// In the comparison with Node (apps/api/twin) it says so, too: a trial shows
/// nothing about a request that was left to Node.
fn from_here(place: &Place, answer: proof::Answer) -> Answer {
    let mut answer = answer.map(Either::Right);
    if cfg!(feature = "stand-in") {
        answer.headers_mut().insert("x-answered-here", HeaderValue::from_static(place.route.path));
    }
    answer
}

/// One id for a request in both logs. Caddy's if it sent one that Node takes
/// (apps/api/src/middleware/index.ts).
fn give_id(headers: &mut HeaderMap) {
    const NAME: HeaderName = HeaderName::from_static("x-request-id");
    let fine = |v: &HeaderValue| {
        (1..=64).contains(&v.len()) && v.as_bytes().iter().all(|b| b.is_ascii_alphanumeric() || b"-_".contains(b))
    };
    if !headers.get(&NAME).is_some_and(fine) {
        headers.insert(NAME, HeaderValue::from_str(&random::hex()).expect("hex"));
    }
}

/// Whose request it is, as Node works it out (apps/api/src/lib/request.ts).
/// Only the right end of X-Forwarded-For is the proxy's; the rest is whatever
/// the client wrote.
fn address(headers: &HeaderMap, peer: IpAddr, behind_proxy: bool) -> HeaderValue {
    let real = headers.get("x-real-ip").map(HeaderValue::as_bytes);
    let forwarded = headers.get_all("x-forwarded-for").iter().next_back();
    let last = forwarded.and_then(|v| v.as_bytes().rsplit(|b| *b == b',').next());
    [real, last]
        .into_iter()
        .flatten()
        .map(<[u8]>::trim_ascii)
        .find(|address| behind_proxy && !address.is_empty())
        .and_then(|address| HeaderValue::from_bytes(address).ok())
        .unwrap_or_else(|| HeaderValue::from_str(&peer.to_string()).expect("digits and dots"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::request::{self, MOST_FROM_ONE_ADDRESS, MOST_FROM_STRANGERS, ok_with};
    use crate::routes::{Route, routes};
    use crate::signin::anyone;
    use std::net::SocketAddr;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::sync::{mpsc, oneshot};
    use tokio::time::Instant;

    /// A door in front of a Node that does what the test says: it gets every
    /// connection that is made to it.
    struct Stage {
        door: SocketAddr,
        at_node: mpsc::UnboundedReceiver<TcpStream>,
        stop: oneshot::Sender<()>,
        stopped: tokio::task::JoinHandle<bool>,
    }

    async fn stage() -> Stage {
        stage_with(true).await
    }

    async fn stage_with(behind_proxy: bool) -> Stage {
        let node = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let door = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (address, to) = (door.local_addr().unwrap(), node.local_addr().unwrap());
        let (came, at_node) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            while let Ok((stream, _)) = node.accept().await {
                if came.send(stream).is_err() {
                    return; // nobody there any more
                }
            }
        });
        let (stop, stopping) = oneshot::channel();
        let inside = Door { node: Some(Node::new(to)), behind_proxy, app: None };
        let stopped = tokio::spawn(serve(door, inside, async { stopping.await.unwrap_or(()) }, Duration::from_secs(2)));
        Stage { door: address, at_node, stop, stopped }
    }

    impl Stage {
        async fn client(&self) -> TcpStream {
            TcpStream::connect(self.door).await.unwrap()
        }
    }

    async fn say(to: &mut TcpStream, text: &str) {
        to.write_all(text.replace('\n', "\r\n").as_bytes()).await.unwrap();
    }

    /// Reads until `end` has come: something that is nowhere else, for it may
    /// come in pieces.
    async fn hear(from: &mut TcpStream, end: &str) -> String {
        let mut heard = Vec::new();
        let all = async {
            while !heard.ends_with(end.as_bytes()) {
                assert!(from.read_buf(&mut heard).await.unwrap() > 0, "ended after {:?}", String::from_utf8_lossy(&heard));
            }
        };
        let in_time = timeout(Duration::from_secs(5), all).await.is_ok();
        assert!(in_time, "waited for {end:?}, heard {:?}", String::from_utf8_lossy(&heard));
        String::from_utf8(heard).unwrap()
    }

    /// Whether the other side hangs up soon.
    async fn ends(stream: &mut TcpStream) -> bool {
        let mut rest = Vec::new();
        timeout(Duration::from_secs(1), stream.read_to_end(&mut rest)).await.is_ok()
    }

    #[tokio::test]
    async fn passes_on_all_but_what_is_for_the_next_hop() {
        let mut s = stage().await;
        let mut client = s.client().await;
        say(&mut client, "POST /a%2Fb/c?d=%20e&f HTTP/1.1\nHost: chat.example\nX-Real-IP: 1.2.3.4\nX-Odd: \u{e9}\nTwice: 1\nTwice: 2\n\
            Connection: keep-alive, X-Hop\nX-Hop: 1\nKeep-Alive: timeout=9\nTE: trailers\nExpect: 100-continue\n\
            X-Request-Id: Abc_1-2\nContent-Length: 5\n\n").await;
        assert_eq!(hear(&mut client, "\r\n\r\n").await, "HTTP/1.1 100 Continue\r\n\r\n");
        say(&mut client, "hello").await;
        let mut node = s.at_node.recv().await.unwrap();
        assert_eq!(
            hear(&mut node, "hello").await,
            "POST /a%2Fb/c?d=%20e&f HTTP/1.1\r\nhost: chat.example\r\nx-real-ip: 1.2.3.4\r\nx-odd: \u{e9}\r\ntwice: 1\r\ntwice: 2\r\n\
             content-length: 5\r\nx-request-id: Abc_1-2\r\n\r\nhello"
        );
        say(&mut node, "HTTP/1.1 418 I'm a teapot\nDate: Wed, 23 Dec 2026 06:00:00 GMT\nSet-Cookie: a=1\nSet-Cookie: b=2\n\
            Connection: keep-alive\nKeep-Alive: timeout=5\nTransfer-Encoding: chunked\n\n3\nabc\n2\nde\n0\n\n").await;
        assert_eq!(
            hear(&mut client, "0\r\n\r\n").await,
            "HTTP/1.1 418 I'm a teapot\r\ndate: Wed, 23 Dec 2026 06:00:00 GMT\r\nset-cookie: a=1\r\nset-cookie: b=2\r\n\
             transfer-encoding: chunked\r\n\r\n3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n"
        );
    }

    #[tokio::test]
    async fn says_whose_request_it_is() {
        for (behind_proxy, sent, expected) in [
            (true, "X-Real-IP:  1.2.3.4 \n", "1.2.3.4"),
            (true, "X-Real-IP: 2001:db8::1\nX-Forwarded-For: 9.9.9.9\n", "2001:db8::1"),
            (true, "X-Real-IP: \nX-Forwarded-For: 9.9.9.9, 5.6.7.8\n", "5.6.7.8"),
            (true, "X-Forwarded-For: 9.9.9.9\nX-Forwarded-For: 8.8.8.8,5.6.7.8\n", "5.6.7.8"),
            (true, "X-Forwarded-For: 9.9.9.9,\n", "127.0.0.1"),
            (true, "", "127.0.0.1"),
            (true, "X-Real-IP: 1.2.3.4\nConnection: X-Real-IP\n", "1.2.3.4"),
            // Without a proxy anybody could write these.
            (false, "X-Real-IP: 1.2.3.4\nX-Real-IP: 1.2.3.5\nX-Forwarded-For: 9.9.9.9\n", "127.0.0.1"),
            (false, "Connection: x-real-ip\nX-Forwarded-For: 9.9.9.9\n", "127.0.0.1"),
            (false, "", "127.0.0.1"),
        ] {
            let mut s = stage_with(behind_proxy).await;
            let mut client = s.client().await;
            say(&mut client, &format!("GET / HTTP/1.1\nHost: a\n{sent}\n")).await;
            let asked = hear(&mut s.at_node.recv().await.unwrap(), "\r\n\r\n").await;
            let told: Vec<&str> = asked.lines().filter_map(|l| l.strip_prefix("x-real-ip: ")).collect();
            assert_eq!(told, [expected], "{behind_proxy} {sent}");
        }
    }

    #[tokio::test]
    async fn answers_for_itself_whether_it_answers() {
        let mut s = stage().await;
        s.at_node.close();
        let mut client = s.client().await;
        say(&mut client, "GET /health/rust HTTP/1.1\nHost: a\n\n").await;
        assert!(hear(&mut client, "\r\n\r\nEverything is passed on to Node\n").await.starts_with("HTTP/1.1 200 OK\r\n"));
    }

    #[tokio::test]
    async fn gives_a_request_an_id_unless_it_has_one_node_takes() {
        let mut s = stage().await;
        let mut ids = Vec::new();
        for sent in ["", "X-Request-Id: a b\n", "X-Request-Id: \n", "X-Request-Id: 7\n"] {
            let mut client = s.client().await;
            say(&mut client, &format!("GET / HTTP/1.1\nHost: a\nConnection: close\n{sent}\n")).await;
            let mut node = s.at_node.recv().await.unwrap();
            let asked = hear(&mut node, "\r\n\r\n").await;
            ids.push(asked.split("x-request-id: ").nth(1).unwrap().split("\r\n").next().unwrap().to_owned());
            // This one isn't used again.
            say(&mut node, "HTTP/1.1 204 No Content\nConnection: close\n\n").await;
            assert!(hear(&mut client, "\r\n\r\n").await.starts_with("HTTP/1.1 204 No Content\r\n"));
        }
        assert!(ids[..3].iter().all(|id| id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())), "{ids:?}");
        assert!(ids[0] != ids[1] && ids[1] != ids[2] && ids[3] == "7", "{ids:?}");
    }

    #[tokio::test]
    async fn answers_without_a_body_stay_without() {
        let mut s = stage().await;
        let mut client = s.client().await;
        say(&mut client, "HEAD /file HTTP/1.1\nHost: a\n\n").await;
        let mut node = s.at_node.recv().await.unwrap();
        hear(&mut node, "\r\n\r\n").await;
        say(&mut node, "HTTP/1.1 200 OK\nDate: x\nContent-Length: 12345\n\n").await;
        assert_eq!(hear(&mut client, "\r\n\r\n").await, "HTTP/1.1 200 OK\r\ndate: x\r\ncontent-length: 12345\r\n\r\n");
        // On the same two connections.
        say(&mut client, "GET /file HTTP/1.1\nHost: a\nIf-None-Match: 1\n\n").await;
        hear(&mut node, "\r\n\r\n").await;
        say(&mut node, "HTTP/1.1 304 Not Modified\nDate: x\nETag: 1\n\n").await;
        assert_eq!(hear(&mut client, "\r\n\r\n").await, "HTTP/1.1 304 Not Modified\r\ndate: x\r\netag: 1\r\n\r\n");
        assert!(s.at_node.try_recv().is_err(), "a second connection");
    }

    #[tokio::test]
    async fn asks_again_only_if_nothing_was_sent() {
        let mut s = stage().await;
        let mut client = s.client().await;
        let post = "POST / HTTP/1.1\nHost: a\nContent-Length: 2\n\nhi";
        say(&mut client, post).await;
        let mut first = s.at_node.recv().await.unwrap();
        hear(&mut first, "hi").await;
        say(&mut first, "HTTP/1.1 200 OK\nContent-Length: 1\n\n1").await;
        hear(&mut client, "\r\n\r\n1").await;
        // Node was restarted meanwhile.
        drop(first);
        sleep(Duration::from_millis(20)).await;
        say(&mut client, post).await;
        let mut second = s.at_node.recv().await.unwrap();
        hear(&mut second, "hi").await;
        say(&mut second, "HTTP/1.1 200 OK\nContent-Length: 1\n\n2").await;
        hear(&mut client, "\r\n\r\n2").await;
        // And now while it was working on this one.
        say(&mut client, post).await;
        hear(&mut second, "hi").await;
        drop(second);
        assert!(hear(&mut client, "\r\n\r\n").await.starts_with("HTTP/1.1 502 Bad Gateway\r\n"));
        sleep(Duration::from_millis(50)).await;
        assert!(s.at_node.try_recv().is_err(), "asked twice");
    }

    #[tokio::test]
    async fn asks_on_a_new_connection_after_a_pause() {
        let mut s = stage().await;
        let mut client = s.client().await;
        let mut connections = Vec::new();
        for _ in 0..2 {
            say(&mut client, "GET / HTTP/1.1\nHost: a\n\n").await;
            let mut node = timeout(Duration::from_secs(1), s.at_node.recv()).await.expect("a new one").unwrap();
            hear(&mut node, "\r\n\r\n").await;
            say(&mut node, "HTTP/1.1 204 No Content\n\n").await;
            hear(&mut client, "\r\n\r\n").await;
            connections.push(node);
            sleep(Duration::from_millis(1100)).await;
        }
    }

    /// Node answers as soon as it knows, reads on for half a second, and
    /// hangs up.
    #[tokio::test]
    async fn a_refusal_gets_through_while_the_upload_still_comes() {
        let mut s = stage().await;
        let mut client = s.client().await;
        let started = Instant::now();
        say(&mut client, "POST /big HTTP/1.1\nHost: a\nContent-Length: 1000000000\n\n").await;
        let mut node = s.at_node.recv().await.unwrap();
        hear(&mut node, "\r\n\r\n").await;
        let refusing = tokio::spawn(async move {
            say(&mut node, "HTTP/1.1 413 Payload Too Large\nContent-Length: 6\nConnection: close\n\ntoo big").await;
            let mut rest = [0; 65_536];
            timeout(Duration::from_millis(500), async { while node.read(&mut rest).await.is_ok_and(|n| n > 0) {} }).await.ok();
        });
        // As slow as a phone: all of it would take a day.
        let (mut read, mut write) = client.into_split();
        let sending = tokio::spawn(async move {
            while write.write_all(&[7; 10_000]).await.is_ok() {
                sleep(Duration::from_millis(1)).await;
            }
        });
        let mut heard = Vec::new();
        timeout(Duration::from_secs(5), read.read_to_end(&mut heard)).await.unwrap().ok();
        assert!(String::from_utf8(heard).unwrap().contains("413 Payload Too Large"), "no answer");
        // And then it isn't taken for ever.
        timeout(Duration::from_secs(3), sending).await.expect("still taken").unwrap();
        assert!(started.elapsed() < Duration::from_secs(3));
        refusing.await.unwrap();
    }

    #[tokio::test]
    async fn never_holds_more_of_a_body_than_the_slower_side_takes() {
        let mut s = stage().await;
        let mut client = s.client().await;
        say(&mut client, "POST /1 HTTP/1.1\nHost: a\nContent-Length: 1000000000\n\n").await;
        let _node = s.at_node.recv().await.unwrap();
        let up = taken(&mut client).await;
        let mut client = s.client().await;
        say(&mut client, "GET /2 HTTP/1.1\nHost: a\n\n").await;
        let mut node = s.at_node.recv().await.unwrap();
        say(&mut node, "HTTP/1.1 200 OK\nContent-Length: 1000000000\n\n").await;
        let down = taken(&mut node).await;
        // The rest of it lies in the sockets.
        assert!(up < 40_000_000 && down < 40_000_000, "{up} bytes up, {down} down");
    }

    /// How much can be written before nobody takes any more.
    async fn taken(stream: &mut TcpStream) -> usize {
        let mut all = 0;
        while let Ok(n) = timeout(Duration::from_millis(200), stream.write(&[7; 100_000])).await {
            all += n.unwrap();
        }
        all
    }

    /// Who says nothing, who never comes to the end of what they ask, and who takes
    /// nothing of the answer.
    #[tokio::test]
    async fn nobody_is_waited_for_without_end() {
        let mut s = stage().await;
        let (silent, mut slow, mut deaf) = (s.client().await, s.client().await, s.client().await);
        say(&mut slow, "GET / HTTP/1.1\nHost: a\n").await;
        say(&mut deaf, "GET / HTTP/1.1\nHost: a\n\n").await;
        let mut node = s.at_node.recv().await.unwrap();
        say(&mut node, "HTTP/1.1 200 OK\nContent-Length: 1000000000\n\n").await;
        // Until nothing more fits in between: with the clock stopped that would count as no time.
        while timeout(Duration::from_millis(500), node.write_all(&[7; 100_000])).await.is_ok() {}
        tokio::time::pause();
        let since = Instant::now();
        for mut client in [silent, slow] {
            assert!(timeout(QUIET * 2, client.read_to_end(&mut Vec::new())).await.is_ok());
            // No sooner than Caddy would.
            assert!(since.elapsed() > Duration::from_secs(120));
        }
        let answers = async { while node.write_all(&[7; 100_000]).await.is_ok() {} };
        assert!(timeout(STUCK * 2, answers).await.is_ok());
    }

    #[tokio::test]
    async fn node_hears_when_a_client_gives_up() {
        let mut s = stage().await;
        // In the middle of an upload …
        let mut client = s.client().await;
        say(&mut client, "POST / HTTP/1.1\nHost: a\nContent-Length: 100\n\nhalf").await;
        let mut node = s.at_node.recv().await.unwrap();
        hear(&mut node, "half").await;
        drop(client);
        assert!(ends(&mut node).await, "the upload goes on");
        // … while it waits …
        let mut client = s.client().await;
        say(&mut client, "GET / HTTP/1.1\nHost: a\n\n").await;
        let mut node = s.at_node.recv().await.unwrap();
        hear(&mut node, "\r\n\r\n").await;
        drop(client);
        assert!(ends(&mut node).await, "still asked");
        // … and in the middle of the answer.
        let mut client = s.client().await;
        say(&mut client, "GET / HTTP/1.1\nHost: a\n\n").await;
        let mut node = s.at_node.recv().await.unwrap();
        hear(&mut node, "\r\n\r\n").await;
        say(&mut node, "HTTP/1.1 200 OK\nContent-Length: 1000000000\n\nhalf").await;
        hear(&mut client, "half").await;
        drop(client);
        let ended = async { while node.write_all(&[7; 10_000]).await.is_ok() {} };
        assert!(timeout(Duration::from_secs(1), ended).await.is_ok(), "the download goes on");
    }

    #[tokio::test]
    async fn does_what_was_asked_by_a_client_that_is_gone() {
        let mut s = stage().await;
        let mut client = s.client().await;
        say(&mut client, "POST / HTTP/1.1\nHost: a\nContent-Length: 5\n\nhello").await;
        drop(client);
        let node = timeout(Duration::from_secs(1), s.at_node.recv()).await;
        hear(&mut node.expect("node hears nothing of it").unwrap(), "hello").await;
    }

    #[tokio::test]
    async fn an_answer_cut_short_is_not_made_whole() {
        let mut s = stage().await;
        for head in ["Content-Length: 100", "Transfer-Encoding: chunked"] {
            let mut client = s.client().await;
            say(&mut client, "GET / HTTP/1.1\nHost: a\n\n").await;
            let mut node = s.at_node.recv().await.unwrap();
            hear(&mut node, "\r\n\r\n").await;
            say(&mut node, &format!("HTTP/1.1 200 OK\n{head}\n\n4\nhalf\n")).await;
            drop(node);
            let mut heard = Vec::new();
            timeout(Duration::from_secs(2), client.read_to_end(&mut heard)).await.expect("it ends").ok();
            let heard = String::from_utf8(heard).unwrap();
            assert!(heard.contains("half") && !heard.ends_with("0\r\n\r\n"), "{heard:?}");
        }
    }

    #[tokio::test]
    async fn says_so_when_node_is_away() {
        let mut s = stage().await;
        s.at_node.close();
        let mut client = s.client().await;
        say(&mut client, "GET / HTTP/1.1\nHost: a\n\n").await;
        let answer = hear(&mut client, "\r\n\r\n").await;
        assert!(answer.starts_with("HTTP/1.1 502 Bad Gateway\r\n") && answer.contains("content-length: 0"), "{answer}");
    }

    async fn fine(_: &Cx, (): ()) -> request::Answer {
        ok_with("is", &"fine")
    }
    async fn reads(cx: &Cx, (): ()) -> request::Answer {
        ok_with("is", &cx.body_or_none().await?.maybe_text("is", 1..=10))
    }
    async fn sends(cx: &Cx, (): ()) -> request::Answer {
        ok_with("is", &cx.form(0).await?.text("is"))
    }
    async fn panics(_: &Cx, (): ()) -> request::Answer {
        panic!("as it happens")
    }
    const ROUTES: &[Route] = routes![
        GET "/fine" => anyone(fine),
        POST "/fine" => anyone(fine),
        POST "/reads" => anyone(reads),
        POST "/sends" => anyone(sends),
        GET "/panics" => anyone(panics),
        DELETE "/panics" => anyone(panics),
    ];

    /// Without Node.
    async fn client_of(app: &Arc<App>) -> TcpStream {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
        let door = Door { node: None, behind_proxy: false, app: Some(app.clone()) };
        tokio::spawn(serve(listener, door, std::future::pending(), Duration::ZERO));
        client
    }

    #[tokio::test]
    async fn without_node_there_is_an_answer_to_everything() {
        const NOWHERE: (&str, &str) = ("404 Not Found", r#"{"error":{"code":"NOT_FOUND","message":"Not found"}}"#);
        const BROKEN: (&str, &str) = ("500 Internal Server Error", r#"{"error":{"code":"INTERNAL","message":"Internal server error"}}"#);
        let Some(app) = App::with_routes(ROUTES) else { return };
        // All of it on one connection, so each answer has to end where it ends.
        let mut client = client_of(&app).await;
        let mut ask = async |asked: &str, (status, body): (&str, &str)| {
            say(&mut client, &format!("{asked}\n\n").replacen('\n', " HTTP/1.1\nHost: a\n", 1)).await;
            let answer = hear(&mut client, if body.is_empty() { "\r\n\r\n" } else { body }).await;
            assert!(answer.starts_with(&format!("HTTP/1.1 {status}\r\n")), "{asked}: {answer}");
            answer
        };
        let fine = ("200 OK", r#"{"is":"fine"}"#);
        let answer = ask("GET /fine", fine).await;
        assert!(answer.contains("\r\nx-content-type-options: nosniff\r\n"));
        // The apps see by it how wrong their own clock is.
        assert!(answer.contains(" GMT\r\n") && answer.contains("\r\ndate: "), "{answer}");
        // Node takes as much before the body.
        ask(&format!("GET /fine\nCookie: {}", "x".repeat(16_000)), fine).await;
        assert!(ask("HEAD /fine", ("200 OK", "")).await.contains("\r\ncontent-length: 13\r\n"));
        for asked in ["GET /", "GET /fine/", "GET /f%69ne", "PATCH /fine", "OPTIONS /fine", "POST /nowhere", "GET /health"] {
            ask(asked, NOWHERE).await;
        }
        ask("GET /panics", BROKEN).await;
        // Without a number of its own it can make no ids.
        let later = r#"{"error":{"code":"SERVICE_UNAVAILABLE","message":"Nothing can be saved right now. Please try again in a moment."}}"#;
        ask("POST /fine", ("503 Service Unavailable", later)).await;
        app.ids.take(600);
        ask("POST /fine", fine).await;
        // Some programs for Windows begin with a mark that says which bytes come first.
        ask("POST /reads\nContent-Length: 16\n\n\u{FEFF}{\"is\":\"fine\"}", fine).await;
        // Redis is away: nobody else can take the number, and there is no Node to do it.
        app.ids.run_out();
        ask("POST /fine", fine).await;
        ask("DELETE /panics", BROKEN).await;
        let large = r#"{"error":{"code":"PAYLOAD_TOO_LARGE","message":"Request body too large"}}"#;
        ask("POST /fine\nContent-Length: 8388609", ("413 Payload Too Large", large)).await;
    }

    /// Many programs don't say how long it is, and mean no more by it.
    #[tokio::test]
    async fn a_body_is_long_once_more_than_a_little_has_come() {
        let Some(app) = App::with_routes(ROUTES) else { return };
        app.ids.take(600);
        let _all = app.from_strangers.try_acquire_many(MOST_FROM_STRANGERS as u32).unwrap();
        for (length, status) in [(65_536, "200 OK"), (65_537, "429 Too Many Requests")] {
            let mut client = client_of(&app).await;
            let body = " ".repeat(length);
            say(&mut client, &format!("POST /reads HTTP/1.1\nHost: a\nTransfer-Encoding: chunked\n\n{length:x}\n{body}\n0\n\n")).await;
            let answer = hear(&mut client, "}").await;
            assert!(answer.starts_with(&format!("HTTP/1.1 {status}\r\n")), "{length}: {answer}");
        }
    }

    /// For one that doesn't come to an end, or breaks off, as well.
    #[tokio::test]
    async fn a_long_body_has_its_place_for_as_long_as_it_comes() {
        let Some(app) = App::with_routes(ROUTES) else { return };
        app.ids.take(600);
        let begun = async || {
            let mut client = client_of(&app).await;
            say(&mut client, &format!("POST /reads HTTP/1.1\nHost: a\nContent-Length: 65538\n\n{}", " ".repeat(65_537))).await;
            client
        };
        let taken = async |places: usize| {
            let soon = async { while app.from_strangers.available_permits() != MOST_FROM_STRANGERS - places { sleep(Duration::from_millis(1)).await } };
            assert!(timeout(Duration::from_secs(5), soon).await.is_ok(), "{places}");
        };
        let mut slow = Vec::new();
        for so_many in 1..=MOST_FROM_ONE_ADDRESS {
            slow.push(begun().await);
            taken(so_many).await;
        }
        assert!(hear(&mut begun().await, "}").await.starts_with("HTTP/1.1 429 "));
        say(&mut slow[0], " ").await;
        assert!(hear(&mut slow[0], "}").await.starts_with("HTTP/1.1 200 "));
        taken(MOST_FROM_ONE_ADDRESS - 1).await;
        drop(slow);
        taken(0).await;
    }

    /// From a train, say.
    #[tokio::test]
    async fn a_body_may_take_its_time() {
        let Some(app) = App::with_routes(ROUTES) else { return };
        app.ids.take(600);
        for (minutes, begins, ends) in [
            (4, "POST /reads HTTP/1.1\nHost: a\nContent-Length: 13\n\n{\"is\":", "\"fine\"}"),
            (14, "POST /sends HTTP/1.1\nHost: a\nContent-Type: multipart/form-data; boundary=b\nContent-Length: 61\n\n--b\nContent-Disposition: form-data; name=\"is\"\n\nfi", "ne\n--b--"),
        ] {
            let mut client = client_of(&app).await;
            say(&mut client, begins).await;
            tokio::time::pause();
            sleep(Duration::from_secs(minutes * 60)).await;
            tokio::time::resume();
            say(&mut client, ends).await;
            assert!(hear(&mut client, "}").await.ends_with(r#"{"is":"fine"}"#));
        }
    }

    #[tokio::test]
    async fn finishes_what_is_under_way_before_it_stops() {
        let mut s = stage().await;
        let mut quiet = s.client().await;
        say(&mut quiet, "GET /1 HTTP/1.1\nHost: a\n\n").await;
        let mut node = s.at_node.recv().await.unwrap();
        hear(&mut node, "\r\n\r\n").await;
        say(&mut node, "HTTP/1.1 200 OK\nContent-Length: 1\n\n1").await;
        hear(&mut quiet, "\r\n\r\n1").await;
        let mut busy = s.client().await;
        say(&mut busy, "GET /2 HTTP/1.1\nHost: a\n\n").await;
        hear(&mut node, "\r\n\r\n").await;
        s.stop.send(()).unwrap();
        assert!(ends(&mut quiet).await, "a quiet connection holds it up");
        assert!(TcpStream::connect(s.door).await.is_err(), "still open");
        say(&mut node, "HTTP/1.1 200 OK\nContent-Length: 1\n\n2").await;
        assert!(hear(&mut busy, "\r\n\r\n2").await.contains("connection: close"));
        assert!(s.stopped.await.unwrap());
    }
}
