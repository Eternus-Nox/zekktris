//! What is looked at before the server starts, and by `zk-server check`: a line
//! for each thing, for whoever runs it (apps/api/src/startup-checks.ts). Better
//! not to start at all than to serve with something broken. What it can do
//! without is only reported.

use std::collections::BTreeSet;
use std::io::Write as _;
use std::path::Path;
use std::time::Instant;
use tokio::fs;
use zk_app::config::{AppConfig, Config};
use zk_app::push::State;
use zk_core::db::{self, ask};
use zk_core::migrations;
use zk_core::redis::Address;

/// What was found, or why the server can't start like that.
type Found = Result<String, String>;

struct Report {
    of: usize,
    looked_at: usize,
    broken: usize,
}

impl Report {
    async fn look(&mut self, what: &str, check: impl Future<Output = Found>) {
        self.looked_at += 1;
        print!("[{:2}/{}] {what:36} ... ", self.looked_at, self.of);
        // It may take a while, and then one wants to know what does.
        std::io::stdout().flush().ok();
        let begun = Instant::now();
        let found = check.await;
        self.broken += usize::from(found.is_err());
        let (mark, more) = match &found {
            Ok(more) => ("✓", more),
            Err(why) => ("✗", why),
        };
        println!("{mark} ({}ms)\n     {more}", begun.elapsed().as_millis());
    }
}

/// Whether the server can start. With `only_settings` nothing but them is
/// looked at: no database, no network, and nothing changes.
pub async fn pass(config: &Config, only_settings: bool) -> bool {
    let Some(app) = &config.app else { return true };
    let line = "═".repeat(64);
    println!("\n{line}\n  Zekktris API — startup checks\n{line}\n");
    let begun = Instant::now();
    let mut report = Report { of: if only_settings { 5 } else { 10 }, looked_at: 0, broken: 0 };
    report.look("Environment configuration", async { Ok(summary(config, app)) }).await;
    if !only_settings {
        report.look("Database connection", connection(&app.database)).await;
        report.look("Database migrations", up_to_date(&app.database, &app.migrations)).await;
        report.look("Database schema", tables(&app.database)).await;
        report.look("Upload directory", place_for_files(&app.uploads.folder)).await;
        report.look("Redis", redis(&app.redis)).await;
    }
    report.look("Voice / video (LiveKit)", async { Ok(voice(app)) }).await;
    for (state, (what, settings)) in app.push.states().into_iter().zip(NOTIFICATIONS) {
        report.look(&format!("Push notifications ({what})"), async { Ok(notifications(state, settings)) }).await;
    }
    let (ms, Report { of, broken, .. }) = (begun.elapsed().as_millis(), report);
    let end = if broken == 0 { format!("All {of} checks passed in {ms}ms") } else { format!("{broken} check(s) failed in {ms}ms — refusing to start") };
    println!("\n{line}\n  {end}\n{line}\n");
    broken == 0
}

/// What is missing or makes no sense has been refused before this.
fn summary(config: &Config, app: &AppConfig) -> String {
    let (host, port) = &config.listen;
    let proxy = if config.behind_proxy { ", behind a proxy" } else { "" };
    let mode = if app.development { ", for development" } else { "" };
    let sealed = if app.sealed.is_on() { "" } else { "\n     WARNING: without FIELD_ENCRYPTION_KEY the secrets of second factors and bots are kept as they are (openssl rand -hex 32)" };
    format!("listens on {host}:{port}{proxy}, registration is {}{mode}{sealed}", app.registration)
}

async fn connection(database: &db::Config) -> Found {
    let place = db::place(database);
    let said = ask(database, "SHOW server_version").await.map_err(|why| format!("cannot connect to {place}: {why}"))?;
    let version = said.first().and_then(|version| version.split(' ').next()).unwrap_or("?");
    Ok(format!("{place} (Postgres {version})"))
}

async fn up_to_date(database: &db::Config, folder: &Path) -> Found {
    let migrations::Done { all, new } = migrations::run(database, folder).await?;
    Ok(format!("applied/verified: {all}, of which {new} new"))
}

/// Without these nothing works. They can be missing although every migration is
/// noted, after a restore that went wrong.
const TABLES: [&str; 23] = [
    "attachments",
    "audit_log_entries",
    "bans",
    "channels",
    "dm_recipients",
    "guild_members",
    "guilds",
    "invites",
    "member_roles",
    "message_role_mentions",
    "message_user_mentions",
    "messages",
    "notification_overrides",
    "permission_overrides",
    "push_subscriptions",
    "reactions",
    "read_states",
    "relationships",
    "roles",
    "sessions",
    "signup_codes",
    "users",
    "voice_states",
];

async fn tables(database: &db::Config) -> Found {
    let there: BTreeSet<String> = ask(database, "SELECT tablename FROM pg_tables WHERE schemaname = 'public'").await?.into_iter().collect();
    let missing: Vec<&str> = TABLES.into_iter().filter(|table| !there.contains(*table)).collect();
    if missing.is_empty() { Ok(format!("{} tables present", TABLES.len())) } else { Err(format!("missing tables: {}", missing.join(", "))) }
}

/// Whether we can write there shows when we do.
async fn place_for_files(folder: &Path) -> Found {
    let file = folder.join(".zekktris-startup-probe");
    let tried = async {
        fs::create_dir_all(folder).await?;
        fs::write(&file, "ok").await?;
        fs::remove_file(&file).await
    };
    tried.await.map(|()| format!("{} (writable)", folder.display())).map_err(|why| format!("{}: {why}", folder.display()))
}

/// It may come up a moment after us. Whatever needs it waits for it.
async fn redis(address: &Address) -> Found {
    let more = match address.ask().await {
        Ok(()) => "answers".into(),
        Err(why) => format!("DOES NOT ANSWER ({why}) — going on without it: nothing new shows up by itself until it does"),
    };
    Ok(format!("{} {more}", address.place()))
}

fn voice(app: &AppConfig) -> String {
    if !app.calls.has_key {
        return "skipped (LIVEKIT_* not set — voice disabled)".into();
    }
    let Some(livekit) = &app.livekit else {
        return "configured, but without LIVEKIT_HTTP_URL nobody can be taken out of a call".into();
    };
    if livekit.has_a_short_secret() {
        return "configured — WARNING: the secret is short, use `openssl rand -hex 32`".into();
    }
    format!("configured ({})", app.calls.for_us.as_ref().and_then(|us| us.address.as_deref()).unwrap_or("its address can't be read"))
}

const NOTIFICATIONS: [(&str, &str); 3] = [("VAPID", "VAPID_*"), ("APNs / iOS", "APNS_*"), ("FCM / Android", "FCM_*")];

fn notifications(state: State, settings: &str) -> String {
    match state {
        State::Ready => "configured".into(),
        State::Missing => format!("skipped ({settings} not set)"),
        State::Broken(why) => format!("NOT WORKING — the key in {settings} can't be used: {why}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_folder_will_do_if_a_file_can_be_written_there() {
        let folder = std::env::temp_dir().join(format!("zk-checks-{}", std::process::id()));
        assert_eq!(place_for_files(&folder).await, Ok(format!("{} (writable)", folder.display())));
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 0);
        // Something else is in the place of the file.
        std::fs::create_dir(folder.join(".zekktris-startup-probe")).unwrap();
        assert!(place_for_files(&folder).await.is_err_and(|why| why.starts_with(&folder.display().to_string())));
        std::fs::remove_dir_all(&folder).unwrap();
    }
}
