//! What the staff see of the machine this runs on, and ask of it
//! (`/admin/backups` and `/admin/maintenance` in apps/api/src/routes/admin.ts).
//!
//! Nothing of it can be done from in here. Whoever makes a backup, or puts a new
//! version in the place of this one, rules over the whole machine, and a program
//! that all the world talks to had better not. So what is wanted is left in a
//! file, and scripts/agent.sh, which looks for it every minute, has its own list
//! of what it does.

mod diagnosis;
mod guard;
mod live;

use crate::refusal::{bad_request, internal};
use crate::request::{Answer, Cx, ok};
use crate::routes::{Route, routes};
use crate::rules::one_of;
use crate::staff::{Staff, staff};
use serde::{Serialize, Serializer};
use serde_json::value::RawValue;
use std::fs::{self, Metadata, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, UNIX_EPOCH};
use tokio::task::spawn_blocking;
use zk_core::db::{Json, Millis, changing};
use zk_core::id::Id;
use zk_core::json::{Value, compact};
use zk_core::{random, time};

pub static ROUTES: &[Route] = routes![
    GET "/api/v1/admin/backups" => staff(backups),
    POST "/api/v1/admin/maintenance" => staff(ask),
    GET "/api/v1/admin/voice-diagnostic" => staff(diagnosis::diagnose),
    GET "/api/v1/admin/voice-live" => staff(live::live),
];

// ── How it is ───────────────────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Upkeep {
    #[serde(flatten)]
    backups: Backups,
    /// As the machine wrote them.
    last_job: Option<Json>,
    pending: bool,
    schedule: Option<Json>,
    #[serde(flatten)]
    agent: Agent,
    voice_guard: Option<Json>,
}

async fn backups(cx: &Cx, _: Staff) -> Answer {
    let (app, now) = (cx.app(), time::unix_ms() as f64);
    let look = move || {
        let (control, status) = (&app.machine.control, app.machine.control.join("status"));
        Upkeep {
            backups: Backups::found(&app.machine.backups, now),
            last_job: json(&status.join("last.json")),
            pending: is_something_wanted(&control.join("requests")),
            schedule: json(&status.join("schedule.json")),
            agent: Agent::seen(&status, now),
            voice_guard: guard::status(&status.join("livekit.json"), now),
        }
    };
    ok(&spawn_blocking(look).await.map_err(internal)?)
}

