//! DMs (apps/api/src/routes/dms.ts).

use crate::dms::dms;
use crate::refusal::not_found;
use crate::request::{Answer, Cx, ok, ok_with};
use crate::routes::{Route, routes};
use crate::signin::person;
use serde::Serialize;
use zk_core::db::{Query, Type};
use zk_core::id::Id;
use zk_core::row;

pub const ROUTES: &[Route] = routes![
    GET "/api/v1/users/@me/channels" => person(list),
    GET "/api/v1/users/@me/channels/:channelId/settings" => person(settings),
];

async fn list(cx: &Cx, me: Id) -> Answer {
    ok_with("channels", &dms(&cx.db.connection().await?, me).await?)
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Settings {
        /// Messages vanish so long after they were read. For both.
        ttl_seconds_after_read: Option<i32>,
        /// Whether a notification shows what was written. For whoever asks.
        notification_show_content: Option<bool>,
        max_ttl_seconds: i32,
    }
}

const SETTINGS: Query = Query {
    name: "settings of a dm",
    sql: "
SELECT s.ttl_seconds_after_read, p.show_content AS notification_show_content, 28 * 24 * 60 * 60 AS max_ttl_seconds
FROM dm_recipients r
LEFT JOIN dm_settings s ON s.channel_id = r.channel_id
LEFT JOIN dm_notification_prefs p ON p.channel_id = r.channel_id AND p.user_id = r.user_id
WHERE r.channel_id = $1 AND r.user_id = $2",
};

async fn settings(cx: &Cx, me: Id) -> Answer {
    let dm = cx.path_id("channelId")?;
    let found: Vec<Settings> = cx.db.all(&SETTINGS, [(&dm, Type::INT8), (&me, Type::INT8)]).await?;
    ok(found.first().ok_or_else(|| not_found("Channel"))?)
}
