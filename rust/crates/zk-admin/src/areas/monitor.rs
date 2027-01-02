//! Numbers for a program that watches this one, like Prometheus (`/metrics` in
//! apps/api/src/server.ts). Our proxy lets nobody from outside in here, and without a
//! token in the settings there is nothing to see for anybody.

use super::overview::{Metrics, gathered};
use crate::refusal::nowhere;
use crate::request::{Answer, Cx, header, text};
use crate::routes::{Route, routes};
use zk_app::secrets::same;
use zk_app::signin::anyone;

pub static ROUTES: &[Route] = routes![GET "/metrics" => anyone(read)];

async fn read(cx: &Cx, (): ()) -> Answer {
    let token = cx.metrics_token.as_deref().ok_or_else(nowhere)?;
    let given = header(&cx.head.headers, "authorization");
    if !same(given.as_deref().and_then(|given| given.strip_prefix("Bearer ")).unwrap_or_default(), token) {
        return text(401, "text/plain; charset=UTF-8", "unauthorized\n");
    }
    text(200, "text/plain; version=0.0.4; charset=utf-8", written(&gathered(cx).await))
}

fn written(m: &Metrics) -> String {
    let all = [
        ("uptime_seconds", "Process uptime in seconds.", m.process.uptime_seconds as i64),
        ("gateway_connections", "Open gateway WebSocket connections.", m.gateway.connections),
        ("gateway_online_users", "Distinct users with a live connection.", m.gateway.online_users),
        ("users_total", "Non-deleted user accounts.", m.counts.users),
        ("users_banned", "Banned user accounts.", m.counts.banned_users),
        ("guilds_total", "Non-deleted guilds.", m.counts.guilds),
        ("channels_total", "Non-deleted channels.", m.counts.channels),
        ("messages_total", "Non-deleted messages.", m.counts.messages),
        ("messages_last_24h", "Messages created in the last 24h.", m.counts.messages_last24h),
        ("active_sessions", "Unexpired, unrevoked sessions.", m.counts.active_sessions),
        ("voice_rooms", "Channels with at least one voice participant.", m.voice.rooms),
        ("voice_participants", "Total voice participants.", m.voice.participants),
        ("scheduled_messages_pending", "Pending scheduled messages.", m.scheduled_messages.pending),
        ("scheduled_messages_due", "Scheduled messages past their send time.", m.scheduled_messages.due),
        ("db_up", "Database reachable (1/0).", m.db.ok.into()),
        ("db_latency_ms", "Latency of a trivial DB query, ms.", m.db.latency_ms as i64),
        ("redis_configured", "REDIS_URL is set (1/0).", m.redis.configured.into()),
        ("redis_up", "Redis ping succeeded (1/0).", m.redis.healthy.into()),
    ];
    all.iter().map(|(name, help, value)| format!("# HELP zekktris_{name} {help}\n# TYPE zekktris_{name} gauge\nzekktris_{name} {value}\n")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use zk_app::app::App;

    /// What it says without a body: how it went, and how much there is to read.
    async fn asked(token: Option<&str>, given: Option<&str>) -> Option<(u16, usize)> {
        let mut app = Arc::into_inner(App::for_tests()?).unwrap();
        app.metrics_token = token.map(Into::into);
        let mut cx = Cx::for_tests(&Arc::new(app), Vec::new(), "");
        if let Some(given) = given {
            cx.head.headers.insert("authorization", given.parse().unwrap());
        }
        Some(read(&cx, ()).await.map_or_else(|no| (no.status.as_u16(), 0), |reply| (reply.status.as_u16(), reply.body.lines().count())))
    }

    #[tokio::test]
    async fn is_for_whoever_has_the_token() {
        let ours = Some("as long as it has to be");
        let Some(nothing) = asked(None, None).await else { return };
        assert_eq!(nothing, (404, 0));
        for (token, given, answer) in [
            (None, Some("Bearer "), (404, 0)), (None, Some("Bearer as long as it has to be"), (404, 0)),
            (ours, None, (401, 1)), (ours, Some(""), (401, 1)), (ours, Some("Bearer "), (401, 1)), (ours, Some("as long as it has to be"), (401, 1)),
            (ours, Some("Bearer as long as it has to"), (401, 1)), (ours, Some("Bearer as long as it has to be"), (200, 54)),
        ] {
            assert_eq!(asked(token, given).await, Some(answer), "{given:?}");
        }
    }
}
