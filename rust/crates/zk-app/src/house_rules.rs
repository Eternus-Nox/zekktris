//! What the staff of the site set for messages in its servers: how fast
//! somebody may write, and which words they may not (apps/api/src/services/
//! security.ts). It isn't for DMs: nobody looks into those.

use crate::app::App;
use crate::for_staff::Event;
use crate::gates::Said;
use crate::refusal::{Refusal, bad_request};
use crate::words::Words;
use serde::Serialize;
use std::collections::HashMap;
use std::mem::{replace, take};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::time::Instant;
use tokio::try_join;
use zk_core::db::{Connection, Failed, Query};
use zk_core::id::Id;
use zk_core::{js, row};

/// A change that the other server has made takes that long to be heard of.
const KEPT: Duration = Duration::from_secs(15);

#[derive(Default)]
pub struct HouseRules {
    now: Mutex<Option<(Instant, Arc<Rules>)>>,
    writers: Mutex<Writers>,
}

struct Rules {
    /// `None`: as fast as they can.
    pace: Option<Pace>,
    forbidden: Words,
    /// Nobody is kept from writing these, but the staff want to know.
    watched: Words,
}

row! {
    /// What an admin can set about it.
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Settings {
        /// None before anybody has set anything.
        #[serde(skip_serializing_if = "Option::is_none")]
        pub id: Option<i32>,
        pub spam_enabled: bool,
        pub spam_max_messages: i32,
        pub spam_window_seconds: i32,
        pub spam_cooldown_seconds: i32,
        pub word_filter_enabled: bool,
    }
}

const SETTINGS: Query = Query {
    name: "house rules",
    sql: "SELECT id, spam_enabled, spam_max_messages, spam_window_seconds, spam_cooldown_seconds, word_filter_enabled FROM security_config LIMIT 1",
};

impl Settings {
    pub async fn read(db: &Connection) -> Result<Settings, Failed> {
        let at_first = Settings { id: None, spam_enabled: true, spam_max_messages: 8, spam_window_seconds: 10, spam_cooldown_seconds: 600, word_filter_enabled: true };
        Ok(db.one(&SETTINGS, []).await?.unwrap_or(at_first))
    }
}

row! {
    struct Listed { word: String, watched: bool }
}

const LISTED: Query =
    Query { name: "words for no message", sql: "SELECT word, severity = 'watch' AS watched FROM security_banned_words ORDER BY word" };

impl Rules {
    async fn read(db: &Connection) -> Result<Rules, Failed> {
        let (set, listed): (Settings, Vec<Listed>) = try_join!(Settings::read(db), db.all(&LISTED, []))?;
        let seconds = |n: i32| Duration::from_secs(n.max(0) as u64);
        let words = |watched| Words::new(listed.iter().filter(|l| set.word_filter_enabled && l.watched == watched).map(|l| l.word.clone()));
        Ok(Rules {
            pace: set.spam_enabled.then(|| Pace {
                most: set.spam_max_messages.max(0) as usize,
                within: seconds(set.spam_window_seconds),
                slowed_for: seconds(set.spam_cooldown_seconds),
            }),
            forbidden: words(false),
            watched: words(true),
        })
    }
}

impl HouseRules {
    async fn rules(&self, db: &Connection) -> Result<Arc<Rules>, Failed> {
        let kept = self.now.lock().expect("never poisoned").clone();
        if let Some((_, rules)) = kept.filter(|(read, _)| read.elapsed() < KEPT) {
            return Ok(rules);
        }
        let rules = Arc::new(Rules::read(db).await?);
        *self.now.lock().expect("never poisoned") = Some((Instant::now(), rules.clone()));
        Ok(rules)
    }

    /// Something was changed here, and counts from the next message on.
    pub fn forget(&self) {
        *self.now.lock().expect("never poisoned") = None;
    }
}

fn note(app: &Arc<App>, kind: &'static str, said: &Said<'_>, detail: String, text: Option<&str>) {
    let (app, text) = (app.clone(), text.map(|text| js::cut16(text, 500).to_owned()));
    let (by, guild, channel) = (said.by, said.guild, said.channel);
    app.clone().tasks.run(async move {
        let event = Event { kind, about: Some(by), by: None, guild: Some(guild), channel: Some(channel), detail: &detail, text: text.as_deref() };
        event.note(&app, &app.db.connection().await?).await
    });
}

