//! Settings, from the environment. The names are Node's (apps/api/src/env.ts),
//! and what stops it from starting stops us.

use crate::cookies::Cookies;
use crate::files::Uploads;
use crate::rules::is_mail;
use crate::tokens::Tokens;
use crate::{jobs, livekit, mail, push, sealed, secrets};
use std::net::SocketAddr;
use std::path::PathBuf;
use url::Url;
use zk_core::log::Level;
use zk_core::settings::{Settings, whole};
use zk_core::{db, js, redis};

#[derive(Debug)]
pub struct Config {
    /// A name or an address, and the port.
    pub listen: (String, u16),
    /// Where Node answers what isn't answered here. `None`: there is none, and
    /// nothing is left to it.
    pub node: Option<SocketAddr>,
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
    pub tokens: Tokens,
    pub cookies: Cookies,
    pub sealed: sealed::Keys,
    pub public_url: String,
    pub registration: String,
    /// The address of whoever is to be the first admin.
    pub first_admin: Option<String>,
    /// For a program that watches this one.
    pub metrics_token: Option<String>,
    pub source_code: String,
    /// The commit that this was built from.
    pub version: String,
    pub development: bool,
    /// The one its ids have, if whoever runs it chose that.
    pub nodes_number: Option<u64>,
    pub push: push::Settings,
    /// Whether it is said where to give mail, and from whom.
    pub livekit: Option<livekit::Settings>,
    pub passes: Option<livekit::Passes>,
    pub calls: livekit::Setup,
    pub mail: Option<mail::Settings>,
    /// A file with certificates of whoever else is to be believed, as Node
    /// takes it.
    pub trusted: Option<String>,
    pub uploads: Uploads,
    /// How the database gets to where this version wants it.
    pub migrations: PathBuf,
    pub machine: Machine,
    /// The program that makes pictures smaller.
    pub media: PathBuf,
    pub jobs: jobs::Settings,
    /// Whether our answers are compared with Node's (proof.rs). Always, but in
    /// a twin run, which is to see ours.
    pub watched: bool,
}

/// The folders that we have in common with the machine this runs on.
pub struct Machine {
    /// Here it says how it is, and here is left what is wanted of it
    /// (scripts/agent.sh).
    pub control: PathBuf,
    /// Written by scripts/backup.sh. Nobody can write here from in here.
    pub backups: PathBuf,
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
        // Where there is no Node all is done here, whatever else is said.
        let is_alone = get("NODE_ADDRESS").is_some_and(|node| node.trim() == "none");
        let mut s = Settings::new(|name: &str| match name {
            "RUST_AREAS" | "RUST_JOBS" if is_alone => Some("all".into()),
            "RUST_PROOF" if is_alone => Some("off".into()),
            _ => get(name),
        });
        let host = s.text("HOST").unwrap_or("0.0.0.0".into());
        let port = s.number("PORT", 3000, 1, 65_535) as u16;
        let areas: Vec<String> = s.text("RUST_AREAS").unwrap_or_default().split(',').map(|a| a.trim().to_owned()).collect();
        let areas: Vec<String> = areas.into_iter().filter(|a| !a.is_empty() && a != "none").collect();
        let config = Config {
            listen: (host, port),
            behind_proxy: s.text("TRUST_PROXY").is_some_and(|v| v == "true" || v == "1"),
            node: s.or("NODE_ADDRESS", Some(([127, 0, 0, 1], 3001).into()), "must be an address and a port, or none", |v| if is_alone { Some(None) } else { v.parse().ok().map(Some) }),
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
        looked_through(s, database.as_ref());
        let public_url = address(s, "PUBLIC_URL", "http://localhost:3000");
        let jwt_secret = s.required("JWT_SECRET");
        let tokens = Tokens::read(s, &jwt_secret);
        let secure = s.text("COOKIE_SECURE").is_some_and(|v| v == "true" || v == "1");
        Some(AppConfig {
            jwt_secret,
            cookies: Cookies::new(tokens.refresh_seconds, s.text("COOKIE_DOMAIN").as_deref(), secure),
            tokens,
            sealed: sealed::Keys::read(s),
            registration: s.text("ALLOW_REGISTRATION").unwrap_or("open".into()),
            first_admin: s.text("BOOTSTRAP_ADMIN_EMAIL").map(|address| address.to_lowercase()),
            metrics_token: s.text("METRICS_TOKEN"),
            source_code: address(s, "SOURCE_CODE_URL", "https://github.com/Eternus-Nox/zekktris"),
            version: s.text("GIT_SHA").unwrap_or("dev".into()),
            development: s.text("NODE_ENV").is_none_or(|v| v == "development"),
            nodes_number: s.or("WORKER_ID", None, "must be a whole number from 0 to 1023", |v| whole(v, 0..=1023).map(Some)),
            push: push::Settings::read(s),
            livekit: livekit::Settings::read(s),
            passes: livekit::Passes::read(s, &public_url),
            calls: livekit::Setup::read(s, &public_url),
            public_url,
            mail: mail::Settings::read(s),
            trusted: s.text("NODE_EXTRA_CA_CERTS"),
            uploads: Uploads {
                folder: s.text("UPLOAD_DIR").unwrap_or("/data/uploads".into()).into(),
                most: s.number("MAX_UPLOAD_SIZE_MB", 100, 1, 10_000),
                most_of_a_film: s.number("MAX_VIDEO_UPLOAD_SIZE_MB", 0, 0, 10_000),
                most_in_a_message: s.number("MAX_FILES_PER_MESSAGE", 10, 1, 100),
            },
            migrations: s.text("MIGRATIONS_DIR").unwrap_or("/app/migrations".into()).into(),
            machine: Machine {
                control: s.text("CONTROL_DIR").unwrap_or("/data/control".into()).into(),
                backups: s.text("BACKUP_DIR").unwrap_or("/data/backups".into()).into(),
            },
            media: s.text("ZK_MEDIA").unwrap_or("/usr/local/bin/zk-media".into()).into(),
            jobs: jobs::Settings::read(s),
            watched: s.text("RUST_PROOF").as_deref() != Some("off"),
            database: database?,
            redis: redis?,
        })
    }
}