/// The last one is older than that: a night that was left out is no reason to
/// worry yet.
const OLD_AFTER_HOURS: f64 = 36.0;
const MOST_LISTED: usize = 20;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Backups {
    /// Whether there is such a folder.
    configured: bool,
    directory: String,
    count: usize,
    total_bytes: u64,
    newest: Option<Bundle>,
    stale: bool,
    snapshots: Vec<Bundle>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Bundle {
    filename: String,
    bytes: u64,
    taken_at: Millis,
    #[serde(serialize_with = "as_javascript")]
    age_hours: f64,
}

/// 36, and not 36.0.
fn as_javascript<S: Serializer>(number: &f64, s: S) -> Result<S::Ok, S::Error> {
    Json::from(&Value::Number(*number)).serialize(s)
}

impl Backups {
    fn found(folder: &Path, now: f64) -> Backups {
        let names = names_in(folder);
        let bundle = |name: &String| {
            let about = Some(name).filter(|name| name.starts_with("zekktris-") && name.ends_with(".tar.gz"));
            // It may just be leaving.
            let about = about.and_then(|name| fs::metadata(folder.join(name)).ok()).filter(Metadata::is_file)?;
            let at = written(&about)?;
            let age_hours = round((now - at) / 3_600_000.0 * 10.0) / 10.0;
            Some(Bundle { filename: name.clone(), bytes: about.len(), taken_at: Millis(at as i64), age_hours })
        };
        let mut all: Vec<Bundle> = names.iter().flatten().filter_map(bundle).collect();
        all.sort_by(|a, b| b.taken_at.0.cmp(&a.taken_at.0).then_with(|| a.filename.cmp(&b.filename)));
        Backups {
            configured: names.is_some(),
            directory: folder.to_string_lossy().into(),
            count: all.len(),
            total_bytes: all.iter().map(|bundle| bundle.bytes).sum(),
            stale: all.first().is_none_or(|newest| newest.age_hours > OLD_AFTER_HOURS),
            newest: all.first().cloned(),
            snapshots: all.into_iter().take(MOST_LISTED).collect(),
        }
    }
}

const MINUTE: f64 = 60_000.0;
/// It writes down every minute how it is. Two may be missing.
const AGENT_WRITES_WITHIN: f64 = 3.0 * MINUTE;
/// While it works on something it can't, and the log of that grows instead. One
/// that is silent for longer hangs, or ended with the machine.
const JOB_WRITES_WITHIN: f64 = 60.0 * MINUTE;
/// Nobody clears the logs away. What goes on was asked for since then.
const LOOKED_AT: f64 = 24.0 * 60.0 * MINUTE;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Agent {
    /// Whether anybody takes what is asked.
    agent_running: bool,
    job_running: bool,
}

impl Agent {
    fn seen(status: &Path, now: f64) -> Agent {
        let written = |name: &str| written(&fs::metadata(status.join(name)).ok()?);
        let last = written("last.json").unwrap_or_default();
        let goes_on = |name: &String| {
            let is_recent = asked_at(name).is_some_and(|asked| now - asked <= LOOKED_AT);
            is_recent && written(name).is_some_and(|at| at > last && now - at <= JOB_WRITES_WITHIN)
        };
        let job_running = names_in(status).iter().flatten().any(goes_on);
        let is_there = written("schedule.json").is_some_and(|at| now - at <= AGENT_WRITES_WITHIN);
        Agent { agent_running: is_there || job_running, job_running }
    }
}

/// When the job of a log was asked for. It has the name of the file in which it
/// was: `<milliseconds>-<uuid>.log`.
fn asked_at(log: &str) -> Option<f64> {
    let (at, rest) = log.split_once('-')?;
    let (uuid, ending) = rest.split_at_checked(36)?;
    let fits = (10..=16).contains(&at.len()) && at.bytes().all(|b| b.is_ascii_digit()) && uuid.bytes().all(|b| b == b'-' || b.is_ascii_hexdigit()) && ending.eq_ignore_ascii_case(".log");
    fits.then(|| at.parse().ok()).flatten()
}

/// `None`: there is no such folder, or it is closed to us.
fn names_in(folder: &Path) -> Option<Vec<String>> {
    let all = fs::read_dir(folder).ok()?;
    Some(all.flatten().map(|one| one.file_name().to_string_lossy().into_owned()).collect())
}

/// In milliseconds since 1970, added up as Node does it.
fn written(about: &Metadata) -> Option<f64> {
    let at = about.modified().ok()?;
    let ms = |since: Duration| (since.as_secs() * 1000) as f64 + f64::from(since.subsec_nanos()) / 1e6;
    Some(at.duration_since(UNIX_EPOCH).map_or_else(|before| -ms(before.duration()), ms))
}

/// As JavaScript does it: a half goes up.
fn round(number: f64) -> f64 {
    (number + 0.5).floor()
}

fn written_in(file: &Path) -> Option<String> {
    fs::read(file).ok().map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

/// Letter by letter what it says there: the log of a job can be cut in the middle
/// of a character, and half a one is nothing that a `Value` could hold.
fn json(file: &Path) -> Option<Json> {
    let text = written_in(file)?;
    Value::parse(&text)?;
    RawValue::from_string(compact(&text)).ok().map(Json)
}

// ── What is wanted ──────────────────────────────────────────────────────────

const ACTIONS: [&str; 10] = ["backup", "backup-full", "verify", "restore", "update", "restart", "schedule-on", "schedule-off", "doctor", "livekit-restart"];

/// What scripts/agent.sh reads.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Wanted {
    action: &'static str,
    /// Which backup is to take the place of everything.
    #[serde(skip_serializing_if = "Option::is_none")]
    file: Option<String>,
    requested_by: Id,
    at: Millis,
}

async fn ask(cx: &Cx, me: Staff) -> Answer {
    #[derive(Serialize)]
    struct Queued {
        queued: bool,
        action: &'static str,
    }
    let mut body = cx.body().await?;
    let action = body.must("action", one_of(&ACTIONS));
    let file = body.maybe_text("file", 0..=128).filter(|_| action == "restore");
    body.done()?;
    if action == "restore" && !file.as_deref().is_some_and(is_bundle) {
        return Err(bad_request("restore requires the exact bundle filename"));
    }
    let wanted = Wanted { action, file, requested_by: me.who, at: Millis::now() };
    let folder = cx.machine.control.join("requests");
    changing();
    spawn_blocking(move || wanted.leave_in(&folder)).await.map_err(internal)?.map_err(bad_request)?;
    me.note_of_server(cx, "staff_observe", &format!("Queued host maintenance: {action}")).await;
    ok(&Queued { queued: true, action })
}

impl Wanted {
    fn leave_in(&self, folder: &Path) -> Result<(), &'static str> {
        /// Or two of the same instant would both find nothing there.
        static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
        let _turn = ONE_AT_A_TIME.lock().unwrap_or_else(PoisonError::into_inner);
        fs::create_dir_all(folder).map_err(|_| "control directory is not writable — is the agent set up?")?;
        if is_something_wanted(folder) {
            return Err("a maintenance job is already queued");
        }
        let file = folder.join(format!("{}-{}.json", time::unix_ms(), random::uuid()));
        let text = serde_json::to_string(self).expect("nothing odd in it");
        let written = OpenOptions::new().write(true).create_new(true).mode(0o600).open(file).and_then(|mut file| file.write_all(text.as_bytes()));
        written.map_err(|_| "could not write the request — is the agent set up?")
    }
}