// ── Words ───────────────────────────────────────────────────────────────────

/// Found in a text, and not told to the staff yet.
pub struct Watched(String);

impl Watched {
    pub fn tell(self, app: &Arc<App>, said: &Said<'_>) {
        note(app, "watch_word", said, format!("Watch-word used: \"{}\"", self.0), Some(said.text));
    }
}

pub async fn must_be_decent(app: &Arc<App>, db: &Connection, said: &Said<'_>) -> Result<Option<Watched>, Refusal> {
    let rules = app.house_rules.rules(db).await?;
    if let Some(word) = rules.forbidden.first_as_written(said.text) {
        note(app, "banned_word", said, format!("Blocked message containing banned word: \"{word}\""), Some(said.text));
        return Err(bad_request("Your message contains a word that is not allowed on this server."));
    }
    Ok(rules.watched.first_as_written(said.text).map(Watched))
}

// ── How fast ────────────────────────────────────────────────────────────────

/// So many within so long. Whoever writes more is slowed down for a while.
#[derive(Clone, Copy)]
struct Pace {
    most: usize,
    within: Duration,
    slowed_for: Duration,
}

const BETWEEN_TWO: Duration = Duration::from_secs(60);

/// How each has been writing lately. Only this program knows: it slows people
/// down, and punishes nobody.
#[derive(Default)]
struct Writers {
    of: HashMap<Id, Writer>,
    tidied: Option<Instant>,
}

#[derive(Default)]
struct Writer {
    times: Vec<Instant>,
    slowed: Option<Slowed>,
    /// The staff know that they are.
    is_noted: bool,
}

#[derive(Clone, Copy)]
struct Slowed {
    until: Instant,
    last: Instant,
}

/// One more message, and what it takes to have it not counted after all.
#[derive(Debug, PartialEq)]
pub enum Counted {
    AsUsual(Instant),
    /// And when the one before was.
    Slowly(Instant, Instant),
    /// It was too many: until when they are slowed down, and the ones before.
    TooMany(Instant, Vec<Instant>),
}

impl Writer {
    /// `Err`: how long they have to wait.
    fn count(&mut self, now: Instant, pace: Pace) -> Result<Counted, Duration> {
        if let Some(slowed) = self.slowed.as_mut().filter(|slowed| slowed.until > now) {
            let since = now - slowed.last;
            return if since < BETWEEN_TWO { Err(BETWEEN_TWO - since) } else { Ok(Counted::Slowly(now, replace(&mut slowed.last, now))) };
        }
        self.times.retain(|time| now - *time < pace.within);
        if self.times.len() < pace.most {
            self.times.push(now);
            self.is_noted = false;
            return Ok(Counted::AsUsual(now));
        }
        // This one may still go.
        let until = now + pace.slowed_for;
        self.slowed = Some(Slowed { until, last: now });
        Ok(Counted::TooMany(until, take(&mut self.times)))
    }

    fn take_back(&mut self, counted: Counted) {
        match counted {
            Counted::AsUsual(at) => {
                if let Some(at) = self.times.iter().rposition(|time| *time == at) {
                    self.times.remove(at);
                }
            }
            Counted::Slowly(at, before) => {
                if let Some(slowed) = self.slowed.as_mut().filter(|slowed| slowed.last == at) {
                    slowed.last = before;
                }
            }
            Counted::TooMany(until, times) => {
                if self.slowed.is_some_and(|slowed| slowed.until == until) {
                    (self.slowed, self.times) = (None, times);
                }
            }
        }
    }

    fn last(&self) -> Option<Instant> {
        self.slowed.map(|slowed| slowed.until).max(self.times.last().copied())
    }
}

const AN_HOUR: Duration = Duration::from_secs(3600);
const TEN_MINUTES: Duration = Duration::from_secs(600);

impl Writers {
    fn writer(&mut self, who: Id, now: Instant) -> &mut Writer {
        if self.tidied.is_none_or(|at| now - at >= TEN_MINUTES) {
            self.of.retain(|_, writer| writer.last().is_some_and(|last| last + AN_HOUR > now));
            self.tidied = Some(now);
        }
        self.of.entry(who).or_default()
    }
}

