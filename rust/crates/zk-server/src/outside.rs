//! Asking servers elsewhere, over https (apps/api/src/lib/publicHttp.ts and
//! publicPost.ts).
//!
//! Which ones is often up to other people: a browser says itself where its
//! notifications go. Such a server must not be one in here, and must not hold
//! us up. So only public addresses are asked, by what the name leads to in the
//! moment of connecting. Nobody is followed to another address, every request
//! has an end, and little is read of an answer. A server of our own may be
//! next door: that one has a way to be asked too.

use crate::upload::all_of;
use bytes::Bytes;
use http_body_util::Full;
use hyper::body::Incoming;
use hyper::client::conn::{http1, http2};
use hyper::header::{HOST, HeaderMap, HeaderName, HeaderValue};
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::{TokioExecutor, TokioIo, TokioTimer};
use rustls::pki_types::pem::PemObject as _;
use rustls::pki_types::{CertificateDer, ServerName};
use rustls::{ClientConfig, RootCertStore};
use std::net::IpAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{TcpStream, lookup_host};
use tokio::task::AbortHandle;
use tokio::time::{Instant, sleep, timeout, timeout_at};
use tokio_rustls::TlsConnector;
use tokio_rustls::client::TlsStream;
use url::{Host, Url};

/// Until a connection is there, with the search for the address.
const CONNECT: Duration = Duration::from_millis(6500);
/// For one address, when there may be others.
const ONE_ADDRESS: Duration = Duration::from_secs(2);
const LONGEST_HEAD: usize = 16 * 1024;
const LONGEST_ANSWER: usize = 16 * 1024;
/// How long a connection waits for the next request, and how many do. Many
/// servers close theirs after two seconds: what is sent then gets lost.
const KEPT_FOR: Duration = Duration::from_secs(1);
const MOST_KEPT: usize = 64;

/// Where other protocols live, whose servers might take a request for commands
/// (https://fetch.spec.whatwg.org/#port-blocking).
const OTHER_PROTOCOLS: [u16; 82] = [
    1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139,
    143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659,
    4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
];

/// Why there is no answer. Nothing in it says whom we asked: that may be a
/// secret.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Why {
    NotAllowed,
    NoAddress,
    Unreachable,
    NotTrusted,
    Broken,
    TooSlow,
}

impl Why {
    pub fn as_str(self) -> &'static str {
        match self {
            Why::NotAllowed => "not an address to ask",
            Why::NoAddress => "no address",
            Why::Unreachable => "unreachable",
            Why::NotTrusted => "no secure connection",
            Why::Broken => "broke off",
            Why::TooSlow => "took too long",
        }
    }
}

#[derive(Debug)]
pub struct Answered {
    pub status: StatusCode,
    /// Empty if it was too long, or didn't end.
    pub body: Bytes,
}

pub type Many = http2::SendRequest<Full<Bytes>>;

pub struct Outside {
    one_at_a_time: TlsConnector,
    many_at_once: TlsConnector,
    kept: Arc<Mutex<Vec<Kept>>>,
    #[cfg(any(test, feature = "stand-in"))]
    stand_in: Option<std::net::SocketAddr>,
}

/// A connection. It closes when it is dropped.
struct Line {
    sender: http1::SendRequest<Full<Bytes>>,
    work: AbortHandle,
}

impl Line {
    async fn on(stream: impl AsyncRead + AsyncWrite + Unpin + Send + 'static) -> Result<Line, Why> {
        let connecting = http1::Builder::new().max_buf_size(LONGEST_HEAD).handshake(TokioIo::new(stream)).await;
        let (sender, connection) = connecting.map_err(|_| Why::Broken)?;
        // Whoever waits for an answer gets the error.
        let work = tokio::spawn(async move { connection.await.ok() }).abort_handle();
        Ok(Line { sender, work })
    }
}

impl Drop for Line {
    fn drop(&mut self) {
        self.work.abort();
    }
}

struct Kept {
    origin: String,
    line: Line,
    since: Instant,
}

