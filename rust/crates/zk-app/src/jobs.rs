//! What the server does without being asked, each job under a name.
//!
//! The names are Node's (apps/api/src/jobs.ts). RUST_JOBS says which are done
//! here, and Node leaves those out. Of several processes one does them: whoever
//! holds the lease. All of them may still run twice at the same time without
//! harm: rows are claimed, looked at again under their lock, or can be deleted
//! only once. One that fails is logged and comes again.

use crate::app::App;
use crate::lease::{self, LASTS, RENEW};
use crate::refusal::Refusal;
use serde_json::json;
use std::collections::BTreeMap;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::time::{Instant, sleep, sleep_until};
use zk_core::db::{Param, Query};
use zk_core::settings::Settings as Environment;
use zk_core::time::unix_ms;
use zk_core::{js, random, row};

pub const SECOND: Duration = Duration::from_secs(1);
pub const MINUTE: Duration = Duration::from_secs(60);
pub const HOUR: Duration = Duration::from_secs(3600);

/// Whoever has this does the jobs.
const THEIRS: &str = "zekktris:cluster:jobs";
/// When each ran last, for whoever looks after the server.
const RUNS: &str = "zekktris:jobs";
/// Not each time for one that runs every other second.
const NOTED: Duration = Duration::from_secs(30);
const PATIENCE: Duration = Duration::from_secs(2);
/// Redis may have come back empty. The gateways need one beat, 15 seconds, to
/// say again who is connected.
const SETTLED: Duration = Duration::from_secs(20);

pub type Work = Pin<Box<dyn Future<Output = Result<(), Refusal>> + Send>>;

pub struct Job {
    pub name: &'static str,
    /// `None`: a setting has switched it off.
    pub when: fn(&Settings) -> Option<When>,
    pub run: fn(Arc<App>) -> Work,
}

/// `"polls", |_| every(MINUTE) => end_polls`: a name, when it is time, and what
/// is done then.
#[macro_export]
macro_rules! jobs {
    ($($name:literal, $when:expr => $run:path),* $(,)?) => {
        &[$($crate::jobs::Job { name: $name, when: $when, run: |app| Box::pin(async move { $run(&app).await }) }),*]
    };
}
pub use jobs;

/// So long after the start, when the server has warmed up, and then how often.
/// Without `every` it is done once.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct When {
    first: Duration,
    every: Option<Duration>,
    /// It goes by what the gateways have written into Redis.
    needs_gateways: bool,
}

pub fn every(time: Duration) -> Option<When> {
    first_after(time, time)
}

pub fn first_after(first: Duration, every: Duration) -> Option<When> {
    Some(When { first, every: Some(every), needs_gateways: false })
}

pub fn once_after(first: Duration) -> Option<When> {
    Some(When { first, every: None, needs_gateways: false })
}

impl When {
    /// Not while Redis may lack what they have to say.
    pub fn after_the_gateways(self) -> When {
        When { needs_gateways: true, ..self }
    }
}

/// What there is to set about them. `None`: never.
pub struct Settings {
    /// Those done here: their names, or `all`.
    pub(crate) ours: Vec<String>,
    /// So many hours before midnight, UTC, people hear that their streak ends.
    pub streak_warning: Option<u64>,
    /// How often accounts are looked through for what has run out.
    pub clean_up: Duration,
    /// An account that nobody has used for so many days is deleted.
    pub unused_for: Option<i64>,
    /// An invite that ended so many days ago is forgotten.
    pub old_invites: Option<i32>,
    /// How often children who have grown up are looked for.
    pub of_age: Option<Duration>,
    pub old_files: Option<OldFiles>,
    /// A picture of last week is written once more, in this quality (1 to 100).
    pub pictures_again: Option<u32>,
    pub pictures_every: Duration,
}

/// What was sent so many days ago gives back its space.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct OldFiles {
    pub days: i64,
    /// For whoever wants to know first what would go.
    pub only_say: bool,
    /// Also if there is no smaller picture, and nothing is left of it then.
    pub without_smaller_too: bool,
}

