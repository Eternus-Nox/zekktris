//! Fetching what somebody else's link leads to: a page, or a picture
//! (fetchPublic in apps/api/src/services/embeds.ts).

use super::unpack::{WE_CAN, codings, unpack};
use super::{Line, Outside, Whose, Why, name_in, request};
use bytes::{Bytes, BytesMut};
use http_body_util::BodyExt as _;
use hyper::body::{Body as _, Incoming};
use hyper::header::{ACCEPT, ACCEPT_ENCODING, ACCEPT_LANGUAGE, CONTENT_ENCODING, CONTENT_TYPE, HeaderMap, HeaderName, LOCATION, USER_AGENT};
use hyper::{Method, Response, StatusCode};
use std::time::Duration;
use tokio::io::{AsyncReadExt as _, join};
use tokio::task::spawn_blocking;
use tokio::time::{Instant, timeout, timeout_at};
use url::Url;

const CONNECT: Duration = Duration::from_secs(3);
/// So often it may say that it is somewhere else.
const MOST_STEPS: usize = 3;
/// Whoever runs the other server can see who it was, and say no. Many turn
/// away whatever doesn't begin like a browser.
const WHO: &str = "Mozilla/5.0 (compatible; Zekktris-LinkPreview/1.0; +https://zekktris.com)";
/// Each takes a moment, however little is in it.
const MOST_PIECES: usize = 20_000;
/// What may come with a body: certificates, heads, sizes of pieces.
const BESIDES: usize = 256 * 1024;

pub struct Wanted {
    pub accept: &'static str,
    pub longest: usize,
    /// By what the other server calls it, in small letters.
    pub fits: fn(&str) -> bool,
    /// The beginning is of use when the rest doesn't come.
    pub also_a_part: bool,
}

pub struct Fetched {
    /// Where it was in the end.
    pub at: Url,
    pub body: Bytes,
}

impl Outside {
    /// If it is one in the internet, wherever that sends us. All of it is over
    /// at `until`.
    pub async fn get(&self, link: &Url, wanted: &Wanted, until: Instant) -> Result<Fetched, Why> {
        let mut at = link.clone();
        for _ in 0..=MOST_STEPS {
            // Gone with it is the connection.
            let (_line, answer) = timeout_at(until, self.ask_for(&at, wanted)).await.map_err(|_| Why::TooSlow)??;
            if answer.status().is_redirection() {
                let to = answer.headers().get(LOCATION).ok_or(Why::Other)?;
                at = at.join(&String::from_utf8_lossy(to.as_bytes())).map_err(|_| Why::Other)?;
                continue;
            }
            let said = |name| text(answer.headers(), name);
            let fits = answer.status() == StatusCode::OK && (wanted.fits)(&said(CONTENT_TYPE).to_lowercase());
            let is_too_long = !wanted.also_a_part && answer.body().size_hint().lower() > wanted.longest as u64;
            if !fits || is_too_long {
                return Err(Why::Other);
            }
            let codings = codings(&said(CONTENT_ENCODING)).ok_or(Why::Other)?;
            let (body, is_all) = read(answer, wanted.longest, until).await;
            let longest = wanted.longest;
            // It can take longer than others should have to wait.
            let (body, is_unpacked) = spawn_blocking(move || unpack(body, &codings, longest)).await.map_err(|_| Why::Broken)?;
            let is_of_use = if wanted.also_a_part { !body.is_empty() } else { is_all && is_unpacked };
            return if is_of_use { Ok(Fetched { at, body }) } else { Err(Why::Broken) };
        }
        Err(Why::Other)
    }

