//! What is done here without being asked (zk_app::jobs).

mod unused;

use crate::app::App;
use crate::refusal::Refusal;
use std::sync::Arc;
use zk_app::jobs::{Job, MINUTE, counted, first_after, jobs, tidy};
use zk_core::db::Query;

pub static ALL: &[Job] = jobs![
    "inactive-accounts", |settings| settings.unused_for.and(first_after(5 * MINUTE, settings.clean_up)) => unused::delete,
    "push-endpoints", |settings| first_after(5 * MINUTE, settings.clean_up) => forget_push_endpoints,
    // Also where no account is ever deleted for not being used.
    "sessions", |settings| first_after(5 * MINUTE, settings.clean_up) => forget_sessions,
];

/// Devices signed out, passwords changed: such rows would stay forever. But everybody's
/// last one stays. It says when they were here last, and without it an account would look
/// as if nobody had used it since it was made (unused.rs).
const OLD_SESSIONS: Query = Query {
    name: "sessions that ended long ago are forgotten",
    sql: counted!(
        "DELETE FROM sessions s WHERE expires_at < now() - interval '7 days' AND EXISTS (
  SELECT 1 FROM sessions later WHERE later.user_id = s.user_id AND (later.last_used_at, later.id) > (s.last_used_at, s.id)
)"
    ),
};
/// Where they were then, and with what.
const LAST_PLACES: Query = Query {
    name: "where a session was that ended long ago is forgotten",
    sql: counted!(
        "UPDATE sessions SET user_agent = NULL, ip_address = NULL, previous_refresh_token_hash = NULL
WHERE expires_at < now() - interval '7 days' AND num_nonnulls(user_agent, ip_address, previous_refresh_token_hash) > 0"
    ),
};

async fn forget_sessions(app: &Arc<App>) -> Result<(), Refusal> {
    tidy(app, &OLD_SESSIONS).await?;
    tidy(app, &LAST_PLACES).await
}

/// Until then an app is told that it gets no notifications any more
/// (zk-people/src/areas/people/devices.rs).
const OLD_PUSH_ENDPOINTS: Query = Query {
    name: "push endpoints dropped long ago are forgotten",
    sql: counted!("DELETE FROM dropped_push_endpoints WHERE dropped_at < now() - interval '60 days'"),
};

async fn forget_push_endpoints(app: &Arc<App>) -> Result<(), Refusal> {
    tidy(app, &OLD_PUSH_ENDPOINTS).await
}