/// `0.5` is half an hour, and the least is a quarter.
fn hours(s: &mut Environment<impl Fn(&str) -> Option<String>>, name: &str) -> Duration {
    let hours = s.or(name, 24.0, "must be a number of hours, at least 0.25", |text| Some(js::number(text)).filter(|hours| *hours >= 0.25 && hours.is_finite()));
    HOUR.mul_f64(hours.min(1e6))
}

/// After how many days something is deleted for good. Never for 0, and where
/// nothing is behind the `=`: Node has always read it so.
fn days(s: &mut Environment<impl Fn(&str) -> Option<String>>, name: &str, default: u64) -> Option<i64> {
    let is_empty = s.even_empty(name).as_deref() == Some("");
    let days = s.number(name, if is_empty { 0 } else { default }, 0, u64::MAX);
    // A hundred years are as good as never.
    Some(days.min(36_500) as i64).filter(|days| *days > 0)
}

impl Settings {
    pub fn read(s: &mut Environment<impl Fn(&str) -> Option<String>>) -> Settings {
        // Who answers everything does this as well, unless it is said otherwise.
        let ours = s.text("RUST_JOBS").or_else(|| s.text("RUST_AREAS").filter(|areas| areas.trim() == "all")).unwrap_or_default();
        let before = s.number("STREAK_WARN_HOURS_BEFORE", 6, 1, 23);
        Settings {
            ours: ours.split(',').map(|name| name.trim().to_owned()).filter(|name| !name.is_empty() && name != "none").collect(),
            streak_warning: s.is_on("STREAK_WARN_ENABLED").then_some(before),
            clean_up: hours(s, "INACTIVITY_SWEEP_INTERVAL_HOURS"),
            unused_for: days(s, "INACTIVITY_TTL_DAYS", 365),
            old_invites: Some(s.number("INVITE_PRUNE_GRACE_DAYS", 7, 0, 365) as i32).filter(|_| s.is_on("INVITE_PRUNE_ENABLED")),
            of_age: Some(hours(s, "PARENT_LINK_AGE_CHECK_INTERVAL_HOURS")).filter(|_| s.is_on("PARENT_LINK_AGE_CHECK_ENABLED")),
            old_files: days(s, "ATTACHMENT_RETENTION_DAYS", 90).map(|days| OldFiles {
                days,
                only_say: s.even_empty("ATTACHMENT_RETENTION_DRY_RUN").is_some_and(|says| says != "false" && says != "0"),
                without_smaller_too: matches!(s.text("ATTACHMENT_RETENTION_REAP_UNTHUMBED").as_deref(), Some("true" | "1")),
            }),
            pictures_again: Some(s.number("IMAGE_COMPRESS_QUALITY", 75, 1, 100) as u32).filter(|_| s.is_on("IMAGE_COMPRESS_ENABLED")),
            pictures_every: hours(s, "IMAGE_COMPRESS_SWEEP_INTERVAL_HOURS"),
        }
    }

    fn is_ours(&self, job: &Job) -> bool {
        self.ours.iter().any(|ours| ours == "all" || ours == job.name)
    }
}

/// What the app knows of them.
pub struct Jobs {
    pub settings: Settings,
    fared: Mutex<BTreeMap<&'static str, Fared>>,
}

/// Since the start.
#[derive(Default)]
struct Fared {
    times: u32,
    /// How often in a row it hasn't worked, and why the last time.
    failed: u32,
    why: String,
    /// When Redis was told last.
    noted: Option<Instant>,
}

impl Jobs {
    pub fn new(settings: Settings) -> Jobs {
        Jobs { settings, fared: Mutex::default() }
    }