    async fn ask_for(&self, at: &Url, wanted: &Wanted) -> Result<(Line, Response<Incoming>), Why> {
        let is_secure = match at.scheme() {
            "https" => true,
            "http" => false,
            _ => return Err(Why::NotAllowed),
        };
        let headers = [
            (USER_AGENT, WHO),
            (ACCEPT, wanted.accept),
            (ACCEPT_LANGUAGE, "en-US,en;q=0.9"),
            (ACCEPT_ENCODING, WE_CAN),
            // Browsers say this too.
            (HeaderName::from_static("sec-fetch-mode"), "cors"),
        ];
        let request = request(Method::GET, at, &headers, Bytes::new()).ok_or(Why::NotAllowed)?;
        let found = self.addresses(at, Whose::Theirs).await?;
        let connecting = async {
            // Heads that only say that the answer will come, pieces with nothing
            // in them: however it is done, nobody sends us more than that.
            let (read, write) = self.reach(at, found).await?.into_split();
            let stream = join(read.take((wanted.longest * 2 + BESIDES) as u64), write);
            if is_secure {
                Line::on(self.one_at_a_time.connect(name_in(at)?, stream).await.map_err(|_| Why::NotTrusted)?).await
            } else {
                Line::on(stream).await
            }
        };
        let mut line = timeout(CONNECT, connecting).await.map_err(|_| Why::TooSlow)??;
        let answer = line.sender.send_request(request).await.map_err(|_| Why::Broken)?;
        Ok((line, answer))
    }
}

/// All lines with that name, as one.
fn text(headers: &HeaderMap, name: HeaderName) -> String {
    let lines: Vec<_> = headers.get_all(name).iter().map(|line| String::from_utf8_lossy(line.as_bytes())).collect();
    lines.join(", ")
}