impl Outside {
    /// `trusted`: see `AppConfig`.
    pub fn new(trusted: Option<&str>) -> Outside {
        let mut roots = RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
        if let Some(file) = trusted {
            match CertificateDer::pem_file_iter(file) {
                Ok(certificates) => roots.add_parsable_certificates(certificates.flatten()),
                Err(e) => {
                    log!(Warn, "cannot read NODE_EXTRA_CA_CERTS", err = e.to_string());
                    (0, 0)
                }
            };
        }
        let roots = Arc::new(roots);
        let connector = |protocol: &[u8]| {
            let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
            let config = ClientConfig::builder_with_provider(provider).with_safe_default_protocol_versions().expect("it has them all");
            let mut config = config.with_root_certificates(roots.clone()).with_no_client_auth();
            config.alpn_protocols = vec![protocol.to_vec()];
            TlsConnector::from(Arc::new(config))
        };
        Outside {
            one_at_a_time: connector(b"http/1.1"),
            many_at_once: connector(b"h2"),
            kept: Arc::default(),
            #[cfg(any(test, feature = "stand-in"))]
            stand_in: std::env::var("ZK_STAND_IN").ok().and_then(|address| address.parse().ok()),
        }
    }

    /// To an address that somebody else chose, if it is one in the internet.
    /// `patience` is for all of it.
    pub async fn post(&self, to: &Url, headers: &[(HeaderName, &str)], body: Bytes, patience: Duration) -> Result<Answered, Why> {
        let until = Instant::now() + patience;
        let request = request(to, headers, body).filter(|_| to.scheme() == "https").ok_or(Why::NotAllowed)?;
        let origin = to.origin().ascii_serialization();
        let (line, answer) = timeout_at(until, self.ask(to, &origin, request)).await.map_err(|_| Why::TooSlow)??;
        let status = answer.status();
        let stays = stays_open(answer.headers());
        let Ok(Some(body)) = timeout_at(until, body_of(answer)).await else {
            return Ok(Answered { status, body: Bytes::new() });
        };
        if stays {
            self.keep(Kept { origin, line, since: Instant::now() });
        }
        Ok(Answered { status, body })
    }

    /// To a server that we chose. It may be next door, and without encryption.
    pub async fn post_to_ours(&self, to: &Url, headers: &[(HeaderName, &str)], body: Bytes, patience: Duration) -> Result<Answered, Why> {
        let request = request(to, headers, body).ok_or(Why::NotAllowed)?;
        let answered = async {
            let found = self.addresses(to).await?;
            let mut line = match to.scheme() {
                "https" => Line::on(self.secure(&self.one_at_a_time, to, found).await?).await?,
                _ => Line::on(reach(found, to.port().unwrap_or(80)).await?).await?,
            };
            let answer = line.sender.send_request(request).await.map_err(|_| Why::Broken)?;
            Ok(Answered { status: answer.status(), body: body_of(answer).await.unwrap_or_default() })
        };
        timeout(patience, answered).await.map_err(|_| Why::TooSlow)?
    }

    async fn ask(
        &self,
        to: &Url,
        origin: &str,
        mut request: Request<Full<Bytes>>,
    ) -> Result<(Line, Response<Incoming>), Why> {
        while let Some(mut line) = self.kept(origin) {
            match line.sender.try_send_request(request).await {
                Ok(answer) => return Ok((line, answer)),
                // Never a second time, unless it closed before anything was sent.
                Err(mut e) => request = e.take_message().ok_or(Why::Broken)?,
            }
        }
        let mut line = timeout(CONNECT, self.connect(to)).await.map_err(|_| Why::TooSlow)??;
        let answer = line.sender.send_request(request).await.map_err(|_| Why::Broken)?;
        Ok((line, answer))
    }

    fn keep(&self, line: Kept) {
        let mut kept = self.kept.lock().expect("never poisoned");
        if kept.len() >= MOST_KEPT {
            kept.remove(0);
        }
        kept.push(line);
        drop(kept);
        let all = self.kept.clone();
        tokio::spawn(async move {
            sleep(KEPT_FOR).await;
            all.lock().expect("never poisoned").retain(|k| k.since.elapsed() < KEPT_FOR);
        });
    }

    /// The one used last, so that those nobody needs run out.
    fn kept(&self, origin: &str) -> Option<Line> {
        let mut kept = self.kept.lock().expect("never poisoned");
        kept.retain(|k| !k.line.sender.is_closed() && k.since.elapsed() < KEPT_FOR);
        let at = kept.iter().rposition(|k| k.origin == origin && k.line.sender.is_ready())?;
        Some(kept.remove(at).line)
    }

    async fn connect(&self, to: &Url) -> Result<Line, Why> {
        let mut found = self.addresses(to).await?;
        found.retain(is_public);
        Line::on(self.secure(&self.one_at_a_time, to, found).await?).await
    }

