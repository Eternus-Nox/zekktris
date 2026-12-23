//! What isn't answered here goes on to Node, and Node's answer back.
//!
//! Bodies are never held, in either direction: they flow as fast as the slower
//! side takes them.

use bytes::Bytes;
use http_body_util::BodyExt as _;
use hyper::body::{Body, Frame, Incoming, SizeHint};
use hyper::client::conn::http1::{SendRequest, handshake};
use hyper::header::{self, HeaderMap, HeaderName, HeaderValue};
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Mutex;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use tokio::net::TcpStream;
use tokio::time::timeout;

/// Node hangs up on a quiet connection after five seconds. A request that is
/// sent just then is lost.
const QUIET: Duration = Duration::from_secs(4);
const CONNECT: Duration = Duration::from_secs(5);

/// Node may refuse an upload before all of it is here. Whoever sends it hears
/// that only if the rest is still taken for a moment: as long, and as much, as
/// Node itself does.
const REST: Duration = Duration::from_millis(500);
const MOST_REST: usize = 64 * 1024 * 1024;

/// Why there is no answer.
#[derive(Debug)]
pub enum Missing {
    /// The client went away in the middle of what it was sending.
    Client,
    Node(String),
}

impl Missing {
    fn because(e: hyper::Error) -> Missing {
        if e.is_user() { Missing::Client } else { Missing::Node(e.to_string()) }
    }
}

pub struct Node {
    address: SocketAddr,
    /// Connections, and since when nothing was asked on them.
    kept: Mutex<Vec<(SendRequest<Upload>, Instant)>>,
}

impl Node {
    pub fn new(address: SocketAddr) -> Node {
        Node { address, kept: Mutex::default() }
    }

    /// Node's answer. An error if there is none; whether Node has begun to do
    /// what was asked is unknown then, so nobody may ask again.
    pub async fn ask(&self, request: Request<Incoming>) -> Result<Response<Incoming>, Missing> {
        let mut request = request.map(|body| Upload(Some(body)));
        // Node wants the path alone, whatever way it was asked for.
        *request.uri_mut() = request.uri().path_and_query().map_or_else(Default::default, |p| p.clone().into());
        for_this_connection_only(request.headers_mut());
        // Answered here already: the body is being asked for.
        request.headers_mut().remove(header::EXPECT);
        give_id(request.headers_mut());
        while let Some(mut node) = self.kept() {
            match node.try_send_request(request).await {
                Ok(answer) => return Ok(self.answered(node, answer)),
                // It was closed before anything was sent on it.
                Err(mut e) => request = e.take_message().ok_or_else(|| Missing::because(e.into_error()))?,
            }
        }
        let mut node = self.connect().await.map_err(Missing::Node)?;
        let answer = node.try_send_request(request).await.map_err(|e| Missing::because(e.into_error()))?;
        Ok(self.answered(node, answer))
    }

    fn answered(&self, node: SendRequest<Upload>, mut answer: Response<Incoming>) -> Response<Incoming> {
        for_this_connection_only(answer.headers_mut());
        self.kept.lock().expect("never poisoned").push((node, Instant::now()));
        answer
    }

    /// A connection on which the last answer has ended.
    fn kept(&self) -> Option<SendRequest<Upload>> {
        let mut kept = self.kept.lock().expect("never poisoned");
        kept.retain(|(node, since)| !node.is_closed() && since.elapsed() < QUIET);
        let at = kept.iter().rposition(|(node, _)| node.is_ready())?;
        Some(kept.swap_remove(at).0)
    }

    async fn connect(&self) -> Result<SendRequest<Upload>, String> {
        let stream = timeout(CONNECT, TcpStream::connect(self.address)).await.map_err(|_| "no answer")?.map_err(|e| e.to_string())?;
        stream.set_nodelay(true).map_err(|e| e.to_string())?;
        let (node, connection) = handshake(TokioIo::new(stream)).await.map_err(|e| e.to_string())?;
        // Ends with the connection. Whoever waits for an answer gets the error.
        tokio::spawn(async move { connection.await.ok() });
        Ok(node)
    }
}

/// Takes out what is meant for the next hop alone.
fn for_this_connection_only(headers: &mut HeaderMap) {
    let named: Vec<HeaderName> = headers
        .get_all(header::CONNECTION)
        .iter()
        .flat_map(|v| v.as_bytes().split(|b| *b == b','))
        .filter_map(|name| HeaderName::from_bytes(name.trim_ascii()).ok())
        .collect();
    for name in named {
        headers.remove(name);
    }
    for name in ["connection", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"] {
        headers.remove(name);
    }
}

/// One id for a request in both logs. Caddy's if it sent one that Node takes
/// (apps/api/src/middleware/index.ts).
fn give_id(headers: &mut HeaderMap) {
    const NAME: HeaderName = HeaderName::from_static("x-request-id");
    let fine = |v: &HeaderValue| {
        (1..=64).contains(&v.len()) && v.as_bytes().iter().all(|b| b.is_ascii_alphanumeric() || b"-_".contains(b))
    };
    if !headers.get(&NAME).is_some_and(fine) {
        let mut random = [0u8; 16];
        getrandom::fill(&mut random).expect("random numbers");
        let id: String = random.iter().map(|b| format!("{b:02x}")).collect();
        headers.insert(NAME, HeaderValue::from_str(&id).expect("hex"));
    }
}

/// What the client sends, on its way to Node.
pub struct Upload(Option<Incoming>);

impl Body for Upload {
    type Data = Bytes;
    type Error = hyper::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, hyper::Error>>> {
        self.0.as_mut().map_or(Poll::Ready(None), |body| Pin::new(body).poll_frame(cx))
    }

    fn is_end_stream(&self) -> bool {
        self.0.as_ref().is_none_or(Body::is_end_stream)
    }

    fn size_hint(&self) -> SizeHint {
        self.0.as_ref().map_or(SizeHint::with_exact(0), Body::size_hint)
    }
}

/// Node takes no more of it.
impl Drop for Upload {
    fn drop(&mut self) {
        let Some(mut body) = self.0.take().filter(|b| !b.is_end_stream()) else { return };
        tokio::spawn(async move {
            let mut left = MOST_REST;
            let rest = async {
                while let Some(Ok(frame)) = body.frame().await {
                    let Some(l) = left.checked_sub(frame.data_ref().map_or(0, Bytes::len)) else { break };
                    left = l;
                }
            };
            timeout(REST, rest).await.ok();
        });
    }
}