/// What has come of a body when it ends, breaks off or gets too long, or when
/// the time is over, and whether that is all.
async fn read(answer: Response<Incoming>, longest: usize, until: Instant) -> (Bytes, bool) {
    let (mut body, mut all) = (answer.into_body(), BytesMut::new());
    for _ in 0..MOST_PIECES {
        match timeout_at(until, body.frame()).await {
            Ok(Some(Ok(frame))) => {
                let Some(piece) = frame.data_ref() else { continue };
                let fits = &piece[..piece.len().min(longest - all.len())];
                all.extend_from_slice(fits);
                if fits.len() < piece.len() {
                    break;
                }
            }
            Ok(None) => return (all.freeze(), true),
            _ => break,
        }
    }
    (all.freeze(), false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::Compression;
    use flate2::read::GzEncoder;
    use std::io::Read as _;
    use std::sync::{Arc, Mutex};
    use tokio::io::AsyncWriteExt as _;
    use tokio::net::TcpListener;
    use tokio::time::sleep;

    const PAGE: Wanted = Wanted { accept: "text/html", longest: 1000, fits: |kind| kind.contains("html"), also_a_part: true };
    const PATIENCE: Duration = Duration::from_secs(2);
    const PICTURE: Wanted = Wanted { accept: "image/png", also_a_part: false, fits: |kind| !kind.contains("html"), ..PAGE };

    /// Says what the path asks for, to whoever comes for it, and hangs up. It
    /// writes down what they said.
    async fn server() -> (Outside, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let outside = Outside::leading_to(listener.local_addr().unwrap());
        let heard = Arc::new(Mutex::new(Vec::new()));
        let hears = heard.clone();
        tokio::spawn(async move {
            loop {
                let (mut stream, _) = listener.accept().await.unwrap();
                let hears = hears.clone();
                tokio::spawn(async move {
                    let mut asked = vec![0; 4096];
                    let size = stream.read(&mut asked).await?;
                    let asked = String::from_utf8_lossy(&asked[..size]).into_owned();
                    let path = asked.split(' ').nth(1).unwrap_or_default().trim_start_matches('/').to_owned();
                    hears.lock().unwrap().push(asked);
                    let (what, more) = path.split_once('?').unwrap_or((&path, ""));
                    let page = |status: &str, more: &str, body: &str| format!("HTTP/1.1 {status}\r\ncontent-type: Text/HTML; charset=UTF-8\r\n{more}\r\n{body}");
                    let answer = match what {
                        "to" => page("302 Found", &format!("location: {more}\r\n"), "no"),
                        "nowhere" => page("302 Found", "", "no"),
                        "missing" => page("404 Not Found", "", "no"),
                        "cut" => page("200 OK", "content-length: 9\r\n", "hello"),
                        "empty" => page("200 OK", "content-length: 9\r\n", ""),
                        "long" => page("200 OK", "", &"hello".repeat(300)),
                        "promised" => page("200 OK", "content-length: 1001\r\n", ""),
                        "codings" => page("200 OK", "content-encoding: gzip,gzip,gzip,gzip,gzip,gzip\r\n", "no"),
                        "silent" => String::new(),
                        "slow" => page("200 OK", "", "hel"),
                        "early" => "HTTP/1.1 103 Early Hints\r\n\r\n".into(),
                        "picture" => "HTTP/1.1 200 OK\r\ncontent-type: image/png\r\ncontent-length: 5\r\n\r\nhello".into(),
                        _ => page("200 OK", "", "hello"),
                    };
                    stream.write_all(answer.as_bytes()).await?;
                    while what == "early" {
                        stream.write_all(answer.repeat(1000).as_bytes()).await?;
                    }
                    if ["silent", "slow", "promised"].contains(&what) {
                        sleep(PATIENCE * 2).await;
                    }
                    std::io::Result::Ok(())
                });
            }
        });
        (outside, heard)
    }

    /// Where it was in the end, and what was there.
    async fn get(outside: &Outside, link: &str, wanted: &Wanted) -> Result<(String, String), Why> {
        let fetched = outside.get(&Url::parse(link).unwrap(), wanted, Instant::now() + PATIENCE).await?;
        Ok((fetched.at.into(), String::from_utf8(fetched.body.to_vec()).unwrap()))
    }

    fn found(at: &str, body: &str) -> Result<(String, String), Why> {
        Ok((at.into(), body.into()))
    }

    #[tokio::test]
    async fn gets_a_page_wherever_it_is_and_says_who_we_are() {
        let (outside, heard) = server().await;
        assert_eq!(get(&outside, "http://93-184-216-34.test/a%20b?c=\u{e9}#d", &PAGE).await, found("http://93-184-216-34.test/a%20b?c=%C3%A9#d", "hello"));
        let head = "GET /a%20b?c=%C3%A9 HTTP/1.1\r\nhost: 93-184-216-34.test\r\nuser-agent: Mozilla/5.0 (compatible; Zekktris-LinkPreview/1.0; +https://zekktris.com)\r\n\
            accept: text/html\r\naccept-language: en-US,en;q=0.9\r\naccept-encoding: gzip, deflate\r\nsec-fetch-mode: cors\r\n\r\n";
        assert_eq!(heard.lock().unwrap().join("\n"), head);
        // The last one leads to a name as it is written there.
        let step = |to: &str| format!("/to?{to}");
        let three = format!("http://1-1-1-1.test{}", step(&step(&format!("//8-8-8-8.test:81{}", step("/\u{e9}")))));
        assert_eq!(get(&outside, &three, &PAGE).await, found("http://8-8-8-8.test:81/%C3%A9", "hello"));
        assert_eq!(get(&outside, &format!("http://1-1-1-1.test{}", step(&step(&step(&step("/a"))))), &PAGE).await, Err(Why::Other));
        assert_eq!(get(&outside, "http://1-1-1-1.test/nowhere", &PAGE).await, Err(Why::Other));
    }

    #[tokio::test]
    async fn goes_nowhere_but_into_the_internet() {
        let (outside, heard) = server().await;
        let nowhere = ["http://10-0-0-7.test/", "http://127.0.0.1/", "http://[::1]/", "http://0x7f.1/", "http://169.254.169.254/latest", "https://localhost/"];
        let no = ["ftp://1-1-1-1.test/", "file:///etc/passwd", "http://a@1-1-1-1.test/", "http://1-1-1-1.test:25/", "javascript:1"];
        for (links, why) in [(&nowhere[..], Why::NoAddress), (&no, Why::NotAllowed)] {
            for link in links {
                assert_eq!(get(&outside, link, &PAGE).await, Err(why), "{link}");
                assert_eq!(get(&outside, &format!("http://1-1-1-1.test/to?{link}"), &PAGE).await, Err(why), "to {link}");
            }
        }
        assert_eq!(heard.lock().unwrap().len(), nowhere.len() + no.len());
    }

    #[tokio::test]
    async fn takes_a_part_of_a_page_but_only_a_whole_picture() {
        let (outside, _) = server().await;
        let page = async |path: &str| get(&outside, &format!("http://1-1-1-1.test/{path}"), &PAGE).await.map(|(_, body)| body);
        let any = Wanted { fits: |_| true, ..PICTURE };
        let picture = async |path: &str| get(&outside, &format!("http://1-1-1-1.test/{path}"), &any).await.map(|(_, body)| body);
        assert_eq!((page("cut").await, picture("cut").await), (Ok("hello".into()), Err(Why::Broken)));
        assert_eq!((page("long").await, picture("long").await), (Ok("hello".repeat(200)), Err(Why::Broken)));
        assert_eq!(page("empty").await, Err(Why::Broken));
        for path in ["missing", "codings"] {
            assert_eq!((page(path).await, picture(path).await), (Err(Why::Other), Err(Why::Other)), "{path}");
        }
        // Nor is anything read that isn't one, or is too large.
        let began = Instant::now();
        assert_eq!(picture("promised").await, Err(Why::Other));
        assert_eq!(get(&outside, "http://1-1-1-1.test/slow", &PICTURE).await, Err(Why::Other));
        assert!(began.elapsed() < Duration::from_secs(1));
        assert_eq!((page("picture").await, picture("picture").await), (Err(Why::Other), Ok("hello".into())));
    }

    #[tokio::test]
    async fn waits_and_reads_only_so_long() {
        let (outside, _) = server().await;
        let get = async |path: &str| {
            let began = Instant::now();
            let got = get(&outside, &format!("http://1-1-1-1.test/{path}"), &PAGE).await.map(|(_, body)| body);
            (got, began.elapsed())
        };
        let (silent, sent_on, slow, early) = tokio::join!(get("silent"), get("to?/silent"), get("slow"), get("early"));
        for (got, waited) in [&silent, &sent_on, &slow] {
            assert!((PATIENCE..PATIENCE + Duration::from_secs(1)).contains(waited), "{got:?} after {waited:?}");
        }
        assert_eq!((silent.0, sent_on.0, slow.0), (Err(Why::TooSlow), Err(Why::TooSlow), Ok("hel".into())));
        // Long before the time is over.
        assert!(early.0 == Err(Why::Broken) && early.1 < PATIENCE / 2, "{early:?}");
    }

    #[tokio::test]
    async fn is_sure_whom_it_asks_and_undoes_what_they_did() {
        let packed = zk_core::hex::read("1f8b08000000000002ffcb48cdc9c9070086a6103605000000").unwrap();
        let head = format!("HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-encoding: gzip\r\ncontent-length: {}\r\n\r\n", packed.len());
        let (outside, _) = super::super::tests::server([head.as_bytes(), &packed].concat().leak()).await;
        assert_eq!(get(&outside, "https://93-184-216-34.test/", &PAGE).await, found("https://93-184-216-34.test/", "hello"));
        assert_eq!(get(&outside, "https://93-184-216-35.test/", &PAGE).await, Err(Why::NotTrusted));
        // All of it has come, and it is too long all the same.
        let [page, picture] = [PAGE, Wanted { fits: |_| true, ..PICTURE }].map(|wanted| Wanted { longest: 100, ..wanted });
        let mut packed = Vec::new();
        GzEncoder::new([b'x'; 101].as_slice(), Compression::best()).read_to_end(&mut packed).unwrap();
        let head = format!("HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-encoding: gzip\r\ncontent-length: {}\r\n\r\n", packed.len());
        let (outside, _) = super::super::tests::server([head.as_bytes(), &packed].concat().leak()).await;
        const AT: &str = "https://93-184-216-34.test/";
        assert_eq!((get(&outside, AT, &page).await, get(&outside, AT, &picture).await), (found(AT, &"x".repeat(100)), Err(Why::Broken)));
    }
}