    /// A connection to a server that we chose, for as many requests at once as
    /// one likes (HTTP/2). It closes with the last of its clones.
    pub async fn open(&self, to: &Url) -> Result<Many, Why> {
        let secure = async { self.secure(&self.many_at_once, to, self.addresses(to).await?).await };
        let stream = timeout(CONNECT, secure).await.map_err(|_| Why::TooSlow)??;
        let mut http = http2::Builder::new(TokioExecutor::new());
        // Whoever waits for an answer learns that the line is dead.
        http.timer(TokioTimer::new()).keep_alive_interval(Duration::from_secs(20)).keep_alive_timeout(Duration::from_secs(10));
        let (sender, connection) = http.handshake(TokioIo::new(stream)).await.map_err(|_| Why::Broken)?;
        tokio::spawn(async move { connection.await.ok() });
        Ok(sender)
    }

    async fn addresses(&self, of: &Url) -> Result<Vec<IpAddr>, Why> {
        match of.host().ok_or(Why::NotAllowed)? {
            #[cfg(any(test, feature = "stand-in"))]
            Host::Domain(name) if self.stand_in.is_some() => Ok(addresses_in(name)),
            Host::Domain(name) => Ok(lookup_host((name, 443)).await.map_err(|_| Why::NoAddress)?.map(|a| a.ip()).collect()),
            Host::Ipv4(ip) => Ok(vec![ip.into()]),
            Host::Ipv6(ip) => Ok(vec![ip.into()]),
        }
    }

    async fn secure(&self, tls: &TlsConnector, to: &Url, found: Vec<IpAddr>) -> Result<TlsStream<TcpStream>, Why> {
        let name = match to.host().ok_or(Why::NotAllowed)? {
            Host::Domain(name) => ServerName::try_from(name.to_owned()).map_err(|_| Why::NotAllowed)?,
            Host::Ipv4(ip) => ServerName::from(IpAddr::V4(ip)),
            Host::Ipv6(ip) => ServerName::from(IpAddr::V6(ip)),
        };
        let port = to.port().unwrap_or(443);
        #[cfg(any(test, feature = "stand-in"))]
        let (found, port) = match self.stand_in {
            Some(stand_in) if !found.is_empty() => (vec![stand_in.ip()], stand_in.port()),
            _ => (found, port),
        };
        tls.connect(name, reach(found, port).await?).await.map_err(|_| Why::NotTrusted)
    }
}

async fn reach(mut found: Vec<IpAddr>, port: u16) -> Result<TcpStream, Why> {
    if found.is_empty() {
        return Err(Why::NoAddress);
    }
    // Many containers only seem to have IPv6.
    found.sort_by_key(IpAddr::is_ipv6);
    for ip in found {
        if let Ok(Ok(stream)) = timeout(ONE_ADDRESS, TcpStream::connect((ip, port))).await {
            stream.set_nodelay(true).map_err(|_| Why::Unreachable)?;
            return Ok(stream);
        }
    }
    Err(Why::Unreachable)
}

/// `None` if it was too long, or didn't end.
pub async fn body_of(answer: Response<Incoming>) -> Option<Bytes> {
    all_of(answer.into_body(), LONGEST_ANSWER).await.ok()
}

/// `None`: not one to send.
fn request(to: &Url, headers: &[(HeaderName, &str)], body: Bytes) -> Option<Request<Full<Bytes>>> {
    let allowed = to.username().is_empty() && to.password().is_none();
    if !allowed || to.port().is_some_and(|port| OTHER_PROTOCOLS.contains(&port)) {
        return None;
    }
    let host = to.host_str()?;
    let host = to.port().map_or_else(|| host.to_owned(), |port| format!("{host}:{port}"));
    let mut request = Request::post(&to[url::Position::BeforePath..url::Position::AfterQuery]).body(Full::new(body)).ok()?;
    request.headers_mut().insert(HOST, HeaderValue::from_str(&host).ok()?);
    for (name, value) in headers {
        request.headers_mut().insert(name, HeaderValue::from_str(value).ok()?);
    }
    Some(request)
}

/// Some servers say for how many seconds a connection waits for more.
fn stays_open(headers: &HeaderMap) -> bool {
    let says = headers.get("keep-alive").and_then(|v| v.to_str().ok()).unwrap_or_default().to_lowercase();
    let seconds = says.split_once("timeout=").map(|(_, rest)| rest.split(|c: char| !c.is_ascii_digit()).next().unwrap_or_default());
    seconds.and_then(|s| s.parse::<u64>().ok()).is_none_or(|s| s > 2)
}