    /// Whether Redis is to be told.
    fn note(&self, name: &'static str, failed: Option<&str>) -> bool {
        let mut all = self.fared.lock().expect("never poisoned");
        let fared = all.entry(name).or_default();
        fared.times += 1;
        let is_new = failed.is_some() != (fared.failed > 0) || fared.noted.is_none_or(|at| at.elapsed() >= NOTED);
        match failed {
            Some(why) => (fared.failed, fared.why) = (fared.failed + 1, why.into()),
            None => fared.failed = 0,
        }
        if is_new {
            fared.noted = Some(Instant::now());
        }
        is_new
    }

    /// For whoever runs this (scripts/rust.sh status), like that of the routes.
    pub fn report(&self) -> String {
        let all = self.fared.lock().expect("never poisoned");
        if all.is_empty() {
            return String::new();
        }
        let times: u32 = all.values().map(|fared| fared.times).sum();
        let trouble: Vec<String> = all.iter().filter(|(_, f)| f.failed > 0).map(|(name, f)| format!("! {name}: {}x {}\n", f.failed, f.why)).collect();
        let said = if trouble.is_empty() { "nothing is wrong" } else { "this went wrong" };
        format!("{} jobs are done in Rust, {times} times since the start: {said}\n{}", all.len(), trouble.concat())
    }
}

