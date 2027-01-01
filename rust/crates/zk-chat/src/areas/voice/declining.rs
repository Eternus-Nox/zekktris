//! Declining a call: whoever calls is taken out of it, and stops waiting
//! (apps/api/src/routes/voice.ts, callDecline.ts).

use super::leaving::{has_hung_up, leave};
use crate::app::App;
use crate::calls::put_out;
use crate::declines::Ringing;
use crate::refusal::{not_found, unauthenticated};
use crate::request::{Answer, Cx, Reply, just_ok, ok_with};
use hyper::StatusCode;
use std::sync::Arc;
use zk_core::db::{Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

pub async fn decline(cx: &Cx, me: Id) -> Answer {
    let dm = cx.path_id("channelId")?;
    if end(&cx.app(), me, dm, None).await? {
        return just_ok();
    }
    Ok(Reply { status: StatusCode::NOT_FOUND, ..ok_with("error", &"channel_not_found")? })
}

/// With what came along with the notification. It is only good for the call that
/// it was about, and only until somebody answers.
pub async fn decline_from_a_notification(cx: &Cx, (): ()) -> Answer {
    let mut sent = cx.body().await?;
    let token = sent.text("token", 1..=512);
    sent.done()?;
    let call = cx.declines.read(&token, Millis::now()).ok_or_else(|| unauthenticated("Invalid or expired decline token"))?;
    if end(&cx.app(), call.whom, call.dm, Some(call)).await? { just_ok() } else { Err(not_found("Channel")) }
}

row! {
    struct Call { other: Id, since: Option<Millis>, answered: bool }
}

const CALL: Query = Query {
    name: "a call to decline",
    sql: "
SELECT other.user_id AS other, c.dm_active_call_started_at AS since, c.dm_active_call_answered_at IS NOT NULL AS answered
FROM channels c JOIN dm_recipients me ON me.channel_id = c.id AND me.user_id = $2
JOIN dm_recipients other ON other.channel_id = c.id AND other.user_id <> me.user_id
WHERE c.id = $1 AND c.type = 'dm' AND c.deleted_at IS NULL",
};

/// `false`: there is no such DM, or it isn't theirs. That there is no call, or
/// not the one meant, is as good as declined.
async fn end(app: &Arc<App>, me: Id, dm: Id, only: Option<Ringing>) -> Result<bool, Failed> {
    let db = app.db.connection().await?;
    let Some(Call { other, since, answered }) = db.one(&CALL, [(&dm, Type::INT8), (&me, Type::INT8)]).await? else { return Ok(false) };
    if only.is_some_and(|call| answered || other != call.caller || since != Some(call.since)) {
        return Ok(true);
    }
    let seat = leave(app, &db, other, dm, false).await?;
    drop(db);
    if let Some(seat) = seat {
        put_out(app, &[seat]).await;
        has_hung_up(app, seat, None).await;
    }
    Ok(true)
}
