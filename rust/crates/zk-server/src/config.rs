//! Settings, from the environment. Node starts this program and hands on its
//! own; the names are the same, and Node has looked at the values.

use crate::push;
use std::net::SocketAddr;
use zk_core::log::Level;
use zk_core::settings::Settings;
use zk_core::{db, redis};

#[derive(Debug)]
pub struct Config {
    /// A name or an address, and the port.
    pub listen: (String, u16),
    /// Where Node answers what isn't answered here.
    pub node: SocketAddr,
    /// A proxy is in front of us and says whose request it is.
    pub behind_proxy: bool,
    pub log_level: Level,
    /// The areas answered here: their names, or `all`.
    pub areas: Vec<String>,
    /// What answering takes. `None` without areas.
    pub app: Option<AppConfig>,
}

pub struct AppConfig {
    pub database: db::Config,
    pub redis: redis::Address,
    pub jwt_secret: String,
    pub public_url: String,
    pub registration: String,
    pub source_code: String,
    pub development: bool,
    /// The one its ids have, if whoever runs it chose that.
    pub nodes_number: Option<u64>,
    pub push: push::Settings,
}

/// Secrets stay out of whatever prints this.
impl std::fmt::Debug for AppConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("AppConfig")
    }
}

impl Config {
    /// `get` looks a name up in the environment.
    pub fn read(get: impl Fn(&str) -> Option<String>) -> Result<Config, Vec<String>> {
        let mut s = Settings::new(get);
        let host = s.text("HOST").unwrap_or("0.0.0.0".into());
        let port = s.number("PORT", 3000, 1, 65_535) as u16;
        let areas: Vec<String> = s.text("RUST_AREAS").unwrap_or_default().split(',').map(|a| a.trim().to_owned()).collect();
        let areas: Vec<String> = areas.into_iter().filter(|a| !a.is_empty() && a != "none").collect();
        let config = Config {
            listen: (host, port),
            behind_proxy: s.text("TRUST_PROXY").is_some_and(|v| v == "true" || v == "1"),
            node: s.or("NODE_ADDRESS", ([127, 0, 0, 1], 3001).into(), "must be an address and a port", |v| v.parse().ok()),
            log_level: s.or("LOG_LEVEL", Level::Info, "must be trace, debug, info, warn or error", Level::parse),
            app: if areas.is_empty() { None } else { AppConfig::read(&mut s) },
            areas,
        };
        if s.problems.is_empty() { Ok(config) } else { Err(s.problems) }
    }
}

impl AppConfig {
    fn read(s: &mut Settings<impl Fn(&str) -> Option<String>>) -> Option<AppConfig> {
        let database = s.required_as("DATABASE_URL", |url| db::address(url, "zekktris-server"));
        let redis = s.required_as("REDIS_URL", redis::Address::parse);
        Some(AppConfig {
            jwt_secret: s.required("JWT_SECRET"),
            public_url: s.text("PUBLIC_URL").unwrap_or("http://localhost:3000".into()),
            registration: s.text("ALLOW_REGISTRATION").unwrap_or("open".into()),
            source_code: s.text("SOURCE_CODE_URL").unwrap_or("https://github.com/Eternus-Nox/zekktris".into()),
            development: s.text("NODE_ENV").is_none_or(|v| v == "development"),
            nodes_number: s.text("WORKER_ID").and_then(|v| v.parse().ok()),
            push: push::Settings::read(s),
            database: database?,
            redis: redis?,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn has_nodes_defaults_and_names_every_bad_value() {
        let config = Config::read(|n| (n == "HOST").then(String::new)).unwrap();
        assert_eq!((config.listen, config.node.to_string()), (("0.0.0.0".into(), 3000), "127.0.0.1:3001".into()));
        assert!(!config.behind_proxy);
        let bad = Config::read(|n| Some(format!("{n}?"))).unwrap_err();
        assert_eq!(bad.len(), 5, "{bad:?}");
    }

    #[test]
    fn needs_a_database_only_for_answers_of_its_own() {
        for areas in ["", "none", " none , "] {
            let config = Config::read(|n| (n == "RUST_AREAS").then(|| areas.into())).unwrap();
            assert!(config.app.is_none() && config.areas.is_empty(), "{areas}");
        }
        let missing = Config::read(|n| (n == "RUST_AREAS").then(|| "messages, voice".into())).unwrap_err();
        assert_eq!(missing, ["DATABASE_URL: Required", "REDIS_URL: Required", "JWT_SECRET: Required"]);
    }
}
