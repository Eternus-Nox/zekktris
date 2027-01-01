//! What a link leads to, for a chat that only its two people can read: there
//! the app asks for the preview (apps/api/src/routes/unfurl.ts). And pictures
//! that lie elsewhere (routes/mediaProxy.ts).

use crate::device::Device;
use crate::pictures::Missing;
use crate::previews::links;
use crate::refusal::too_often;
use crate::request::{Answer, Cx, Reply, ok_with};
use crate::routes::{Route, routes};
use crate::rules;
use crate::signin::{account, anyone};
use hyper::StatusCode;
use std::time::Duration;
use zk_core::id::Id;
use zk_core::limits::Limit;

pub static ROUTES: &[Route] = routes![
    GET "/api/v1/unfurl" => account(preview),
    GET "/api/v1/media-proxy" => anyone(picture),
];

const A_MINUTE: Duration = Duration::from_secs(60);
const PREVIEWS: Limit = Limit { name: "unfurl-user", most: 60, within: A_MINUTE };
/// Several people may have the same address.
const PICTURES: Limit = Limit { name: "media-proxy-ip", most: 300, within: A_MINUTE };

const A_WEEK: u32 = 7 * 24 * 60 * 60;
/// As long as we don't ask for it again ourselves.
const A_WHILE: u32 = 10 * 60;

async fn preview(cx: &Cx, me: Id) -> Answer {
    let mut query = cx.query();
    let link = query.must("url", rules::url);
    query.done()?;
    PREVIEWS.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    // Somebody else's server may take its time.
    cx.give_up_turn();
    let preview = match links(&link).first() {
        Some(link) => cx.previews.of(link, false).await,
        None => None,
    };
    ok_with("embed", &preview.map(|preview| preview.shown(&cx.pictures)))
}

/// Whoever shows a picture can't say who they are. But we have given out its
/// address, or it isn't fetched.
async fn picture(cx: &Cx, (): ()) -> Answer {
    let mut query = cx.query();
    let (address, signature) = (query.text("u", 1..=2048), query.text("s", 1..=64));
    query.done()?;
    if !cx.pictures.is_ours(&address, &signature) {
        return Ok(Reply { status: StatusCode::FORBIDDEN, ..Reply::default() });
    }
    let got = match cx.elsewhere.kept(&address) {
        Some(got) => got,
        None => {
            let whom = Device::of(&cx.head.headers).counted_as().unwrap_or_else(|| "unknown".into());
            PICTURES.count(&cx.redis, &whom).await.map_err(too_often)?;
            cx.elsewhere.fetch(&address, &whom).await
        }
    };
    let without = |status| Reply { status, kept: Some(A_WHILE), ..Reply::default() };
    Ok(match got {
        Ok(picture) => Reply { picture: Some(picture), kept: Some(A_WEEK), ..Reply::default() },
        Err(Missing::Unreachable) => without(StatusCode::BAD_GATEWAY),
        Err(Missing::NoPicture) => without(StatusCode::UNSUPPORTED_MEDIA_TYPE),
        Err(Missing::TooLarge) => without(StatusCode::PAYLOAD_TOO_LARGE),
        Err(Missing::Busy) => Reply { status: StatusCode::SERVICE_UNAVAILABLE, wait: Some(2), ..Reply::default() },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::App;
    use crate::request::MOST_READS;
    use crate::signin::{Caller, Known};
    use crate::upload::Upload;

    /// Many links in one chat, and behind them servers that are slow: the chat
    /// itself doesn't wait for them.
    #[tokio::test]
    async fn whoever_waits_for_a_preview_can_still_read() {
        let (me, Some(app)) = (Id(1), App::for_tests()) else { return };
        let head = hyper::Request::get("/?url=http://localhost/").body(()).unwrap().into_parts().0;
        let cx = Cx::new(app.clone(), head, Vec::new(), Upload::none());
        cx.caller.set(Caller { who: me, by: Known::SignIn(me) }).ok();
        cx.wait_for_turn().await.ok().unwrap();
        assert_eq!(preview(&cx, me).await.ok().unwrap().body, r#"{"embed":null}"#);
        assert!(app.reads.many_now(me, MOST_READS).is_some());
    }
}
