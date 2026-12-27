//! A server that passes notifications on, and the one connection to it, for as
//! many at once as there are.

use crate::outside::{Answered, LONGEST_ANSWER, Many, Outside, Why, body_of};
use bytes::Bytes;
use http_body_util::Full;
use hyper::Request;
use hyper::header::HeaderName;
use std::time::Duration;
use tokio::sync::Mutex;
use tokio::time::{Instant, timeout};
use url::Url;

const PATIENCE: Duration = Duration::from_secs(10);
/// A connection that was quiet for so long may be dead without our knowing.
const QUIET: Duration = Duration::from_secs(5 * 60);
/// Where there was no way through, nobody else has to try for a moment.
const PAUSE: Duration = Duration::from_secs(5);

pub struct Service {
    at: &'static str,
    line: Mutex<Line>,
}

#[derive(Default)]
enum Line {
    #[default]
    None,
    Open(Many, Instant),
    Closed(Why, Instant),
}

impl Service {
    /// `at`: up to where the path begins.
    pub fn new(at: &'static str) -> Service {
        Service { at, line: Mutex::default() }
    }

    pub async fn post(&self, outside: &Outside, path: &str, headers: &[(HeaderName, &str)], body: String) -> Result<Answered, Why> {
        let mut request = Request::post(format!("{}{path}", self.at));
        for (name, value) in headers {
            request = request.header(name, *value);
        }
        let request = request.body(Full::new(Bytes::from(body))).map_err(|_| Why::NotAllowed)?;
        let asked = async {
            let answer = self.line(outside).await?.send_request(request).await.map_err(|_| Why::Broken)?;
            Ok(Answered { status: answer.status(), body: body_of(answer, LONGEST_ANSWER).await.unwrap_or_default() })
        };
        match timeout(PATIENCE, asked).await {
            Ok(answered) => answered,
            Err(_) => {
                // Perhaps nobody hears us on this one.
                *self.line.lock().await = Line::None;
                Err(Why::TooSlow)
            }
        }
    }

    async fn line(&self, outside: &Outside) -> Result<Many, Why> {
        let mut line = self.line.lock().await;
        match &mut *line {
            Line::Open(many, used) if !many.is_closed() && used.elapsed() < QUIET => {
                *used = Instant::now();
                return Ok(many.clone());
            }
            Line::Closed(why, since) if since.elapsed() < PAUSE => return Err(*why),
            _ => {}
        }
        let opened = outside.open(&Url::parse(self.at).expect("an address")).await;
        *line = match &opened {
            Ok(many) => Line::Open(many.clone(), Instant::now()),
            Err(why) => Line::Closed(*why, Instant::now()),
        };
        opened
    }
}
