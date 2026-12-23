//! Settings, from the environment.
//!
//! Names, defaults and rules are the API's where it has the same setting
//! (apps/api/src/env.ts). An empty value counts as not set: Compose passes one
//! for whatever `.env` doesn't have. A bad value stops the start, with a line
//! for each.

use zk_core::log::Level;
use zk_core::settings::Settings;
use std::net::IpAddr;

#[derive(Clone)]
pub struct Config {
    pub database_url: String,
    pub db_pool_max: usize,
    pub redis_url: String,
    pub jwt_secret: String,
    pub log_level: Level,
    /// Believe the proxy's word for where a client comes from.
    pub trust_proxy: bool,
    /// Per minute; 0 switches the limit off.
    pub connects_per_ip: u64,
    pub identifies_per_user: u64,
    /// 0: as many as the open-files limit allows.
    pub max_connections: usize,
    /// READYs a second when everyone comes back at once.
    pub ready_per_second: u32,
    pub metrics_token: Option<String>,
    pub host: IpAddr,
    /// Several, because Caddy can hold about 28,000 connections to one.
    pub ports: Vec<u16>,
    /// Threads that serve connections; 0: by the number of cores.
    pub shards: usize,
}

/// Secrets stay out of whatever prints this.
impl std::fmt::Debug for Config {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Config")
    }
}

impl Config {
    /// `get` looks a name up in the environment.
    pub fn read(get: impl Fn(&str) -> Option<String>) -> Result<Config, Vec<String>> {
        let mut r = Settings::new(get);
        let port = |v: &str| v.trim().parse().ok().filter(|p: &u16| *p > 0);
        let first = r.or("PORT", 4000, "must be a port", port);
        let more = |v: &str| v.split(',').map(port).collect::<Option<Vec<u16>>>();
        let mut ports = r.or("GATEWAY_EXTRA_PORTS", vec![], "must be ports separated by commas", more);
        ports.retain(|p| *p != first);
        ports.insert(0, first);
        let config = Config {
            database_url: r.required("DATABASE_URL"),
            db_pool_max: r.number("GATEWAY_DB_POOL_MAX", 10, 3, 1000) as usize,
            redis_url: r.required("REDIS_URL"),
            jwt_secret: r.required("JWT_SECRET"),
            log_level: r.or("LOG_LEVEL", Level::Info, "must be trace, debug, info, warn or error", Level::parse),
            trust_proxy: r.text("TRUST_PROXY").is_some_and(|v| v == "true" || v == "1"),
            connects_per_ip: r.number("GATEWAY_CONNECTS_PER_MINUTE_PER_IP", 120, 0, u64::MAX),
            identifies_per_user: r.number("GATEWAY_IDENTIFIES_PER_MINUTE_PER_USER", 60, 0, u64::MAX),
            max_connections: r.number("GATEWAY_MAX_CONNECTIONS", 0, 0, 10_000_000) as usize,
            ready_per_second: r.number("GATEWAY_READY_PER_SECOND", 300, 1, 1_000_000) as u32,
            metrics_token: r.text("METRICS_TOKEN"),
            host: r.or("HOST", IpAddr::from([0, 0, 0, 0]), "must be an IP address", |v| v.parse().ok()),
            ports,
            shards: r.number("GATEWAY_THREADS", 0, 0, 64) as usize,
        };
        if !config.jwt_secret.is_empty() && config.jwt_secret.len() < 32 {
            r.problems.push("JWT_SECRET: must be at least 32 characters".into());
        }
        if config.metrics_token.as_ref().is_some_and(|t| t.len() < 16) {
            r.problems.push("METRICS_TOKEN: must be at least 16 characters".into());
        }
        if r.problems.is_empty() { Ok(config) } else { Err(r.problems) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(set: &[(&str, &str)]) -> Result<Config, Vec<String>> {
        let needed = [
            ("DATABASE_URL", "postgres://u:p@db/d"),
            ("REDIS_URL", "redis://cache:6379"),
            ("JWT_SECRET", "0123456789abcdef0123456789abcdef"),
        ];
        let find = |list: &[(&str, &str)], n: &str| list.iter().find(|(k, _)| *k == n).map(|(_, v)| (*v).to_owned());
        Config::read(|n| find(set, n).or_else(|| find(&needed, n)))
    }

    #[test]
    fn has_the_apis_defaults() {
        let c = read(&[("GATEWAY_CONNECTS_PER_MINUTE_PER_IP", ""), ("LOG_LEVEL", ""), ("TRUST_PROXY", "yes")]).unwrap();
        assert_eq!((c.connects_per_ip, c.identifies_per_user, c.max_connections), (120, 60, 0));
        assert_eq!((c.log_level, c.trust_proxy, c.ports), (Level::Info, false, vec![4000]));
        let c = read(&[("TRUST_PROXY", "1"), ("GATEWAY_EXTRA_PORTS", "4001, 4002,4000"), ("GATEWAY_IDENTIFIES_PER_MINUTE_PER_USER", "0")]);
        let c = c.unwrap();
        assert_eq!((c.trust_proxy, c.ports, c.identifies_per_user), (true, vec![4000, 4001, 4002], 0));
        assert_eq!(format!("{:?}", read(&[]).unwrap()), "Config");
    }

    #[test]
    fn names_every_bad_value_at_once() {
        let bad = read(&[
            ("DATABASE_URL", ""),
            ("JWT_SECRET", "short"),
            ("GATEWAY_CONNECTS_PER_MINUTE_PER_IP", "1.5"),
            ("GATEWAY_DB_POOL_MAX", "2"),
            ("LOG_LEVEL", "loud"),
            ("METRICS_TOKEN", "tiny"),
            ("GATEWAY_EXTRA_PORTS", "4001,x"),
        ]);
        let bad = bad.unwrap_err().join("\n");
        for name in ["DATABASE_URL: Required", "JWT_SECRET: must be at least 32", "PER_IP: must be a whole number from 0", "POOL_MAX: must be a whole number from 3 to 1000", "LOG_LEVEL:", "METRICS_TOKEN:", "EXTRA_PORTS:"] {
            assert!(bad.contains(name), "{name} in\n{bad}");
        }
        assert!(!bad.contains("short") && !bad.contains("tiny"));
    }
}
