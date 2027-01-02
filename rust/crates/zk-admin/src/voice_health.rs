//! What ops/livekit-guard.sh asks every five minutes, in the container: whether
//! LiveKit answers us, and whether anybody is in a call or about to be in one
//! (apps/api/src/services/livekitHealth.ts). It restarts a LiveKit that hangs,
//! and once a week one that nobody uses.
//!
//! Codes and numbers only: whoever runs the server may show its log to others.

use serde::Serialize;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::join;
use tokio::time::timeout;
use zk_app::config::AppConfig;
use zk_app::livekit::{Failed, LiveKit, PATIENCE, Settings};
use zk_app::outside::{Outside, Why};
use zk_core::db::{self, ask};

/// The guard reads it with `sed`, so it is flat, and no name comes twice.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Health {
    configured: bool,
    sfu: &'static str,
    /// Nothing isn't 0: nobody knows.
    rooms: Option<u32>,
    participants: Option<u32>,
    publishers: Option<u32>,
    db: &'static str,
    /// Who should be in a call as far as we know. Some may be gone.
    voice_states: Option<u32>,
    /// Of those, whoever came in the last ten minutes. A pass is good for five,
    /// so they may still be on their way.
    recent_joins: Option<u32>,
    took_ms: u32,
}

/// One line of JSON.
pub async fn look(app: AppConfig) -> String {
    let begun = Instant::now();
    let configured = app.livekit.is_some();
    let (calls, seats) = join!(calls(app.livekit, app.trusted.as_deref()), seats(&app.database));
    let (sfu, [rooms, participants, publishers]) = known(calls);
    let (db, [voice_states, recent_joins]) = known(seats);
    let took_ms = begun.elapsed().as_millis() as u32;
    let health = Health { configured, sfu, rooms, participants, publishers, db, voice_states, recent_joins, took_ms };
    serde_json::to_string(&health).expect("numbers and words")
}

/// An error is the code for it.
type Counted<const N: usize> = Result<[u32; N], &'static str>;

fn known<const N: usize>(counted: Counted<N>) -> (&'static str, [Option<u32>; N]) {
    counted.map_or_else(|code| (code, [None; N]), |numbers| ("ok", numbers.map(Some)))
}

/// The rooms, who is in them, and who of those sends something.
async fn calls(livekit: Option<Settings>, trusted: Option<&str>) -> Counted<3> {
    let Some(settings) = livekit else { return Err("unconfigured") };
    let livekit = LiveKit::new(settings, Arc::new(Outside::new(trusted))).ok_or("error")?;
    let rooms = livekit.rooms(PATIENCE).await.map_err(|why| code(&why))?;
    Ok([rooms.len() as u32, rooms.iter().map(|room| room.people).sum(), rooms.iter().map(|room| room.publishers).sum()])
}

/// The guard does something else about each.
fn code(why: &Failed) -> &'static str {
    match why {
        Failed::Refused { status: 401 | 403, .. } => "auth",
        Failed::Refused { status: 500.., .. } => "http5xx",
        Failed::NoAnswer(Why::Refused) => "refused",
        Failed::NoAnswer(Why::TooSlow) => "timeout",
        _ => "error",
    }
}

/// By the clock of the database, which has also written down when they came.
const SEATS: &str = "SELECT concat_ws(' ', count(*), count(*) FILTER (WHERE joined_at > now() - interval '10 minutes')) FROM voice_states";
/// It may wait for a restore.
const PATIENCE_WITH_THE_DATABASE: Duration = Duration::from_secs(3);

async fn seats(database: &db::Config) -> Counted<2> {
    let said = timeout(PATIENCE_WITH_THE_DATABASE, ask(database, SEATS)).await.map_err(|_| "timeout")?.map_err(|_| "error")?;
    let numbers: Option<Vec<u32>> = said.first().and_then(|line| line.split(' ').map(|n| n.parse().ok()).collect());
    numbers.and_then(|numbers| numbers.try_into().ok()).ok_or("error")
}

#[cfg(test)]
mod tests {
    use super::*;
    use zk_core::db::{address, for_tests};

    #[test]
    fn each_failure_has_its_code() {
        let refused = |status| Failed::Refused { status, code: String::new(), why: String::new() };
        for (why, expected) in [
            (refused(401), "auth"),
            (refused(403), "auth"),
            (refused(404), "error"),
            (refused(500), "http5xx"),
            (refused(503), "http5xx"),
            (Failed::NoAnswer(Why::Refused), "refused"),
            (Failed::NoAnswer(Why::TooSlow), "timeout"),
            (Failed::NoAnswer(Why::NoAddress), "error"),
            (Failed::NotLiveKit, "error"),
        ] {
            assert_eq!(code(&why), expected, "{why:?}");
        }
    }

    #[tokio::test]
    async fn counts_who_should_be_in_a_call() {
        let Some(database) = for_tests() else { return };
        let [all, recent] = seats(&database).await.unwrap();
        assert!(recent <= all);
        assert_eq!(seats(&address("postgres://test@127.0.0.1:1/test", "test").unwrap()).await, Err("error"));
    }
}
