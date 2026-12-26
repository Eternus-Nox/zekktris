//! What applies to one DM: messages that disappear, and what notifications
//! about it show.

use crate::badges::look_over;
use crate::dms::{audience, everyone_in, listen, mine, must_be_let_write};
use crate::messages::{Notice, is_last, posted, write};
use crate::mutes::must_not_be_muted;
use crate::people::name_of;
use crate::receipts::start_timers;
use crate::refusal::{not_found, too_often};
use crate::request::{Answer, Cx, ok, ok_with};
use crate::rules::{flag, or_null, whole};
use serde::Serialize;
use serde_json::json;
use std::time::Duration;
use zk_core::db::{Json, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::row;

/// Four weeks, in seconds.
const LONGEST: i32 = 28 * 24 * 60 * 60;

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
SELECT s.ttl_seconds_after_read, p.show_content AS notification_show_content, $3::int4 AS max_ttl_seconds
FROM dm_recipients r
LEFT JOIN dm_settings s ON s.channel_id = r.channel_id
LEFT JOIN dm_notification_prefs p ON p.channel_id = r.channel_id AND p.user_id = r.user_id
WHERE r.channel_id = $1 AND r.user_id = $2",
};

pub async fn settings(cx: &Cx, me: Id) -> Answer {
    let dm = cx.path_id("channelId")?;
    let found: Option<Settings> = cx.db.one(&SETTINGS, [(&dm as _, Type::INT8), (&me as _, Type::INT8), (&LONGEST as _, Type::INT4)]).await?;
    ok(&found.ok_or_else(|| not_found("Channel"))?)
}

const PREVIEW: Query = Query {
    name: "set the preview of a dm",
    sql: "
INSERT INTO dm_notification_prefs (user_id, channel_id, show_content, updated_at) VALUES ($1, $2, $3, $4)
ON CONFLICT (user_id, channel_id) DO UPDATE SET show_content = excluded.show_content, updated_at = excluded.updated_at",
};
const NO_PREVIEW: Query = Query { name: "reset the preview of a dm", sql: "DELETE FROM dm_notification_prefs WHERE user_id = $1 AND channel_id = $2" };

/// `null` is as for every other DM.
pub async fn set_preview(cx: &Cx, me: Id) -> Answer {
    let dm = cx.path_id("channelId")?;
    let mut sent = cx.body().await?;
    let shows = sent.must("showContent", or_null(flag));
    sent.done()?;
    let db = cx.db.connection().await?;
    mine(&db, dm, me).await?;
    match shows {
        Some(shows) => {
            let now = Millis::now();
            db.run(&PREVIEW, [(&me as _, Type::INT8), (&dm as _, Type::INT8), (&shows as _, Type::BOOL), (&now as _, Type::TIMESTAMPTZ)]).await?;
        }
        None => db.run(&NO_PREVIEW, [(&me, Type::INT8), (&dm, Type::INT8)]).await?,
    }
    ok_with("notificationShowContent", &shows)
}

const IS_SET: Query = Query {
    name: "is the timer that",
    sql: "SELECT 1 WHERE (SELECT ttl_seconds_after_read FROM dm_settings WHERE channel_id = $1) IS NOT DISTINCT FROM $2",
};

/// Answers only if that changes something: of two who set the same at once, one
/// has done it.
const SET: Query = Query {
    name: "set the timer",
    sql: "
INSERT INTO dm_settings AS now (channel_id, ttl_seconds_after_read, updated_at) VALUES ($1, $2, $3)
ON CONFLICT (channel_id) DO UPDATE SET ttl_seconds_after_read = excluded.ttl_seconds_after_read, updated_at = excluded.updated_at
WHERE now.ttl_seconds_after_read IS DISTINCT FROM excluded.ttl_seconds_after_read
RETURNING 1",
};
const UNSET: Query = Query {
    name: "no timer any more",
    sql: "UPDATE dm_settings SET ttl_seconds_after_read = NULL, updated_at = $2 WHERE channel_id = $1 AND ttl_seconds_after_read IS NOT NULL RETURNING 1",
};

/// Everyone in the DM reads of each.
const CHANGES: Limit = Limit { name: "dm-disappearing", most: 10, within: Duration::from_secs(60) };

/// For the messages from now on. `null`: they stay.
pub async fn set_timer(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Update {
        channel_id: Id,
        ttl_seconds_after_read: Option<i64>,
    }
    let dm = cx.path_id("channelId")?;
    let mut sent = cx.body().await?;
    let seconds = sent.must("ttlSecondsAfterRead", or_null(whole(1..=LONGEST.into())));
    sent.done()?;
    let done = || ok_with("ttlSecondsAfterRead", &seconds);
    let db = cx.db.connection().await?;
    let mine = mine(&db, dm, me).await?;
    // The apps send what is set already when somebody taps on it.
    let new = seconds.map(|s| s as i32);
    if db.any(&IS_SET, [(&dm as _, Type::INT8), (&new as _, Type::INT4)]).await? {
        return done();
    }
    must_not_be_muted(&db, me).await?;
    if let Some(other) = mine.other {
        must_be_let_write(&db, me, other).await?;
    }
    CHANGES.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    let name = name_of(&db, me).await?;

    let (tx, now) = (cx.db.begin().await?, Millis::now());
    let is_new = match new {
        Some(_) => tx.any(&SET, [(&dm as _, Type::INT8), (&new as _, Type::INT4), (&now as _, Type::TIMESTAMPTZ)]).await?,
        None => tx.any(&UNSET, [(&dm as _, Type::INT8), (&now as _, Type::TIMESTAMPTZ)]).await?,
    };
    if !is_new {
        return done();
    }
    let text = match seconds {
        Some(seconds) => format!("{name} set disappearing messages to {}.", in_words(seconds)),
        None => format!("{name} turned off disappearing messages."),
    };
    let about = Json::of(&json!({ "kind": "disappearing_timer", "timerSeconds": seconds.unwrap_or(0), "initiatorId": me }));
    let notice = write(cx, &tx, &Notice { channel: dm, author: me, kind: "system_disappearing", text: &text, about: Some(about) }).await?;
    let id = notice.id;
    is_last(&tx, dm, id, me).await?;
    tx.commit().await?;

    listen(cx, dm, &everyone_in(&db, dm).await?);
    posted(cx, &db, &audience(dm), notice).await?;
    // Whoever changes it has read up to there.
    start_timers(cx, &db, dm, mine.is_between_two(), id, me).await;
    cx.publish("DM_SETTINGS_UPDATE", &audience(dm), &Update { channel_id: dm, ttl_seconds_after_read: seconds });
    // There is a badge for having done that.
    if seconds.is_some() {
        look_over(cx.app(), me);
    }
    done()
}

/// `1 day 2 hours`
fn in_words(seconds: i64) -> String {
    const UNITS: [(i64, &str); 5] = [(604_800, "week"), (86_400, "day"), (3600, "hour"), (60, "minute"), (1, "second")];
    let mut rest = seconds;
    let mut parts = Vec::new();
    for (size, unit) in UNITS {
        let n = rest / size;
        rest %= size;
        if n > 0 {
            parts.push(format!("{n} {unit}{}", if n == 1 { "" } else { "s" }));
        }
    }
    parts.join(" ")
}
