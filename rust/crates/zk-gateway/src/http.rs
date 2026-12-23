//! The HTTP request every connection starts with: the upgrade to a WebSocket,
//! or a question about this server's health.

use ahash::AHashSet;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use sha1::{Digest as _, Sha1};

/// More than any browser or proxy sends, headers and all.
pub const LONGEST: usize = 16 * 1024;
const MOST_HEADERS: usize = 100;

/// A request, reduced to what is looked at here.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Request {
    pub method: String,
    /// Up to the first `?`.
    pub path: String,
    /// The client asks for another protocol on this connection.
    pub upgrade: bool,
    protocol: Option<String>,
    key: Option<String>,
    version: Option<String>,
    subprotocols: Option<String>,
    pub user_agent: Option<String>,
    pub real_ip: Option<String>,
    pub forwarded_for: Option<String>,
    pub authorization: Option<String>,
    /// Bytes the request took; what follows is the client's first frames.
    pub len: usize,
}

/// `None` while it isn't all there; an answer when it can't be one.
pub fn parse(buf: &[u8]) -> Result<Option<Request>, Vec<u8>> {
    let mut headers = [httparse::EMPTY_HEADER; MOST_HEADERS];
    let mut parsed = httparse::Request::new(&mut headers);
    let len = match parsed.parse(buf) {
        Ok(httparse::Status::Complete(len)) => len,
        Ok(httparse::Status::Partial) if buf.len() <= LONGEST => return Ok(None),
        Ok(httparse::Status::Partial) | Err(httparse::Error::TooManyHeaders) => {
            return Err(answer(431, &[], ""));
        }
        Err(_) => return Err(answer(400, &[], "")),
    };
    let mut r = Request { method: parsed.method.unwrap_or_default().to_owned(), len, ..Request::default() };
    let target = parsed.path.unwrap_or_default();
    r.path = target.split('?').next().unwrap_or_default().to_owned();
    let mut connection = false;
    for h in parsed.headers.iter() {
        let value = String::from_utf8_lossy(h.value).trim().to_owned();
        let place = match h.name.to_ascii_lowercase().as_str() {
            "connection" => {
                connection |= value.split(',').any(|v| v.trim().eq_ignore_ascii_case("upgrade"));
                continue;
            }
            "upgrade" => &mut r.protocol,
            "sec-websocket-key" => &mut r.key,
            "sec-websocket-version" => &mut r.version,
            "sec-websocket-protocol" => &mut r.subprotocols,
            "user-agent" => &mut r.user_agent,
            "x-real-ip" => &mut r.real_ip,
            "x-forwarded-for" => &mut r.forwarded_for,
            "authorization" => &mut r.authorization,
            _ => continue,
        };
        // Several lines of one header are one list.
        *place = Some(match place.take() {
            Some(before) => format!("{before}, {value}"),
            None => value,
        });
    }
    r.upgrade = connection && r.protocol.is_some();
    Ok(Some(r))
}

impl Request {
    /// The answer that opens the WebSocket, or the one that refuses to.
    pub fn accept(&self) -> Result<Vec<u8>, Vec<u8>> {
        let refuse = |code, why: &str| Err(answer(code, &[], why));
        if self.method != "GET" {
            return refuse(405, "Invalid HTTP method");
        }
        if !self.protocol.as_ref().is_some_and(|p| p.eq_ignore_ascii_case("websocket")) {
            return refuse(400, "Invalid Upgrade header");
        }
        let Some(key) = self.key.as_ref().filter(|k| is_key(k)) else {
            return refuse(400, "Missing or invalid Sec-WebSocket-Key header");
        };
        if !matches!(self.version.as_deref(), Some("13" | "8")) {
            let supported = [("Sec-WebSocket-Version", "13, 8")];
            return Err(answer(400, &supported, "Missing or invalid Sec-WebSocket-Version header"));
        }
        let mut out = format!(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n",
            accept_key(key)
        );
        // No app offers any. A browser that does expects one back.
        if let Some(offered) = &self.subprotocols {
            let Some(first) = first_token(offered) else {
                return refuse(400, "Invalid Sec-WebSocket-Protocol header");
            };
            out += &format!("Sec-WebSocket-Protocol: {first}\r\n");
        }
        out += "\r\n";
        Ok(out.into_bytes())
    }
}

/// Sixteen bytes in base64.
fn is_key(key: &str) -> bool {
    let body = key.strip_suffix("==");
    body.is_some_and(|b| b.len() == 22 && b.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'+' || c == b'/'))
}

fn accept_key(key: &str) -> String {
    STANDARD.encode(Sha1::new().chain_update(key).chain_update("258EAFA5-E914-47DA-95CA-C5AB0DC85B11").finalize())
}

/// The first of a list of different tokens.
fn first_token(list: &str) -> Option<&str> {
    let tokens: Vec<&str> = list.split(',').map(str::trim).collect();
    let is_token = |t: &str| {
        !t.is_empty() && t.bytes().all(|c| c.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&c))
    };
    // There can be thousands: too many to compare each with all before it.
    let mut seen = AHashSet::new();
    let different = tokens.iter().all(|t| is_token(t) && seen.insert(t));
    different.then(|| tokens[0])
}