/// Whether an address is one in the internet: not this computer, nor one next
/// to it. Of IPv6 only 2000::/3 is given to anyone.
fn is_public(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            !matches!(ip.octets(), [0 | 10 | 127 | 224.., ..] | [100, 64..=127, ..] | [169, 254, ..] | [172, 16..=31, ..] | [192, 168, ..])
        }
        IpAddr::V6(ip) => ip.segments()[0] & 0xe000 == 0x2000,
    }
}

/// For the twin run (apps/api/twin/lead-astray.ts) and the tests: whoever is
/// asked is a server on this computer, and a name in `.test` says itself which
/// addresses it has: `push.203-0-113-7.test`. Any other is this computer.
#[cfg(any(test, feature = "stand-in"))]
fn addresses_in(name: &str) -> Vec<IpAddr> {
    let address = |label: &str| label.replace('-', ".").parse().or_else(|_| label.replace('-', ":").parse()).ok();
    let found: Vec<IpAddr> = name.split('.').filter_map(address).collect();
    if found.is_empty() { vec![std::net::Ipv4Addr::LOCALHOST.into()] } else { found }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustls::ServerConfig;
    use rustls::pki_types::PrivateKeyDer;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpListener;
    use tokio_rustls::TlsAcceptor;

    const CERTIFICATE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/outside/server.pem");
    const PUBLIC: &str = "https://93-184-216-34.test/a?b=c#d";
    const PATIENCE: Duration = Duration::from_secs(5);

    /// A server that gives `answer` to every request, and how many connections
    /// and requests it has had.
    async fn server(answer: &'static [u8]) -> (Outside, Arc<[AtomicUsize; 2]>) {
        let certificate = CertificateDer::from_pem_file(CERTIFICATE).unwrap();
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let config = ServerConfig::builder_with_provider(provider).with_safe_default_protocol_versions().unwrap().with_no_client_auth();
        let config = config.with_single_cert(vec![certificate], PrivateKeyDer::from_pem_file(CERTIFICATE).unwrap()).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let outside = Outside { stand_in: listener.local_addr().ok(), ..Outside::new(Some(CERTIFICATE)) };
        let counts: Arc<[AtomicUsize; 2]> = Arc::default();
        let counted = counts.clone();
        tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                counted[0].fetch_add(1, Ordering::Relaxed);
                let (tls, counted) = (TlsAcceptor::from(Arc::new(config.clone())), counted.clone());
                tokio::spawn(async move {
                    let mut stream = tls.accept(stream).await?;
                    let mut request = [0; 4096];
                    while stream.read(&mut request).await? > 0 {
                        counted[1].fetch_add(1, Ordering::Relaxed);
                        stream.write_all(answer).await?;
                        if answer.is_empty() {
                            // Says nothing, or something without end.
                            while stream.write_all(b"HTTP/1.1 200 OK\r\n\r\nmore\n").await.is_ok() {
                                sleep(Duration::from_millis(5)).await;
                            }
                        }
                    }
                    std::io::Result::Ok(())
                });
            }
        });
        (outside, counts)
    }

    fn so_many(counts: &[AtomicUsize; 2]) -> [usize; 2] {
        [counts[0].load(Ordering::Relaxed), counts[1].load(Ordering::Relaxed)]
    }

    async fn status(outside: &Outside, url: &str) -> Result<u16, Why> {
        let answer = outside.post(&Url::parse(url).unwrap(), &[], Bytes::from_static(b"x"), PATIENCE).await?;
        Ok(answer.status.as_u16())
    }

    #[tokio::test]
    async fn asks_again_on_the_same_connection_if_that_is_all_right() {
        let (outside, counts) = server(b"HTTP/1.1 201 Created\r\ncontent-length: 2\r\n\r\nok").await;
        let answer = outside.post(&Url::parse(PUBLIC).unwrap(), &[], Bytes::new(), PATIENCE).await.unwrap();
        assert_eq!((answer.status.as_u16(), &answer.body[..]), (201, &b"ok"[..]));
        assert_eq!((status(&outside, PUBLIC).await, so_many(&counts)), (Ok(201), [1, 2]));
        // Not on one that has waited too long.
        sleep(KEPT_FOR + Duration::from_millis(100)).await;
        assert!(outside.kept.lock().unwrap().is_empty());
        assert_eq!((status(&outside, PUBLIC).await, so_many(&counts)), (Ok(201), [2, 3]));
        for answer in ["connection: close\r\n", "keep-alive: timeout=2, max=9\r\n"] {
            let answer = format!("HTTP/1.1 404 Not Found\r\n{answer}content-length: 0\r\n\r\n").leak().as_bytes();
            let (outside, counts) = server(answer).await;
            assert_eq!([status(&outside, PUBLIC).await, status(&outside, PUBLIC).await], [Ok(404), Ok(404)]);
            assert_eq!(so_many(&counts), [2, 2]);
        }
    }

    #[tokio::test]
    async fn goes_nowhere_else_and_reads_only_so_much() {
        let (outside, counts) = server(b"HTTP/1.1 302 Found\r\nlocation: https://93-184-216-34.test/b\r\ncontent-length: 0\r\n\r\n").await;
        assert_eq!((status(&outside, PUBLIC).await, so_many(&counts)), (Ok(302), [1, 1]));
        let long = format!("HTTP/1.1 200 OK\r\ncontent-length: 20000\r\n\r\n{}", "x".repeat(20_000)).leak().as_bytes();
        let (outside, _) = server(long).await;
        let answer = outside.post(&Url::parse(PUBLIC).unwrap(), &[], Bytes::new(), PATIENCE).await.unwrap();
        assert_eq!((answer.status.as_u16(), answer.body.len()), (200, 0));
        let head = format!("HTTP/1.1 200 OK\r\nx: {}\r\n\r\n", "x".repeat(20_000)).leak().as_bytes();
        assert_eq!(status(&server(head).await.0, PUBLIC).await, Err(Why::Broken));
        // Without end.
        let began = Instant::now();
        let answer = server(b"").await.0.post(&Url::parse(PUBLIC).unwrap(), &[], Bytes::new(), Duration::from_millis(300)).await.unwrap();
        assert_eq!((answer.status.as_u16(), answer.body.len()), (200, 0));
        assert!(began.elapsed() < Duration::from_secs(1));
    }

    #[tokio::test]
    async fn asks_nobody_in_here() {
        let (outside, counts) = server(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n").await;
        for url in ["http://93-184-216-34.test/", "https://a@93-184-216-34.test/", "https://:b@93-184-216-34.test/", "https://93-184-216-34.test:25/"] {
            assert_eq!(status(&outside, url).await, Err(Why::NotAllowed), "{url}");
        }
        for url in ["https://10-0-0-7.test/", "https://localhost/", "https://127.0.0.1/", "https://[::1]/", "https://[::ffff:8.8.8.8]/", "https://nobody.test/"] {
            assert_eq!(status(&outside, url).await, Err(Why::NoAddress), "{url}");
        }
        assert_eq!(so_many(&counts), [0, 0]);
        // Its certificate doesn't have that name.
        assert_eq!(status(&outside, "https://93-184-216-35.test/").await, Err(Why::NotTrusted));
        // Where we chose it, one next door is fine.
        assert!(outside.open(&Url::parse("https://localhost/").unwrap()).await.is_ok());
        // Nobody vouches for it.
        let stranger = Outside { stand_in: outside.stand_in, ..Outside::new(None) };
        assert_eq!(status(&stranger, PUBLIC).await, Err(Why::NotTrusted));
    }

    #[test]
    fn knows_what_is_in_the_internet() {
        for (ip, public) in [
            ("8.8.8.8", true), ("100.63.0.1", true), ("100.128.0.1", true), ("172.15.0.1", true), ("172.32.0.1", true), ("223.255.255.254", true),
            ("0.0.0.0", false), ("10.1.2.3", false), ("100.64.0.1", false), ("100.127.0.1", false), ("127.0.0.1", false), ("169.254.169.254", false),
            ("172.16.0.1", false), ("172.31.0.1", false), ("192.168.1.1", false), ("224.0.0.1", false), ("255.255.255.255", false),
            ("2606:4700::1111", true), ("::", false), ("::1", false), ("::ffff:10.0.0.1", false), ("64:ff9b::a00:1", false), ("fc00::1", false),
            ("fdff::1", false), ("fe80::1", false), ("ff02::1", false),
        ] {
            assert_eq!(is_public(&ip.parse().unwrap()), public, "{ip}");
        }
    }
}
