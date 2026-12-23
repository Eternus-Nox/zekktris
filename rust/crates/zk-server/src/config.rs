//! Settings, from the environment. Node starts this program and hands on its
//! own; the names are the same.

use std::net::{IpAddr, SocketAddr};
use zk_core::log::Level;
use zk_core::settings::Settings;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    pub listen: SocketAddr,
    /// Where Node answers what isn't answered here.
    pub node: SocketAddr,
    pub log_level: Level,
}

impl Config {
    /// `get` looks a name up in the environment.
    pub fn read(get: impl Fn(&str) -> Option<String>) -> Result<Config, Vec<String>> {
        let mut s = Settings::new(get);
        let host = s.or("HOST", IpAddr::from([0, 0, 0, 0]), "must be an IP address", |v| v.parse().ok());
        let port = s.number("PORT", 3000, 1, 65_535) as u16;
        let config = Config {
            listen: SocketAddr::new(host, port),
            node: s.or("NODE_ADDRESS", ([127, 0, 0, 1], 3001).into(), "must be an address and a port", |v| v.parse().ok()),
            log_level: s.or("LOG_LEVEL", Level::Info, "must be trace, debug, info, warn or error", Level::parse),
        };
        if s.problems.is_empty() { Ok(config) } else { Err(s.problems) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn has_nodes_defaults_and_names_every_bad_value() {
        let config = Config::read(|n| (n == "HOST").then(String::new)).unwrap();
        assert_eq!((config.listen.to_string(), config.node.to_string()), ("0.0.0.0:3000".into(), "127.0.0.1:3001".into()));
        let bad = Config::read(|n| Some(format!("{n}?"))).unwrap_err();
        assert_eq!(bad.len(), 4);
    }
}