/// A whole answer, after which the connection closes.
pub fn answer(code: u16, headers: &[(&str, &str)], body: &str) -> Vec<u8> {
    let (reason, kind) = match code {
        200 => ("OK", "application/json"),
        400 => ("Bad Request", "text/html"),
        401 => ("Unauthorized", "text/plain"),
        404 => ("Not Found", "text/plain"),
        405 => ("Method Not Allowed", "text/html"),
        426 => ("Upgrade Required", "text/plain"),
        429 => ("Too Many Requests", ""),
        431 => ("Request Header Fields Too Large", "text/html"),
        503 => ("Service Unavailable", "application/json"),
        _ => ("", "text/plain"),
    };
    let mut out = format!("HTTP/1.1 {code} {reason}\r\n");
    for (name, value) in headers {
        out += &format!("{name}: {value}\r\n");
    }
    out += "Connection: close\r\n";
    if !body.is_empty() && !headers.iter().any(|(n, _)| *n == "Content-Type") {
        out += &format!("Content-Type: {kind}\r\n");
    }
    out += &format!("Content-Length: {}\r\n\r\n{body}", body.len());
    out.into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    const GOOD: &str = "GET /gateway HTTP/1.1\r\nHost: x\r\nConnection: keep-alive, Upgrade\r\nUpgrade: WebSocket\r\n\
                        Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\
                        Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits\r\nOrigin: https://evil.example\r\n\r\n";

    fn read(text: &str) -> Request {
        parse(text.as_bytes()).unwrap().unwrap()
    }
    fn text(r: Result<Vec<u8>, Vec<u8>>) -> String {
        String::from_utf8(r.unwrap_or_else(|e| e)).unwrap()
    }

    #[test]
    fn opens_a_websocket() {
        let r = read(&(GOOD.to_owned() + "first frames"));
        assert!(r.upgrade && r.len == GOOD.len());
        assert_eq!(
            text(r.accept()),
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\
             Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n"
        );
        for cut in 0..GOOD.len() {
            assert_eq!(parse(&GOOD.as_bytes()[..cut]), Ok(None));
        }
        assert_eq!(read(&GOOD.replace("/gateway", "/gateway?v=1")).path, "/gateway");
        let offered = GOOD.replace("Origin: ", "Sec-WebSocket-Protocol: a, b\r\nOrigin: ");
        assert!(text(read(&offered).accept()).contains("\r\nSec-WebSocket-Protocol: a\r\n"));
    }

    #[test]
    fn refuses_as_the_node_gateway_did() {
        let ask = |from: &str, to: &str| text(read(&GOOD.replace(from, to)).accept());
        let refusal = |code: &str, extra: &str, why: &str| {
            format!(
                "HTTP/1.1 {code}\r\n{extra}Connection: close\r\nContent-Type: text/html\r\nContent-Length: {}\r\n\r\n{why}",
                why.len()
            )
        };
        assert_eq!(ask("GET", "POST"), refusal("405 Method Not Allowed", "", "Invalid HTTP method"));
        assert_eq!(ask("Upgrade: WebSocket", "Upgrade: h2c"), refusal("400 Bad Request", "", "Invalid Upgrade header"));
        for key in ["short==", "dGhlIHNhbXBsZSBub25jZQ=", "dGhlIHNhbXBsZSBub25j*Q=="] {
            let said = ask("dGhlIHNhbXBsZSBub25jZQ==", key);
            assert_eq!(said, refusal("400 Bad Request", "", "Missing or invalid Sec-WebSocket-Key header"));
        }
        let version = "Missing or invalid Sec-WebSocket-Version header";
        assert_eq!(ask("Version: 13", "Version: 12"), refusal("400 Bad Request", "Sec-WebSocket-Version: 13, 8\r\n", version));
        let twice = ask("Origin: ", "Sec-WebSocket-Protocol: a, a\r\nOrigin: ");
        assert_eq!(twice, refusal("400 Bad Request", "", "Invalid Sec-WebSocket-Protocol header"));
        assert!(!read(&GOOD.replace("keep-alive, Upgrade", "keep-alive")).upgrade);
        assert_eq!(
            String::from_utf8(answer(429, &[("Retry-After", "60")], "")).unwrap(),
            "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 60\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
        );
    }

    /// The longest request took tens of milliseconds, and anyone may send two
    /// a second. This one is longer, to tell the two apart by the clock.
    #[test]
    fn a_long_list_of_subprotocols_takes_no_time() {
        let names: Vec<String> = (0..100_000).map(|n| format!("{n:x}")).collect();
        let offer = |list: String| read(&GOOD.replace("Origin: ", &format!("Sec-WebSocket-Protocol: {list}\r\nOrigin: ")));
        let (long, again) = (offer(names.join(",")), offer(names.join(",") + ",0"));
        let began = std::time::Instant::now();
        assert!(text(long.accept()).contains("\r\nSec-WebSocket-Protocol: 0\r\n"));
        assert!(text(again.accept()).starts_with("HTTP/1.1 400 "));
        assert!(began.elapsed().as_secs() < 3);
    }

    #[test]
    fn joins_repeated_headers_and_bounds_what_it_reads() {
        let r = read("GET / HTTP/1.1\r\nX-Forwarded-For: 1.1.1.1\r\nx-forwarded-for: 3.3.3.3\r\nX-Real-IP:  9.9.9.9 \r\n\r\n");
        assert_eq!(r.forwarded_for.as_deref(), Some("1.1.1.1, 3.3.3.3"));
        assert_eq!(r.real_ip.as_deref(), Some("9.9.9.9"));
        let many = "a: b\r\n".repeat(MOST_HEADERS + 1);
        assert!(parse(format!("GET / HTTP/1.1\r\n{many}\r\n").as_bytes()).is_err());
        assert!(parse(format!("GET / HTTP/1.1\r\na: {}", "b".repeat(LONGEST)).as_bytes()).is_err());
        assert!(parse(b"\x16\x03\x01 not http\r\n\r\n").is_err());
    }
}