/// Until the machine takes it.
fn is_something_wanted(folder: &Path) -> bool {
    names_in(folder).iter().flatten().any(|name| name.ends_with(".json"))
}

/// `zekktris-20261220-033000.tar.gz`: nothing in it that leads anywhere else.
fn is_bundle(name: &str) -> bool {
    let digits = |text: &str, many: usize| text.len() == many && text.bytes().all(|b| b.is_ascii_digit());
    let stamp = name.strip_prefix("zekktris-").and_then(|rest| rest.strip_suffix(".tar.gz")?.split_once('-'));
    stamp.is_some_and(|(day, time)| digits(day, 8) && digits(time, 6))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn asks_for_nothing_that_node_does_not_know() {
        let source = include_str!("../../../../../apps/api/src/services/backupSnapshots.ts");
        let list = source.split_once("MAINTENANCE_ACTIONS = [").unwrap().1.split_once(']').unwrap().0;
        let nodes: Vec<&str> = list.lines().filter_map(|line| line.trim().strip_prefix('\'')?.strip_suffix("',")).collect();
        assert_eq!(ACTIONS.as_slice(), nodes);
    }

    #[test]
    fn lists_the_backups_as_node_does() {
        let folder = std::env::temp_dir().join(random::hex());
        fs::create_dir(&folder).unwrap();
        // `new Date(stats.mtimeMs)`: so near to the next millisecond it is that one.
        let times = [("e", 182_999_904), ("c", 181_000_000), ("a", 181_000_000), ("d", 181_999_999), ("b", 181_000_000), ("f", 180_999_000)];
        for (name, nanos) in times {
            let file = fs::File::create(folder.join(format!("zekktris-{name}.tar.gz"))).unwrap();
            file.set_modified(UNIX_EPOCH + Duration::new(1_774_022_543, nanos)).unwrap();
        }
        let found = Backups::found(&folder, 0.0).snapshots.into_iter().map(|one| (one.filename, one.taken_at.0 - 1_774_022_543_000));
        let in_order = [("e", 183), ("d", 182), ("a", 181), ("b", 181), ("c", 181), ("f", 180)].map(|(name, at)| (format!("zekktris-{name}.tar.gz"), at));
        assert_eq!(found.collect::<Vec<_>>(), in_order);
        fs::remove_dir_all(folder).unwrap();
    }
}
