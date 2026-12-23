//! Questions about this server, over plain HTTP: is it alive, is it ready, and
//! the numbers for a monitoring system. Caddy forwards none of them.

use crate::common::Common;
use crate::http::{Request, answer};
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering::Relaxed};
use std::sync::Arc;
use subtle::ConstantTimeEq as _;

const VERSION: &str = env!("CARGO_PKG_VERSION");

/// How far the start has come.
#[derive(Default)]
pub struct Health {
    /// Listening to the event bus. Without that the connections are deaf.
    pub bus: Arc<AtomicBool>,
    pub database: AtomicBool,
    step: AtomicU8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Step {
    Starting,
    /// Waiting for the API to bring the database up to date.
    Schema,
    Running,
    Stopping,
}

impl Health {
    pub fn at(&self, step: Step) {
        self.step.store(step as u8, Relaxed);
    }

    pub fn is_running(&self) -> bool {
        self.step.load(Relaxed) == Step::Running as u8
    }

    /// Why this server isn't ready, if it isn't.
    fn problem(&self) -> Option<&'static str> {
        const STARTING: u8 = Step::Starting as u8;
        const SCHEMA: u8 = Step::Schema as u8;
        const STOPPING: u8 = Step::Stopping as u8;
        match self.step.load(Relaxed) {
            STOPPING => Some("draining"),
            _ if !self.database.load(Relaxed) => Some("database-unreachable"),
            SCHEMA => Some("schema"),
            _ if !self.bus.load(Relaxed) => Some("redis-unreachable"),
            STARTING => Some("starting"),
            _ => None,
        }
    }

    pub fn respond(&self, request: &Request, all: &Common) -> Vec<u8> {
        if request.path == "/gateway" {
            return answer(426, &[("Upgrade", "websocket")], "");
        }
        match (request.method.as_str(), request.path.as_str()) {
            ("GET" | "HEAD", "/health") => {
                let up = zk_core::time::ticks_ms() / 1000;
                answer(200, &[], &format!(r#"{{"status":"ok","uptimeSeconds":{up},"version":"{VERSION}"}}"#))
            }
            ("GET" | "HEAD", "/health/ready") => match self.problem() {
                None => answer(200, &[], r#"{"status":"ready"}"#),
                Some(why) => answer(503, &[], &format!(r#"{{"status":"not-ready","reason":"{why}"}}"#)),
            },
            ("GET", "/metrics") => {
                let Some(token) = &all.config.metrics_token else {
                    return answer(404, &[], "");
                };
                let given = request.authorization.as_deref().and_then(|a| a.strip_prefix("Bearer "));
                if !bool::from(given.unwrap_or_default().as_bytes().ct_eq(token.as_bytes())) {
                    return answer(401, &[], "unauthorized");
                }
                answer(200, &[("Content-Type", "text/plain; version=0.0.4")], &self.metrics(all))
            }
            _ => answer(404, &[], ""),
        }
    }

    fn metrics(&self, all: &Common) -> String {
        let c = &all.counters;
        let gauge = |name: &str, help: &str, n: i64| {
            format!("# HELP zekktris_gw_{name} {help}\n# TYPE zekktris_gw_{name} gauge\nzekktris_gw_{name} {n}\n")
        };
        let count = |name: &str, help: &str, n: u64| {
            format!("# HELP zekktris_gw_{name} {help}\n# TYPE zekktris_gw_{name} counter\nzekktris_gw_{name} {n}\n")
        };
        [
            gauge("connections", "Open sockets.", c.connections.load(Relaxed)),
            gauge("identified", "Sockets someone is signed in on.", c.signed_in.load(Relaxed)),
            gauge("users", "People with an open socket.", c.users.load(Relaxed)),
            gauge("resumable_sessions", "Sessions waiting for their client.", c.ghosts.load(Relaxed)),
            gauge("identify_waiting", "Sign-ins waiting for their turn.", c.waiting.load(Relaxed)),
            gauge("bus_up", "Whether the event bus is there.", i64::from(self.bus.load(Relaxed))),
            count("events_in_total", "Events from the bus.", c.events_in.load(Relaxed)),
            count("signals_in_total", "Signals from the bus.", c.signals_in.load(Relaxed)),
            count("frames_out_total", "Events sent to clients.", c.frames_out.load(Relaxed)),
            count("ready_total", "Sessions started.", c.ready.load(Relaxed)),
            count("resumed_total", "Sessions resumed.", c.resumed.load(Relaxed)),
            count("refused_total", "Clients refused.", c.refused.load(Relaxed)),
            count("limited_total", "Sign-ins over the limit.", c.limited.load(Relaxed)),
            count("failed_total", "Sign-ins that failed on our side.", c.failed.load(Relaxed)),
            count("bus_gaps_total", "Times that messages were missed.", c.gaps.load(Relaxed)),
        ]
        .concat()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn is_ready_only_when_everything_is_there() {
        let h = Health::default();
        assert_eq!(h.problem(), Some("database-unreachable"));
        h.database.store(true, Relaxed);
        h.at(Step::Schema);
        assert_eq!(h.problem(), Some("schema"));
        h.at(Step::Starting);
        assert_eq!(h.problem(), Some("redis-unreachable"));
        h.bus.store(true, Relaxed);
        assert_eq!(h.problem(), Some("starting"));
        h.at(Step::Running);
        assert_eq!(h.problem(), None);
        h.bus.store(false, Relaxed);
        assert_eq!(h.problem(), Some("redis-unreachable"));
        h.at(Step::Stopping);
        assert_eq!(h.problem(), Some("draining"));
    }
}
