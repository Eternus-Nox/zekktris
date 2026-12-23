//! Answering a request here.

use crate::request::Cx;
use crate::routes::Route;
use bytes::Bytes;
use http_body_util::Full;
use hyper::header::{self, HeaderName, HeaderValue};
use hyper::{Response, StatusCode};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::time::timeout;
use zk_core::log::{self, Level};

/// Longer than any of our answers takes, and short enough to ask Node still.
const PATIENCE: Duration = Duration::from_secs(5);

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

/// `None`: it went wrong. Every route so far only reads, so Node can be asked
/// instead.
pub async fn answer(route: &Route, cx: Cx) -> Option<Response<Full<Bytes>>> {
    let started = Instant::now();
    let cx = Arc::new(cx);
    let run = route.run;
    // As a task of its own: if it panics nothing else ends with it.
    let work = cx.tasks.run({
        let cx = cx.clone();
        async move { run(&cx).await }
    });
    let fault = match timeout(PATIENCE, work).await {
        Ok(Ok(Ok(json))) => return Some(finished(&cx, started, StatusCode::OK, json)),
        Ok(Ok(Err(refusal))) => match refusal.fault {
            None => {
                let mut answer = finished(&cx, started, refusal.status, refusal.body());
                if let Some(seconds) = refusal.wait {
                    answer.headers_mut().insert(header::RETRY_AFTER, seconds.into());
                }
                return Some(answer);
            }
            Some(fault) => fault,
        },
        Ok(Err(_)) => "panicked".into(),
        // It runs on: a query that hangs comes to its own limit (zk-core's
        // db.rs), and counts as work for its connection until then.
        Err(_) => "took too long".into(),
    };
    log!(Error, "could not answer, asking node", requestId = cx.id(), route = route.path, err = fault);
    None
}

fn finished(cx: &Cx, started: Instant, status: StatusCode, body: impl Into<Bytes>) -> Response<Full<Bytes>> {
    let mut answer = Response::new(Full::new(body.into()));
    *answer.status_mut() = status;
    let headers = answer.headers_mut();
    for (name, value) in ALWAYS {
        headers.insert(name, HeaderValue::from_static(value));
    }
    if let Some(id) = cx.head.headers.get("x-request-id") {
        headers.insert("x-request-id", id.clone());
    }
    let level = match status.as_u16() {
        500.. => Level::Error,
        400.. => Level::Warn,
        _ => Level::Info,
    };
    if log::enabled(level) {
        let ms = started.elapsed().as_millis() as u64;
        // No path of ours has a secret in it (as those of webhooks do).
        let line = log::line(level, "http", &[
            ("requestId", &cx.id()),
            ("method", &cx.head.method.as_str()),
            ("path", &cx.head.uri.path()),
            ("status", &status.as_u16()),
            ("durationMs", &ms),
            ("userId", &cx.signed_in.get()),
        ]);
        log::write(level, &line);
    }
    answer
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::App;
    use crate::config::AppConfig;
    use crate::request::Answer;
    use crate::routes::routes;
    use tokio::time::sleep;
    use zk_core::db::{Query, for_tests};
    use zk_core::redis::Address;

    const SLOW: Query = Query { name: "slow", sql: "SELECT pg_sleep(8)" };
    const QUICK: Query = Query { name: "quick", sql: "SELECT 1" };
    const ROUTES: &[Route] = routes![GET "/slow" => nobody(slow)];

    async fn nobody(_: &Cx) -> Result<(), crate::refusal::Refusal> {
        Ok(())
    }
    async fn slow(cx: &Cx, (): ()) -> Answer {
        cx.db.rows(&SLOW, &[]).await?;
        Ok("{}".into())
    }

    #[tokio::test]
    async fn a_request_that_hangs_holds_up_nobody_else() {
        let Some(database) = for_tests() else { return };
        let redis = Address::parse("redis://127.0.0.1:1").unwrap(); // nobody there
        let config = AppConfig {
            database,
            redis,
            jwt_secret: "x".into(),
            public_url: String::new(),
            registration: String::new(),
            source_code: String::new(),
            development: false,
        };
        let app = Arc::new(App::start(config, &[]));
        let head = hyper::Request::get("/slow").body(()).unwrap().into_parts().0;
        assert!(answer(&ROUTES[0], Cx::new(app.clone(), head, Vec::new())).await.is_none());
        sleep(Duration::from_millis(20)).await;
        let next = timeout(Duration::from_secs(1), app.db.rows(&QUICK, &[])).await;
        assert!(next.expect("on another connection").is_ok());
    }
}
