//! Why there is no preview of a link, for whoever runs this
//! (apps/api/src/routes/admin.ts).

use crate::request::{Answer, Cx, ok};
use crate::routes::{Route, routes};
use crate::rules::url;
use crate::staff::{Staff, staff};
use serde_json::json;
use tokio::time::Instant;
use zk_app::previews::links;

pub static ROUTES: &[Route] = routes![GET "/api/v1/admin/embed-test" => staff(try_out)];

const NO_LINK: &str = "URL doesn't match the extractor regex. Make sure it starts with http(s)://.";
/// Every line about it in our log has the word `embed` in it.
const NO_PREVIEW: &str = "resolveEmbed returned null. Check `docker compose logs api --tail 200 | grep embed` for the specific failure (DNS, SSRF, fetch error, non-HTML content, or no extractable metadata).";

async fn try_out(cx: &Cx, _: Staff) -> Answer {
    let mut query = cx.query();
    let input = query.must("url", url);
    query.done()?;
    let Some(link) = links(&input).first().copied() else {
        return ok(&json!({ "ok": false, "stage": "extract", "details": NO_LINK, "input": input }));
    };
    let began = Instant::now();
    let embed = cx.previews.anew(link).await;
    let elapsed = began.elapsed().as_millis() as u64;
    ok(&match embed {
        Some(embed) => json!({ "ok": true, "embed": embed, "elapsedMs": elapsed, "input": input }),
        None => json!({ "ok": false, "stage": "resolve", "details": NO_PREVIEW, "input": input, "elapsedMs": elapsed }),
    })
}