/// As it goes into mails and links: without what may stand around it in a file.
fn address(s: &Settings<impl Fn(&str) -> Option<String>>, name: &str, default: &str) -> String {
    s.text(name).map_or_else(|| default.to_owned(), |text| js::trim(&text).to_owned())
}

/// What is wrong with the ones that are only text here.
fn looked_through(s: &mut Settings<impl Fn(&str) -> Option<String>>, database: Option<&db::Config>) {
    s.expect("NODE_ENV", "must be development, test or production", |text| ["development", "test", "production"].contains(&text));
    s.expect("ALLOW_REGISTRATION", "must be open, invite-only or closed", |text| ["open", "invite-only", "closed"].contains(&text));
    for name in ["PUBLIC_URL", "SOURCE_CODE_URL"] {
        s.expect(name, "must be an address like https://chat.example.com", |text| Url::parse(text).is_ok());
    }
    for name in ["BOOTSTRAP_ADMIN_EMAIL", "SMTP_FROM", "VAPID_CONTACT_EMAIL"] {
        s.expect(name, "must be a mail address", is_mail);
    }
    // One of them alone means nothing. Whether they belong together is told later.
    let pair = ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY"];
    if pair.iter().all(|name| s.text(name).is_some()) {
        s.expect(pair[0], "must be 65 bytes as base64url", |text| push::decoded::<65>(text).is_some());
        s.expect(pair[1], "must be 32 bytes as base64url", |text| push::decoded::<32>(text).is_some());
    }
    secrets::check(s, database);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn has_nodes_defaults_and_names_every_bad_value() {
        let config = Config::read(|n| (n == "HOST").then(String::new)).unwrap();
        assert_eq!((config.listen, config.node.unwrap().to_string()), (("0.0.0.0".into(), 3000), "127.0.0.1:3001".into()));
        assert!(!config.behind_proxy);
        let bad = Config::read(|n| Some(format!("{n}?"))).unwrap_err();
        assert_eq!(bad.len(), 34, "{bad:#?}");
    }

    #[test]
    fn without_node_all_is_done_here() {
        let config = Config::read(|name| {
            Some(match name {
                "NODE_ADDRESS" => " none ".into(),
                "RUST_AREAS" => "voice".into(),
                "RUST_JOBS" => "none".into(),
                "DATABASE_URL" => "postgres://127.0.0.1/x".into(),
                "REDIS_URL" => "redis://127.0.0.1".into(),
                "JWT_SECRET" => "abcdefgh".repeat(4),
                "JWT_REFRESH_SECRET" => "stuvwxyz".repeat(4),
                "PUBLIC_URL" => " https://chat.example.com\r".into(),
                _ => return None,
            })
        });
        let config = config.unwrap();
        assert!(config.node.is_none());
        assert_eq!(config.areas, ["all"]);
        let app = config.app.unwrap();
        assert!(!app.watched);
        assert_eq!(app.jobs.ours, ["all"]);
        assert_eq!(app.public_url, "https://chat.example.com");
    }

    #[test]
    fn needs_a_database_only_for_answers_of_its_own() {
        for areas in ["", "none", " none , "] {
            let config = Config::read(|n| (n == "RUST_AREAS").then(|| areas.into())).unwrap();
            assert!(config.app.is_none() && config.areas.is_empty(), "{areas}");
        }
        let missing = Config::read(|n| (n == "RUST_AREAS").then(|| "messages, voice".into())).unwrap_err();
        assert_eq!(missing, ["DATABASE_URL: Required", "REDIS_URL: Required", "JWT_SECRET: Required", "JWT_REFRESH_SECRET: Required"]);
    }
}