/// Starts those that are ours, on the current runtime.
pub fn start(app: &Arc<App>, all: &[&'static Job]) {
    let settings = &app.jobs.settings;
    for name in settings.ours.iter().filter(|name| *name != "all" && !all.iter().any(|job| job.name == *name)) {
        log!(Warn, "RUST_JOBS names a job that isn't there", job = name);
    }
    let ours: Vec<(&Job, When)> = all.iter().filter(|job| settings.is_ours(job)).filter_map(|job| Some((*job, (job.when)(settings)?))).collect();
    if ours.is_empty() {
        return;
    }
    log!(Info, "jobs", here = ours.iter().map(|(job, _)| job.name).collect::<Vec<_>>().join(","));
    let lease = Arc::new(Lease::default());
    app.tasks.run(lease.clone().keep(app.clone()));
    for (job, when) in ours {
        app.jobs.fared.lock().expect("never poisoned").entry(job.name).or_default();
        tokio::spawn(keep_time(app.clone(), lease.clone(), job, when));
    }
}

async fn keep_time(app: Arc<App>, lease: Arc<Lease>, job: &'static Job, When { first, every, needs_gateways }: When) {
    let mut next = Instant::now() + first;
    loop {
        sleep_until(next).await;
        let has_all = !needs_gateways || app.redis.up_for().is_some_and(|time| time >= SETTLED);
        // One that takes longer than that isn't to run twice, nor to catch up.
        if has_all && lease.is_ours() && !app.tasks.are_to_end() {
            run(&app, job).await;
        }
        let Some(every) = every else { return };
        next = (next + every).max(Instant::now());
    }
}

/// Once, now. Whether it worked.
pub async fn run(app: &Arc<App>, job: &'static Job) -> bool {
    let (begun, started) = (unix_ms(), Instant::now());
    // As a task of its own: if it panics nothing else ends with it.
    let failed = match app.tasks.run((job.run)(app.clone())).await {
        Ok(Ok(())) => None,
        Ok(Err(refusal)) => Some(refusal.why()),
        Err(_) => Some("panicked".into()),
    };
    if let Some(why) = &failed {
        log!(Error, "job failed", job = job.name, err = why);
    }
    let ok = failed.is_none();
    if app.jobs.note(job.name, failed.as_deref()) {
        let run = json!({ "at": begun, "ms": started.elapsed().as_millis() as u64, "ok": ok, "by": "rust" }).to_string();
        app.redis.ask(&["HSET", RUNS, job.name, &run], PATIENCE).await.ok();
    }
    ok
}

// ── Tidying up ──────────────────────────────────────────────────────────────

/// A DELETE or an UPDATE that says how many rows it was about.
#[macro_export]
macro_rules! counted {
    ($sql:expr) => {
        concat!("WITH done AS (", $sql, " RETURNING 1) SELECT count(*) AS n FROM done")
    };
}
pub use counted;

row! {
    struct Count { n: i64 }
}

/// For a job that is nothing but one of those. Its name is what the log says.
pub async fn tidy(app: &App, which: &Query) -> Result<(), Refusal> {
    tidy_with(app, which, []).await
}

pub async fn tidy_with<const N: usize>(app: &App, which: &Query, with: [Param<'_>; N]) -> Result<(), Refusal> {
    let tx = app.db.begin().await?;
    // The first time there may be years of it.
    let done: Vec<Count> = tx.all_long(which, with).await?;
    tx.commit().await?;
    if let Some(Count { n }) = done.first().filter(|done| done.n > 0) {
        log!(Info, which.name, count = n.unsigned_abs());
    }
    Ok(())
}

// ── Whose they are ──────────────────────────────────────────────────────────

/// That the jobs are ours, until then. Without Redis nobody knows, and nobody
/// does them.
#[derive(Default)]
struct Lease(Mutex<Option<Instant>>);

impl Lease {
    fn is_ours(&self) -> bool {
        self.0.lock().expect("never poisoned").is_some_and(|until| Instant::now() < until)
    }

    /// Until the program stops.
    async fn keep(self: Arc<Lease>, app: Arc<App>) {
        let me = random::uuid();
        let keeping = async {
            loop {
                let begun = Instant::now();
                let ours = match lease::keep(&app.redis, THEIRS, &me).await {
                    Ok(false) => lease::take(&app.redis, THEIRS, &me).await,
                    kept => kept,
                };
                // Without a word from Redis it is ours until it runs out.
                if let Ok(ours) = ours {
                    *self.0.lock().expect("never poisoned") = ours.then(|| begun + LASTS);
                }
                sleep(if ours.is_ok() { RENEW } else { SECOND }).await;
            }
        };
        tokio::select! {
            () = keeping => {}
            () = app.tasks.wound_down() => {}
        }
        lease::give_back(&app.redis, THEIRS, &me).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::refusal::{internal, not_found};
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpListener;
    use tokio::time::timeout;
    use zk_core::redis::{Address, Redis};

    fn settings(jobs: &str) -> Settings {
        Settings::read(&mut Environment::new(|name| (name == "RUST_JOBS").then(|| jobs.to_owned())))
    }

    async fn fine(_: &Arc<App>) -> Result<(), Refusal> {
        Ok(())
    }
    async fn wrong(_: &Arc<App>) -> Result<(), Refusal> {
        Err(internal("it broke"))
    }
    async fn refused(_: &Arc<App>) -> Result<(), Refusal> {
        Err(not_found("Secret garden"))
    }
    async fn panics(_: &Arc<App>) -> Result<(), Refusal> {
        panic!("on purpose")
    }
    async fn slow(app: &Arc<App>) -> Result<(), Refusal> {
        sleep(Duration::from_millis(2500)).await;
        fine(app).await
    }

    const ALL: &[Job] = jobs![
        "fine", |_| first_after(SECOND, 10 * SECOND) => fine,
        "wrong", |_| every(20 * SECOND) => wrong,
        "refused", |_| once_after(5 * SECOND) => refused,
        "panics", |_| every(30 * SECOND) => panics,
        "slow", |_| every(SECOND) => slow,
        "off", |_| None => fine,
        "asks", |_| every(SECOND).map(When::after_the_gateways) => fine,
    ];

    fn app(jobs: &str) -> Option<Arc<App>> {
        let mut app = Arc::into_inner(App::for_tests()?).expect("only ours");
        app.jobs = Jobs::new(settings(jobs));
        Some(Arc::new(app))
    }

    #[test]
    fn only_those_that_are_named() {
        let named = |jobs: &str| ALL.iter().filter(|job| settings(jobs).is_ours(job)).map(|job| job.name).collect::<Vec<_>>().join(",");
        assert_eq!(named("all"), "fine,wrong,refused,panics,slow,off,asks");
        assert_eq!(named(" wrong , fine,nonsense"), "fine,wrong");
        assert_eq!((named(""), named("none"), named(" , ")), (String::new(), String::new(), String::new()));
        let with = |areas: &str, jobs: &str| {
            let said = |name: &str| Some(if name == "RUST_AREAS" { areas } else if name == "RUST_JOBS" { jobs } else { "" }.to_owned());
            Settings::read(&mut Environment::new(said)).ours.join(",")
        };
        assert_eq!([with(" all ", ""), with("all", "fine"), with("all", "none"), with("polls,voice", "")], ["all", "fine", "", ""]);
    }

    #[test]
    fn what_is_deleted_goes_by_settings_that_cannot_be_misread() {
        let read = |name: &'static str, value: &'static str| {
            let mut all = Environment::new(move |asked| (asked == name).then(|| value.to_owned()));
            (Settings::read(&mut all), all.problems.len())
        };
        let days = |value| {
            let (settings, problems) = read("INACTIVITY_TTL_DAYS", value);
            (settings.unused_for, problems)
        };
        // One that won't do stops the program: it is never taken for another.
        assert_eq!((read("", "").0.unused_for, [days("30"), days("0"), days("")]), (Some(365), [(Some(30), 0), (None, 0), (None, 0)]));
        assert_eq!([days("-1").1, days("1.5").1, days("ten").1], [1, 1, 1]);
        assert_eq!(days("9007199254740991"), (Some(36_500), 0));
        assert_eq!((read("INVITE_PRUNE_GRACE_DAYS", "0").0.old_invites, read("INVITE_PRUNE_ENABLED", "false").0.old_invites), (Some(0), None));
        let (often, rarely) = (read("INACTIVITY_SWEEP_INTERVAL_HOURS", "0.5"), read("PARENT_LINK_AGE_CHECK_INTERVAL_HOURS", "1e99"));
        assert_eq!((often.0.clean_up, often.0.of_age), (MINUTE * 30, Some(HOUR * 24)));
        assert_eq!(rarely.0.of_age, Some(HOUR * 1_000_000));
        assert_eq!(["0.2", "0", "NaN", "-5", "Infinity"].map(|value| read("INACTIVITY_SWEEP_INTERVAL_HOURS", value).1), [1; 5]);

        let old = |name, value| read(name, value).0.old_files;
        let usual = OldFiles { days: 90, only_say: false, without_smaller_too: false };
        assert_eq!((old("", ""), old("ATTACHMENT_RETENTION_DAYS", "7")), (Some(usual), Some(OldFiles { days: 7, ..usual })));
        assert_eq!(["0", "", "9999999"].map(|days| old("ATTACHMENT_RETENTION_DAYS", days)), [None, None, Some(OldFiles { days: 36_500, ..usual })]);
        // Whatever else it says: then nothing goes.
        for (value, only_say) in [("true", true), ("1", true), ("yes", true), ("", true), ("false", false), ("0", false)] {
            assert_eq!(old("ATTACHMENT_RETENTION_DRY_RUN", value), Some(OldFiles { only_say, ..usual }), "{value}");
        }
        for (value, without_smaller_too) in [("true", true), ("1", true), ("yes", false), ("TRUE", false), ("false", false)] {
            assert_eq!(old("ATTACHMENT_RETENTION_REAP_UNTHUMBED", value), Some(OldFiles { without_smaller_too, ..usual }), "{value}");
        }
        let again = |name, value| read(name, value).0.pictures_again;
        assert_eq!((again("", ""), again("IMAGE_COMPRESS_QUALITY", "40"), again("IMAGE_COMPRESS_ENABLED", "0")), (Some(75), Some(40), None));
        assert_eq!((read("IMAGE_COMPRESS_QUALITY", "0").1, read("IMAGE_COMPRESS_QUALITY", "101").1), (1, 1));
        assert_eq!(read("IMAGE_COMPRESS_SWEEP_INTERVAL_HOURS", "12").0.pictures_every, HOUR * 12);
    }

    #[tokio::test(start_paused = true)]
    async fn they_run_when_it_is_time_and_say_how_it_went() {
        let Some(app) = app("all") else { return };
        let lease = Arc::new(Lease(Mutex::new(Some(Instant::now() + HOUR))));
        for job in ALL {
            if let Some(when) = (job.when)(&app.jobs.settings) {
                tokio::spawn(keep_time(app.clone(), lease.clone(), job, when));
            }
        }
        sleep(Duration::from_millis(61_500)).await;
        // One that takes longer than the time between: one after the other.
        let times = |name: &str| app.jobs.fared.lock().unwrap().get(name).map(|fared| fared.times);
        // Nobody is at Redis, so the last one waits.
        let names = ["fine", "wrong", "refused", "panics", "slow", "off", "asks"];
        assert_eq!(names.map(times), [Some(7), Some(3), Some(1), Some(2), Some(24), None, None]);
        let report = app.jobs.report();
        assert_eq!(
            report,
            "5 jobs are done in Rust, 37 times since the start: this went wrong\n! panics: 2x panicked\n! refused: 1x NOT_FOUND\n! wrong: 3x it broke\n"
        );
        // Nobody begins anything once it is to stop.
        app.tasks.wind_down();
        sleep(MINUTE).await;
        assert_eq!(times("fine"), Some(7));
        timeout(SECOND, app.tasks.ended()).await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn redis_hears_of_each_twice_a_minute_and_of_every_change() {
        let jobs = Jobs::new(settings("all"));
        let mut told = Vec::new();
        for second in 0..100 {
            if jobs.note("often", (70..75).contains(&second).then_some("it broke")) {
                told.push(second);
            }
            sleep(SECOND).await;
        }
        assert_eq!(told, [0, 30, 60, 70, 75]);
    }

    #[tokio::test(start_paused = true)]
    async fn nobody_does_them_without_the_lease() {
        let Some(app) = app("fine") else { return };
        start(&app, &ALL.iter().collect::<Vec<_>>());
        sleep(MINUTE).await;
        assert_eq!(app.jobs.report(), "1 jobs are done in Rust, 0 times since the start: nothing is wrong\n");
        assert!(!app.tasks.have_ended(), "it would give the lease back first");
        app.tasks.wind_down();
        timeout(MINUTE, app.tasks.ended()).await.unwrap();
    }

    /// Redis says who has it.
    #[tokio::test]
    async fn one_of_several_has_it_until_it_stops() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redis = Redis::start(Address::parse(&format!("redis://{}", listener.local_addr().unwrap())).unwrap());
        let (mut server, _) = listener.accept().await.unwrap();
        while !redis.is_up() {
            tokio::task::yield_now().await;
        }
        let Some(app) = app("fine") else { return };
        let mut app = Arc::into_inner(app).expect("only ours");
        app.redis = redis;
        let app = Arc::new(app);
        let lease = Arc::new(Lease::default());
        let keeps = tokio::spawn(lease.clone().keep(app.clone()));
        let mut asked = async |what: &str, answer: &str| {
            let mut some = [0; 1000];
            let n = timeout(SECOND, server.read(&mut some)).await.unwrap().unwrap();
            let asked = String::from_utf8_lossy(&some[..n]).into_owned();
            assert!(asked.contains(what) && asked.contains(THEIRS), "{asked}");
            server.write_all(answer.as_bytes()).await.unwrap();
        };
        asked("pexpire", ":0\r\n").await;
        assert!(!lease.is_ours());
        asked("NX", "+OK\r\n").await;
        while !lease.is_ours() {
            tokio::task::yield_now().await;
        }
        app.tasks.wind_down();
        asked("del", ":1\r\n").await;
        keeps.await.unwrap();
    }
}
