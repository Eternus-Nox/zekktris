//! How much there is on this instance, what is new, and how it goes, for its
//! admins (apps/api/src/routes/admin.ts, apps/api/src/services/metrics.ts).

use crate::request::{Answer, Cx, ok_with};
use crate::routes::{Route, routes};
use crate::staff::{Staff, staff};
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};
use tokio::{join, try_join};
use zk_core::db::{Millis, Query};
use zk_core::id::Id;
use zk_core::row;

pub static ROUTES: &[Route] = routes![
    GET "/api/v1/admin/stats" => staff(stats),
    GET "/api/v1/admin/activity" => staff(activity),
    GET "/api/v1/admin/metrics" => staff(metrics),
];

row! {
    #[derive(Default, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Counts {
        pub users: i64,
        pub banned_users: i64,
        pub guilds: i64,
        pub channels: i64,
        pub messages: i64,
        pub messages_last24h: i64,
        pub active_sessions: i64,
    }
}

/// All of each: this is for few people, and now and then.
const COUNTS: Query = Query {
    name: "how much there is",
    sql: "
SELECT (SELECT count(*) FROM users WHERE deleted_at IS NULL) AS users, (SELECT count(*) FROM users WHERE banned_at IS NOT NULL) AS banned_users,
  (SELECT count(*) FROM guilds WHERE deleted_at IS NULL) AS guilds, (SELECT count(*) FROM channels WHERE deleted_at IS NULL) AS channels, m.messages, m.messages_last24h,
  (SELECT count(*) FROM sessions WHERE revoked_at IS NULL AND expires_at > now()) AS active_sessions
FROM (SELECT count(*) AS messages, count(*) FILTER (WHERE created_at > now() - interval '24 hours') AS messages_last24h FROM messages WHERE deleted_at IS NULL) m",
};

async fn stats(cx: &Cx, _: Staff) -> Answer {
    #[derive(Serialize)]
    struct People {
        total: i64,
        banned: i64,
    }
    #[derive(Serialize)]
    struct Messages {
        total: i64,
        last24h: i64,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Stats {
        users: People,
        guilds: i64,
        channels: i64,
        messages: Messages,
        active_sessions: i64,
        generated_at: Millis,
    }
    let all: Counts = cx.searches.one(&COUNTS, []).await?.expect("a count is always there");
    ok_with("stats", &Stats {
        users: People { total: all.users, banned: all.banned_users },
        guilds: all.guilds,
        channels: all.channels,
        messages: Messages { total: all.messages, last24h: all.messages_last24h },
        active_sessions: all.active_sessions,
        generated_at: Millis::now(),
    })
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Person { id: Id, username: String, display_name: String, avatar_url: Option<String>, created_at: Millis }
}
row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Server { id: Id, name: String, icon_url: Option<String>, owner_id: Id, created_at: Millis }
}

const NEWEST_PEOPLE: Query =
    Query { name: "newest people", sql: "SELECT id, username, display_name, avatar_url, created_at FROM users WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 10" };
const NEWEST_SERVERS: Query = Query { name: "newest servers", sql: "SELECT id, name, icon_url, owner_id, created_at FROM guilds WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 10" };

async fn activity(cx: &Cx, _: Staff) -> Answer {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Activity {
        recent_users: Vec<Person>,
        recent_guilds: Vec<Server>,
    }
    let db = cx.db.connection().await?;
    let (recent_users, recent_guilds) = try_join!(db.all(&NEWEST_PEOPLE, []), db.all(&NEWEST_SERVERS, []))?;
    ok_with("activity", &Activity { recent_users, recent_guilds })
}

// ── How it goes ─────────────────────────────────────────────────────────────

row! {
    #[derive(Default, Serialize)]
    pub struct Calls { pub rooms: i64, pub participants: i64 }
}
row! {
    /// Written for later. After three tries one is given up.
    #[derive(Default, Serialize)]
    pub struct Waiting { pub pending: i64, pub due: i64 }
}

const ANYTHING: Query = Query { name: "is the database there", sql: "SELECT 1" };
const CALLS: Query = Query { name: "how many are in calls", sql: "SELECT count(DISTINCT channel_id) AS rooms, count(*) AS participants FROM voice_states" };
const WAITING: Query = Query {
    name: "how many messages wait for their time",
    sql: "SELECT count(*) AS pending, count(*) FILTER (WHERE scheduled_for <= now()) AS due FROM scheduled_messages WHERE attempts < 3",
};

/// Redis is not to keep anybody waiting who wants to know whether it is there.
const PATIENCE: Duration = Duration::from_secs(1);

/// What is said of the process is about this program, not about Node. Who is
/// connected is asked of Redis, where the gateways write it, and all the rest of
/// the database. Somebody who looks here may want to know what is broken, so there
/// is an answer also if something is.
async fn metrics(cx: &Cx, _: Staff) -> Answer {
    ok_with("metrics", &gathered(cx).await)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Process {
    pub uptime_seconds: u64,
    worker_id: u64,
    node_env: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Database {
    pub ok: bool,
    pub latency_ms: u64,
}

#[derive(Serialize)]
pub struct Cache {
    pub configured: bool,
    pub healthy: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Metrics {
    pub process: Process,
    pub gateway: Connected,
    pub counts: Counts,
    pub voice: Calls,
    pub scheduled_messages: Waiting,
    pub db: Database,
    pub redis: Cache,
    generated_at: Millis,
}

pub async fn gathered(cx: &Cx) -> Metrics {
    let asked = Instant::now();
    let is_there = cx.db.run(&ANYTHING, []).await;
    let latency = asked.elapsed();
    let counted = async {
        is_there?;
        try_join!(cx.searches.one(&COUNTS, []), cx.searches.one(&CALLS, []), cx.searches.one(&WAITING, []))
    };
    let (counted, pong, gateway) = join!(counted, cx.redis.ask(&["PING"], PATIENCE), connected(cx));
    let ok = counted.is_ok();
    let (counts, voice, scheduled_messages) = counted.unwrap_or_default();
    Metrics {
        process: Process {
            uptime_seconds: cx.started.elapsed().as_secs_f64().round() as u64,
            worker_id: cx.ids.number(),
            node_env: if cx.development { "development" } else { "production" },
        },
        gateway,
        counts: counts.unwrap_or_default(),
        voice: voice.unwrap_or_default(),
        scheduled_messages: scheduled_messages.unwrap_or_default(),
        db: Database { ok, latency_ms: latency.as_millis() as u64 },
        redis: Cache { configured: true, healthy: pong.is_ok() },
        generated_at: Millis::now(),
    }
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Connected {
    pub connections: i64,
    pub online_users: i64,
}

/// What the gateways say, each every 15 seconds (zk-gateway/src/start.rs). None
/// of them asks another, so somebody with connections to two counts twice. And
/// what one said a while ago is no longer so: it has stopped.
async fn connected(cx: &Cx) -> Connected {
    const STALE_MS: f64 = 45_000.0;
    #[derive(Deserialize)]
    struct Said {
        c: i64,
        u: i64,
        t: f64,
    }
    let all = cx.redis.hash("zekktris:gateway:stats", PATIENCE).await.unwrap_or_default();
    let now = Millis::now().0 as f64;
    let current = all.iter().filter_map(|(_, said)| serde_json::from_str(said).ok()).filter(|said: &Said| now - said.t <= STALE_MS);
    current.fold(Connected::default(), |all, said| Connected { connections: all.connections + said.c, online_users: all.online_users + said.u })
}