/// Before the text is looked at.
pub async fn count(app: &Arc<App>, db: &Connection, said: &Said<'_>) -> Result<Option<Counted>, Refusal> {
    let Some(pace) = app.house_rules.rules(db).await?.pace else { return Ok(None) };
    let (counted, is_news) = {
        let now = Instant::now();
        let mut writers = app.house_rules.writers.lock().expect("never poisoned");
        let writer = writers.writer(said.by, now);
        let counted = writer.count(now, pace);
        let is_news = matches!(counted, Ok(Counted::TooMany(..))) && !replace(&mut writer.is_noted, true);
        (counted, is_news)
    };
    if is_news {
        let minutes = (pace.slowed_for.as_secs() + 30) / 60;
        note(app, "spam_limited", said, format!("Sent >{} messages in {}s — limited to 1/min for {minutes}m", pace.most, pace.within.as_secs()), None);
    }
    let too_fast = |wait: Duration| bad_request(&format!("You're sending messages too fast — you can send again in {}s.", wait.as_millis().div_ceil(1000)));
    counted.map(Some).map_err(too_fast)
}

/// It wasn't sent, and not for what it says: they are asked to try again.
pub fn take_back(app: &App, who: Id, counted: Option<Counted>) {
    if let Some(counted) = counted {
        app.house_rules.writers.lock().expect("never poisoned").of.entry(who).or_default().take_back(counted);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PACE: Pace = Pace { most: 2, within: Duration::from_secs(10), slowed_for: Duration::from_secs(600) };

    #[tokio::test(start_paused = true)]
    async fn slows_down_whoever_writes_too_fast() {
        let began = Instant::now();
        let at = |seconds: f64| began + Duration::from_secs_f64(seconds);
        let mut writer = Writer::default();
        for time in [0.0, 1.0, 10.0, 11.0] {
            assert_eq!(writer.count(at(time), PACE), Ok(Counted::AsUsual(at(time))));
        }
        // The one that is too many still goes, and then one a minute.
        assert_eq!(writer.count(at(12.0), PACE), Ok(Counted::TooMany(at(612.0), vec![at(10.0), at(11.0)])));
        assert_eq!(writer.count(at(13.0), PACE), Err(Duration::from_secs(59)));
        assert_eq!(writer.count(at(72.0), PACE), Ok(Counted::Slowly(at(72.0), at(12.0))));
        assert_eq!(writer.count(at(73.0), PACE), Err(Duration::from_secs(59)));
        assert_eq!(writer.count(at(612.0), PACE), Ok(Counted::AsUsual(at(612.0))));
    }

    #[tokio::test(start_paused = true)]
    async fn takes_back_what_was_not_sent() {
        let began = Instant::now();
        let at = |seconds| began + Duration::from_secs(seconds);
        let mut writer = Writer::default();
        let [first, _] = [0, 1].map(|time| writer.count(at(time), PACE).unwrap());
        writer.take_back(first);
        assert_eq!(writer.times, [at(1)]);
        writer.count(at(2), PACE).unwrap();
        let too_many = writer.count(at(3), PACE).unwrap();
        writer.take_back(too_many);
        assert_eq!((writer.slowed.is_none(), &writer.times), (true, &vec![at(1), at(2)]));
        writer.count(at(3), PACE).unwrap();
        let slowly = writer.count(at(63), PACE).unwrap();
        writer.take_back(slowly);
        assert_eq!(writer.count(at(64), PACE), Ok(Counted::Slowly(at(64), at(3))));
        // Meanwhile they have written another one, and that is the last now.
        let next = writer.count(at(124), PACE).unwrap();
        writer.take_back(Counted::Slowly(at(64), at(3)));
        assert_eq!((writer.count(at(130), PACE), next), (Err(Duration::from_secs(54)), Counted::Slowly(at(124), at(64))));
    }

    #[tokio::test(start_paused = true)]
    async fn forgets_whoever_has_not_written_for_an_hour() {
        let began = Instant::now();
        let at = |minutes: u64| began + Duration::from_secs(minutes * 60);
        let mut writers = Writers::default();
        for who in [1, 2] {
            writers.writer(Id(who), at(0)).count(at(0), PACE).unwrap();
        }
        writers.writer(Id(2), at(55)).count(at(55), PACE).unwrap();
        assert_eq!(writers.of.len(), 2);
        writers.writer(Id(3), at(66)).count(at(66), PACE).unwrap();
        assert!(!writers.of.contains_key(&Id(1)) && writers.of.contains_key(&Id(2)));
    }
}
