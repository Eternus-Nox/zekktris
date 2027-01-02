//! When the app looks for a newer version, and when that one takes its place.
//!
//! It disturbs nobody. It looks and fetches behind everything else, and then it waits: until somebody says so, until the
//! app has been out of use for an hour, or until the next start, before there is a window. Where the system asks for an
//! administrator first, only the word of somebody counts.
//!
//! Whatever goes wrong with a version, the next look begins from the start with it. After three times it is left to
//! the person.

use super::{Offer, Version};
use crate::Ms;
use serde_json::{Value, json};
use std::hash::{BuildHasher, Hasher, RandomState};
use std::mem;

/// The window and its page come first.
const FIRST: Ms = 8_000;
const EVERY: Ms = 6 * 60 * 60 * 1_000;
/// Out of use for this long, the app may go away for a moment. The tests with a window don't wait an hour.
pub const UNUSED: Ms = if cfg!(feature = "stand-in") { 2_000 } else { 60 * 60 * 1_000 };
/// The window waits no longer than this for the word that the version that is here still counts.
const PATIENCE: Ms = 3_000;
/// How often one version may fail.
const ENOUGH: u32 = 3;

/// How somebody hears of a newer version.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Manner {
    /// As on a Mac: the entry in the menu says how far it is, and only who chooses it is asked. After three failures it
    /// leads to the page with the downloads.
    Menu,
    /// As in the Electron app, which people had before this one: the question comes by itself as soon as the version is
    /// here, and again after every look. The entry always says the same.
    Question,
}

const OURS: Manner = if cfg!(target_os = "macos") { Manner::Menu } else { Manner::Question };

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    /// The program runs, and it has no window yet. `Do::Begin` follows, at once or a moment later.
    Starts,
    /// The moment `wake_at` named has come.
    Time,
    /// Somebody chose the entry in the menu.
    Chosen,
    /// They said yes to `Do::Ask`.
    Agreed,
    /// The answer to `Do::Look`. An error: no answer, or none that counts.
    Found(Result<Option<Offer>, &'static str>),
    /// The answer to `Do::Fetch`: whether the file is here, and whole.
    Fetched(bool),
    /// `Do::Take` didn't work, and this program still runs. The file is gone.
    Failed,
    /// Whether the app is out of use: its window is closed, nobody is at the computer, and no call or download is on.
    Unused(bool),
}

#[derive(Debug, Clone, PartialEq)]
pub enum Do {
    /// Now the window can come.
    Begin,
    Look,
    Fetch(Offer),
    /// Puts it in the place of this program and starts it. `asked`: somebody waits to see it.
    Take { offer: Offer, asked: bool },
    /// Asks whoever is there whether to start again now.
    Ask(Version),
    Tell(Told),
    /// Opens the page with the downloads.
    ByHand,
    /// Writes `memory` down.
    Save,
    /// The entry in the menu says something else now.
    Menu,
}

/// For somebody who has asked. Nobody else is told.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Told {
    Newest(Version),
    NoAnswer,
    Failed(Version),
}

/// How far it is, as the entry in the menu says it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Entry {
    Look,
    /// Nothing to choose: it is at it.
    Looks,
    Fetches(Version),
    StartAgain(Version),
    ByHand(Version),
}

impl Entry {
    fn says(self) -> String {
        match self {
            Entry::Look => "Check for updates…".into(),
            Entry::Looks => "Checking for updates…".into(),
            Entry::Fetches(version) => format!("Downloading version {version}…"),
            Entry::StartAgain(version) => format!("Restart for version {version}…"),
            Entry::ByHand(version) => format!("Get version {version} from zekktris.com…"),
        }
    }
}

/// What has to outlast the program.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Memory {
    /// From 0 to 99, drawn once for this computer: see `Offer::is_for`.
    pub drawn: Option<u8>,
    /// The version that failed last, and how often.
    pub tried: Version,
    pub times: u32,
}

impl Memory {
    /// From the app's settings. What makes no sense there is as if it had never been written.
    pub fn read(value: &Value) -> Memory {
        Memory {
            drawn: value["drawn"].as_u64().filter(|drawn| *drawn < 100).map(|drawn| drawn as u8),
            tried: value["tried"].as_str().and_then(Version::read).unwrap_or_default(),
            times: value["times"].as_u64().map_or(0, |times| times.min(ENOUGH.into()) as u32),
        }
    }

    pub fn write(&self) -> Value {
        json!({ "drawn": self.drawn, "tried": self.tried.to_string(), "times": self.times })
    }

    pub fn failures(&self, version: Version) -> u32 {
        if self.tried == version { self.times } else { 0 }
    }

    fn count(&mut self, version: Version) {
        self.times = self.failures(version) + 1;
        self.tried = version;
    }
}

#[derive(Debug, Clone, PartialEq)]
enum Stage {
    Rests,
    /// `kept` is here already, and it looks whether that still counts.
    Looks { kept: Option<Offer> },
    Fetches(Offer),
    Has(Offer),
    Takes(Version),
}

#[derive(Debug)]
pub struct Updating {
    own: Version,
    pub manner: Manner,
    /// Only an administrator may replace this program, and the system asks for one. Who hasn't just said yes wouldn't know
    /// what that is about.
    pub guarded: bool,
    pub memory: Memory,
    drawn: u8,
    stage: Stage,
    /// Somebody waits for an answer.
    asked: bool,
    /// There is no window yet. It comes at this moment at the latest, unless a new version is just taking over.
    window_at: Option<Ms>,
    look_at: Ms,
    unused_since: Option<Ms>,
}

impl Updating {
    /// `kept`: what an earlier run fetched and couldn't take yet.
    pub fn new(own: Version, mut memory: Memory, kept: Option<Offer>) -> Updating {
        let drawn = *memory.drawn.get_or_insert_with(draw);
        let stage = kept.filter(|offer| memory.failures(offer.version) < ENOUGH).map_or(Stage::Rests, Stage::Has);
        Updating {
            own,
            manner: OURS,
            guarded: false,
            memory,
            drawn,
            stage,
            asked: false,
            window_at: None,
            look_at: FIRST,
            unused_since: None,
        }
    }

    pub fn wake_at(&self) -> Option<Ms> {
        match self.stage {
            Stage::Rests => Some(self.look_at),
            Stage::Has(_) => Some(self.take_at().map_or(self.look_at, |at| at.min(self.look_at))),
            Stage::Looks { .. } => self.window_at,
            Stage::Fetches(_) | Stage::Takes(_) => None,
        }
    }

    /// When the one that is here is taken without a word.
    fn take_at(&self) -> Option<Ms> {
        self.unused_since.filter(|_| self.waits_for_a_moment()).map(|since| since + UNUSED)
    }

    /// One is here, and will be taken without a word.
    pub fn waits_for_a_moment(&self) -> bool {
        !self.guarded && matches!(self.stage, Stage::Has(_))
    }

    /// Another version is just taking this one's place.
    pub fn takes_over(&self) -> bool {
        matches!(self.stage, Stage::Takes(_))
    }

    pub fn entry(&self) -> Entry {
        match &self.stage {
            Stage::Rests if self.memory.tried > self.own && self.memory.times >= ENOUGH => Entry::ByHand(self.memory.tried),
            Stage::Rests => Entry::Look,
            Stage::Looks { .. } => Entry::Looks,
            Stage::Fetches(offer) => Entry::Fetches(offer.version),
            Stage::Has(offer) => Entry::StartAgain(offer.version),
            Stage::Takes(version) => Entry::StartAgain(*version),
        }
    }

    /// What the entry in the menu says.
    pub fn label(&self) -> String {
        match self.manner {
            Manner::Menu => self.entry().says(),
            Manner::Question => Entry::Look.says(),
        }
    }

    pub fn step(&mut self, event: Event, now: Ms) -> Vec<Do> {
        let before = self.label();
        let mut todo = match event {
            Event::Starts => self.starts(now),
            Event::Time if self.take_at().is_some_and(|at| now >= at) => self.take(false),
            Event::Time if matches!(self.stage, Stage::Rests | Stage::Has(_)) && now >= self.look_at => self.look(),
            Event::Time => vec![],
            Event::Agreed if matches!(self.stage, Stage::Has(_)) => self.take(true),
            // While the question was open it has begun to look once more.
            Event::Chosen | Event::Agreed => self.chosen(),
            Event::Found(found) => self.found(found, now),
            Event::Fetched(whole) => self.fetched(whole, now),
            Event::Failed => self.failed(),
            Event::Unused(is) => {
                self.unused_since = is.then(|| self.unused_since.unwrap_or(now));
                vec![]
            }
        };
        if self.label() != before {
            todo.push(Do::Menu);
        }
        let window_waits = match self.stage {
            Stage::Looks { .. } => self.window_at.is_some_and(|at| now < at),
            Stage::Takes(_) => true,
            Stage::Rests | Stage::Fetches(_) | Stage::Has(_) => false,
        };
        if !window_waits && self.window_at.take().is_some() {
            todo.push(Do::Begin);
        }
        todo
    }

    /// No moment is better: nobody has begun anything yet. But a version that has failed here before isn't tried now,
    /// or the window might never come.
    fn starts(&mut self, now: Ms) -> Vec<Do> {
        self.window_at = Some(now + PATIENCE);
        match &self.stage {
            Stage::Has(offer) if !self.guarded && self.memory.failures(offer.version) == 0 => self.look(),
            _ => vec![],
        }
    }

    fn chosen(&mut self) -> Vec<Do> {
        match self.entry() {
            Entry::ByHand(_) if self.manner == Manner::Menu => vec![Do::ByHand],
            Entry::Look | Entry::ByHand(_) => {
                self.asked = true;
                self.look()
            }
            Entry::Looks | Entry::Fetches(_) => {
                self.asked = true;
                vec![]
            }
            Entry::StartAgain(_) if matches!(self.stage, Stage::Takes(_)) => vec![],
            Entry::StartAgain(version) => vec![Do::Ask(version)],
        }
    }

    fn look(&mut self) -> Vec<Do> {
        let kept = if let Stage::Has(offer) = &self.stage { Some(offer.clone()) } else { None };
        self.stage = Stage::Looks { kept };
        vec![Do::Look]
    }

    fn found(&mut self, found: Result<Option<Offer>, &'static str>, now: Ms) -> Vec<Do> {
        let Stage::Looks { kept } = self.stage.clone() else { return vec![] };
        self.stage = Stage::Rests;
        self.look_at = now + EVERY;
        let Ok(found) = found else {
            // What is here stays good until the server says something else.
            self.stage = kept.map_or(Stage::Rests, Stage::Has);
            return self.answer(Told::NoAnswer);
        };
        let Some(offer) = found.filter(|offer| {
            // Whoever asks doesn't wait for their turn, and nothing that is here is thrown away for it. Only what is
            // stopped for everybody is.
            let at_once = self.asked || kept.as_ref() == Some(offer);
            offer.is_for(if at_once { 0 } else { self.drawn })
        }) else {
            return self.nothing_new();
        };
        if kept.as_ref() == Some(&offer) {
            let todo = self.has(offer, now);
            return if self.window_at.is_some() { self.take(false) } else { todo };
        }
        // Where the menu doesn't say so, whoever asks may try it once more.
        let tries_again = self.asked && self.manner == Manner::Question;
        if self.memory.failures(offer.version) >= ENOUGH && !tries_again {
            return self.answer(Told::Failed(offer.version));
        }
        self.stage = Stage::Fetches(offer.clone());
        vec![Do::Fetch(offer)]
    }

    /// A version that failed here may be gone for that very reason.
    fn nothing_new(&mut self) -> Vec<Do> {
        let mut todo = self.answer(Told::Newest(self.own));
        if mem::take(&mut self.memory.times) > 0 {
            todo.push(Do::Save);
        }
        todo
    }

    fn fetched(&mut self, whole: bool, now: Ms) -> Vec<Do> {
        let Stage::Fetches(offer) = self.stage.clone() else { return vec![] };
        self.stage = Stage::Rests;
        if whole {
            return self.has(offer, now);
        }
        self.memory.count(offer.version);
        let mut todo = vec![Do::Save];
        todo.extend(self.answer(Told::Failed(offer.version)));
        todo
    }

    fn has(&mut self, offer: Offer, now: Ms) -> Vec<Do> {
        let version = offer.version;
        self.stage = Stage::Has(offer);
        // Out of use for an hour by now, it is taken in the next moment, and nobody is there to ask.
        let by_itself = self.manner == Manner::Question && self.take_at().is_none_or(|at| now < at);
        if mem::take(&mut self.asked) || by_itself { vec![Do::Ask(version)] } else { vec![] }
    }

    /// It counts as a failure before it begins. If it works, this program never runs again. If not, the next start
    /// has to know, because the program may have ended for it.
    fn take(&mut self, asked: bool) -> Vec<Do> {
        let Stage::Has(offer) = self.stage.clone() else { return vec![] };
        self.stage = Stage::Takes(offer.version);
        self.asked = asked;
        self.memory.count(offer.version);
        vec![Do::Save, Do::Take { offer, asked }]
    }

    fn failed(&mut self) -> Vec<Do> {
        let Stage::Takes(version) = self.stage.clone() else { return vec![] };
        self.stage = Stage::Rests;
        self.answer(Told::Failed(version))
    }

    fn answer(&mut self, told: Told) -> Vec<Do> {
        if mem::take(&mut self.asked) { vec![Do::Tell(told)] } else { vec![] }
    }
}

/// Every `RandomState` is another one, by the system's own chance.
fn draw() -> u8 {
    (RandomState::new().build_hasher().finish() % 100) as u8
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::made_up;

    const MINUTE: Ms = 60_000;
    const HOUR: Ms = 60 * MINUTE;

    /// A version 2.0.0 on a computer that has drawn the number 50.
    fn app() -> Updating {
        with(Memory { drawn: Some(50), ..Memory::default() }, None)
    }

    /// What both manners have in common is tried in that of the Mac, on every system.
    fn with(memory: Memory, kept: Option<Offer>) -> Updating {
        Updating { manner: Manner::Menu, ..Updating::new(version("2.0.0"), memory, kept) }
    }

    /// The same as `app`, where the question comes by itself.
    fn asking() -> Updating {
        Updating { manner: Manner::Question, ..app() }
    }

    fn version(text: &str) -> Version {
        Version::read(text).unwrap()
    }

    fn found(version: &str, share: u8) -> Event {
        Event::Found(Ok(Some(made_up(version, share))))
    }

    /// Looks as soon as it is time, and gets this answer.
    fn looks(app: &mut Updating, answer: Event) -> Vec<Do> {
        let now = app.wake_at().unwrap();
        assert_eq!(app.step(Event::Time, now), [Do::Look, Do::Menu]);
        assert_eq!(app.entry(), Entry::Looks);
        app.step(answer, now)
    }

    /// Has fetched 2.0.1.
    fn has() -> Updating {
        let mut app = app();
        looks(&mut app, found("2.0.1", 100));
        app.step(Event::Fetched(true), FIRST);
        assert_eq!(app.entry(), Entry::StartAgain(version("2.0.1")));
        app
    }

    fn take(asked: bool) -> [Do; 2] {
        [Do::Save, Do::Take { offer: made_up("2.0.1", 100), asked }]
    }

    #[test]
    fn it_looks_soon_after_the_start_and_every_six_hours() {
        for unused in [false, true] {
            let mut app = app();
            app.step(Event::Unused(unused), 0);
            assert_eq!(app.step(Event::Time, FIRST - 1), []);
            for at in [FIRST, FIRST + EVERY, FIRST + 2 * EVERY] {
                assert_eq!(app.wake_at(), Some(at));
                assert_eq!(looks(&mut app, Event::Found(Ok(None))), [Do::Menu]);
                assert_eq!(app.entry(), Entry::Look);
            }
        }
    }

    #[test]
    fn a_new_version_is_fetched_and_waits() {
        let mut app = app();
        assert_eq!(looks(&mut app, found("2.0.1", 51)), [Do::Fetch(made_up("2.0.1", 51)), Do::Menu]);
        assert_eq!((app.entry(), app.wake_at()), (Entry::Fetches(version("2.0.1")), None));
        assert_eq!(app.step(Event::Fetched(true), FIRST), [Do::Menu]);
        assert_eq!(app.entry(), Entry::StartAgain(version("2.0.1")));
        assert_eq!(app.wake_at(), Some(FIRST + EVERY));
    }

    #[test]
    fn it_is_taken_when_somebody_says_so() {
        let mut app = has();
        assert_eq!(app.step(Event::Chosen, 0), [Do::Ask(version("2.0.1"))]);
        assert_eq!(app.step(Event::Agreed, 0), take(true));
        // It is at it.
        assert_eq!(app.step(Event::Chosen, 0), []);
        assert_eq!(app.step(Event::Agreed, 0), []);
        assert_eq!((app.wake_at(), app.memory.failures(version("2.0.1"))), (None, 1));
    }

    #[test]
    fn it_is_taken_after_an_hour_out_of_use() {
        let mut app = has();
        app.step(Event::Unused(true), 10 * MINUTE);
        // Said twice, it doesn't begin anew.
        app.step(Event::Unused(true), 50 * MINUTE);
        assert_eq!(app.wake_at(), Some(70 * MINUTE));
        assert_eq!(app.step(Event::Time, 70 * MINUTE - 1), []);
        assert_eq!(app.step(Event::Time, 70 * MINUTE), take(false));
    }

    #[test]
    fn it_stays_away_from_an_app_in_use() {
        let mut app = has();
        app.step(Event::Unused(true), 10 * MINUTE);
        app.step(Event::Unused(false), 69 * MINUTE);
        assert_eq!(app.step(Event::Time, 70 * MINUTE), []);
        app.step(Event::Unused(true), 80 * MINUTE);
        assert_eq!(app.wake_at(), Some(140 * MINUTE));
    }

    #[test]
    fn an_hour_out_of_use_counts_from_before_it_was_here() {
        let mut app = app();
        app.step(Event::Unused(true), 0);
        assert_eq!(app.wake_at(), Some(FIRST));
        looks(&mut app, found("2.0.1", 100));
        app.step(Event::Fetched(true), 2 * HOUR);
        assert_eq!(app.step(Event::Time, 2 * HOUR), take(false));
    }

    #[test]
    fn what_waits_is_taken_at_the_start_before_there_is_a_window() {
        let mut app = with(Memory::default(), Some(made_up("2.0.1", 100)));
        assert_eq!(app.step(Event::Starts, 0), [Do::Look, Do::Menu]);
        assert_eq!(app.wake_at(), Some(PATIENCE));
        // Whoever's turn it is: it is here.
        assert_eq!(app.step(found("2.0.1", 1), 200)[..2], take(false));
        // However long it takes.
        assert_eq!((app.wake_at(), app.step(Event::Time, HOUR)), (None, vec![]));
        assert_eq!(app.step(Event::Failed, HOUR), [Do::Menu, Do::Begin]);
        assert_eq!(app.wake_at(), Some(200 + EVERY));
    }

    #[test]
    fn the_window_comes_at_once_when_nothing_waits_or_it_failed_before() {
        assert_eq!(app().step(Event::Starts, 0), [Do::Begin]);
        let failed = Memory { tried: version("2.0.1"), times: 1, ..Memory::default() };
        let mut app = with(failed, Some(made_up("2.0.1", 100)));
        assert_eq!(app.step(Event::Starts, 0), [Do::Begin]);
        assert_eq!(app.entry(), Entry::StartAgain(version("2.0.1")));
    }

    #[test]
    fn the_window_comes_when_what_waits_doesnt_count_any_more() {
        for (answer, entry) in [
            (found("2.0.1", 0), Entry::Look),
            (Event::Found(Ok(None)), Entry::Look),
            (Event::Found(Err("nobody answers")), Entry::StartAgain(version("2.0.1"))),
            (found("2.0.2", 100), Entry::Fetches(version("2.0.2"))),
        ] {
            let mut app = with(Memory::default(), Some(made_up("2.0.1", 100)));
            app.step(Event::Starts, 0);
            assert_eq!(app.step(answer.clone(), 100).last(), Some(&Do::Begin), "{answer:?}");
            assert_eq!(app.entry(), entry, "{answer:?}");
            assert!(!app.step(Event::Fetched(true), 5_000).contains(&Do::Begin), "{answer:?}: once");
        }
    }

    #[test]
    fn the_window_doesnt_wait_long_for_an_answer() {
        let mut app = with(Memory::default(), Some(made_up("2.0.1", 100)));
        app.step(Event::Starts, 1_000);
        assert_eq!(app.step(Event::Time, 1_000 + PATIENCE - 1), []);
        assert_eq!(app.step(Event::Time, 1_000 + PATIENCE), [Do::Begin]);
        assert_eq!(app.wake_at(), None);
        // Now somebody may be in the middle of something.
        assert_eq!(app.step(found("2.0.1", 100), 9_000), [Do::Menu]);
        assert_eq!(app.entry(), Entry::StartAgain(version("2.0.1")));
    }

    #[test]
    fn everybody_waits_for_their_turn_except_who_asks() {
        let mut app = app();
        assert_eq!(looks(&mut app, found("2.0.1", 50)), [Do::Menu]);
        assert_eq!(app.step(Event::Chosen, HOUR), [Do::Look, Do::Menu]);
        assert_eq!(app.step(found("2.0.1", 1), HOUR), [Do::Fetch(made_up("2.0.1", 1)), Do::Menu]);
        assert_eq!(app.step(Event::Fetched(true), HOUR), [Do::Ask(version("2.0.1")), Do::Menu]);
        // "Later." It stays, whoever's turn it is.
        assert_eq!(looks(&mut app, found("2.0.1", 1)), [Do::Menu]);
        assert_eq!(app.step(Event::Chosen, 8 * HOUR), [Do::Ask(version("2.0.1"))]);
    }

    #[test]
    fn a_yes_that_comes_late_is_asked_for_once_more() {
        let mut app = has();
        app.step(Event::Chosen, HOUR);
        app.step(Event::Time, FIRST + EVERY);
        assert_eq!(app.step(Event::Agreed, 7 * HOUR), []);
        assert_eq!(app.step(found("2.0.1", 100), 7 * HOUR), [Do::Ask(version("2.0.1")), Do::Menu]);
    }

    #[test]
    fn each_computer_draws_its_number_once() {
        let drawn = || with(Memory::default(), None).memory.drawn.unwrap();
        let some: Vec<u8> = (0..1_000).map(|_| drawn()).collect();
        // Each of 1,000 has missed a number once in 23,000 tries.
        assert!((0..100).filter(|number| some.contains(number)).count() > 95);
        assert!(some.iter().all(|number| *number < 100));
        assert_eq!(app().memory.drawn, Some(50));
    }

    #[test]
    fn what_has_to_be_remembered_is_read_as_it_is_written() {
        let memory = Memory { drawn: Some(7), tried: version("2.0.1"), times: 2 };
        assert_eq!(Memory::read(&memory.write()), memory);
        assert_eq!(Memory::read(&Memory::default().write()), Memory::default());
        for nonsense in [json!(null), json!("x"), json!({ "drawn": 100, "tried": "2", "times": -1 })] {
            assert_eq!(Memory::read(&nonsense), Memory::default(), "{nonsense}");
        }
        assert_eq!(Memory::read(&json!({ "times": u64::MAX })).times, ENOUGH);
    }

    #[test]
    fn what_is_stopped_is_forgotten() {
        for answer in [found("2.0.1", 0), Event::Found(Ok(None))] {
            let mut app = has();
            assert_eq!(looks(&mut app, answer.clone()), [Do::Menu]);
            assert_eq!(app.entry(), Entry::Look);
            assert_eq!(app.step(Event::Chosen, 9 * HOUR), [Do::Look, Do::Menu]);
            assert_eq!(app.step(answer, 9 * HOUR), [Do::Tell(Told::Newest(version("2.0.0"))), Do::Menu]);
        }
    }

    #[test]
    fn a_still_newer_one_takes_the_place_of_the_one_that_waits() {
        let mut app = has();
        assert_eq!(looks(&mut app, found("2.0.2", 100)), [Do::Fetch(made_up("2.0.2", 100)), Do::Menu]);
        app.step(Event::Fetched(true), 7 * HOUR);
        assert_eq!(app.entry(), Entry::StartAgain(version("2.0.2")));
    }

    #[test]
    fn without_an_answer_everything_stays() {
        let silence = || Event::Found(Err("nobody answers"));
        let mut app = has();
        assert_eq!(looks(&mut app, silence()), [Do::Menu]);
        assert_eq!(app.entry(), Entry::StartAgain(version("2.0.1")));
        let mut app = super::tests::app();
        assert_eq!(looks(&mut app, silence()), [Do::Menu]);
        app.step(Event::Chosen, HOUR);
        assert_eq!(app.step(silence(), HOUR), [Do::Tell(Told::NoAnswer), Do::Menu]);
        // Nobody asks the next time.
        assert_eq!(looks(&mut app, silence()), [Do::Menu]);
    }

    #[test]
    fn who_asks_while_it_is_at_it_gets_an_answer() {
        let mut app = app();
        app.step(Event::Time, FIRST);
        assert_eq!(app.step(Event::Chosen, FIRST), []);
        assert_eq!(app.step(found("2.0.1", 1), FIRST), [Do::Fetch(made_up("2.0.1", 1)), Do::Menu]);
        assert_eq!(app.step(Event::Fetched(false), FIRST), [Do::Save, Do::Tell(Told::Failed(version("2.0.1"))), Do::Menu]);
        looks(&mut app, found("2.0.1", 100));
        assert_eq!(app.step(Event::Chosen, 7 * HOUR), []);
        assert_eq!(app.step(Event::Fetched(true), 7 * HOUR), [Do::Ask(version("2.0.1")), Do::Menu]);
    }

    #[test]
    fn after_three_failures_it_is_left_to_the_person() {
        let mut app = app();
        // Two times it can't be fetched, once it can't be taken.
        for times in 1..3 {
            looks(&mut app, found("2.0.1", 100));
            assert_eq!(app.step(Event::Fetched(false), 0), [Do::Save, Do::Menu]);
            assert_eq!((app.entry(), app.memory.times), (Entry::Look, times));
        }
        looks(&mut app, found("2.0.1", 100));
        app.step(Event::Fetched(true), 0);
        assert_eq!(app.step(Event::Agreed, 0), take(true));
        assert_eq!(app.step(Event::Failed, 0), [Do::Tell(Told::Failed(version("2.0.1"))), Do::Menu]);
        assert_eq!(app.entry(), Entry::ByHand(version("2.0.1")));
        assert_eq!(app.step(Event::Chosen, 0), [Do::ByHand]);
        // It isn't fetched any more, but the next one is.
        assert_eq!(looks(&mut app, found("2.0.1", 100)), [Do::Menu]);
        assert_eq!(app.entry(), Entry::ByHand(version("2.0.1")));
        assert_eq!(looks(&mut app, found("2.0.2", 100)), [Do::Fetch(made_up("2.0.2", 100)), Do::Menu]);
    }

    #[test]
    fn a_failure_is_forgotten_with_its_version() {
        let given_up = Memory { drawn: Some(50), tried: version("2.0.1"), times: ENOUGH };
        let mut app = with(given_up, None);
        assert_eq!(app.entry(), Entry::ByHand(version("2.0.1")));
        assert_eq!(looks(&mut app, Event::Found(Ok(None))), [Do::Save, Do::Menu]);
        assert_eq!((app.entry(), app.memory.times), (Entry::Look, 0));
        // Somebody has fetched it by hand.
        assert_eq!(Updating::new(version("2.0.1"), given_up, None).entry(), Entry::Look);
    }

    #[test]
    fn a_failure_without_anybody_there_says_nothing() {
        let mut app = has();
        app.step(Event::Unused(true), 0);
        app.step(Event::Time, HOUR);
        assert_eq!(app.step(Event::Failed, HOUR), [Do::Menu]);
        assert_eq!((app.entry(), app.wake_at()), (Entry::Look, Some(FIRST + EVERY)));
    }

    #[test]
    fn what_an_earlier_run_fetched_is_used() {
        let kept = || Some(made_up("2.0.1", 100));
        let after = |times| with(Memory { drawn: Some(50), tried: version("2.0.1"), times }, kept()).entry();
        assert_eq!(app().entry(), Entry::Look);
        assert_eq!(with(Memory::default(), kept()).entry(), Entry::StartAgain(version("2.0.1")));
        assert_eq!(after(2), Entry::StartAgain(version("2.0.1")));
        assert_eq!(after(3), Entry::ByHand(version("2.0.1")));
    }

    #[test]
    fn elsewhere_it_asks_by_itself_and_again_after_every_look() {
        let mut app = asking();
        let ask = || Do::Ask(version("2.0.1"));
        assert_eq!(app.step(Event::Time, FIRST), [Do::Look]);
        assert_eq!(app.step(found("2.0.1", 51), FIRST), [Do::Fetch(made_up("2.0.1", 51))]);
        assert_eq!(app.step(Event::Fetched(true), FIRST), [ask()]);
        // "Later." Whether it still counts or nobody answers: what is here is here.
        assert_eq!(app.step(Event::Time, FIRST + EVERY), [Do::Look]);
        assert_eq!(app.step(found("2.0.1", 51), FIRST + EVERY), [ask()]);
        assert_eq!(app.step(Event::Time, FIRST + 2 * EVERY), [Do::Look]);
        assert_eq!(app.step(Event::Found(Err("nobody answers")), FIRST + 2 * EVERY), []);
        assert_eq!(app.step(Event::Chosen, 13 * HOUR), [ask()]);
        assert_eq!(app.step(Event::Agreed, 13 * HOUR), take(true));
    }

    #[test]
    fn elsewhere_the_entry_always_says_the_same() {
        let mut app = asking();
        let events = [Event::Time, found("2.0.1", 100), Event::Fetched(true), Event::Agreed, Event::Failed];
        for event in events {
            assert!(!app.step(event.clone(), FIRST).contains(&Do::Menu), "{event:?}");
            assert_eq!(app.label(), "Check for updates…", "{event:?}");
        }
    }

    #[test]
    fn elsewhere_who_looks_by_hand_may_try_again_after_three_failures() {
        let given_up = Memory { drawn: Some(50), tried: version("2.0.1"), times: ENOUGH };
        let mut app = Updating { manner: Manner::Question, ..with(given_up, None) };
        app.step(Event::Time, FIRST);
        assert_eq!(app.step(found("2.0.1", 100), FIRST), [], "by itself it has given up");
        assert_eq!(app.step(Event::Chosen, HOUR), [Do::Look]);
        assert_eq!(app.step(found("2.0.1", 100), HOUR), [Do::Fetch(made_up("2.0.1", 100))]);
        assert_eq!(app.step(Event::Fetched(false), HOUR), [Do::Save, Do::Tell(Told::Failed(version("2.0.1")))]);
    }

    #[test]
    fn elsewhere_nobody_is_asked_who_has_been_away_for_an_hour() {
        let mut app = asking();
        app.step(Event::Unused(true), 0);
        app.step(Event::Time, HOUR);
        app.step(found("2.0.1", 100), HOUR);
        assert_eq!(app.step(Event::Fetched(true), HOUR), []);
        assert_eq!(app.step(Event::Time, HOUR), take(false));
    }

    #[test]
    fn elsewhere_what_waits_is_taken_at_the_start_without_a_question() {
        let mut app = Updating { manner: Manner::Question, ..with(Memory::default(), Some(made_up("2.0.1", 100))) };
        assert_eq!(app.step(Event::Starts, 0), [Do::Look]);
        assert_eq!(app.step(found("2.0.1", 100), 200), take(false));
    }

    #[test]
    fn where_only_an_administrator_may_it_waits_for_a_yes() {
        let mut app = with(Memory::default(), Some(made_up("2.0.1", 100)));
        (app.manner, app.guarded) = (Manner::Question, true);
        assert_eq!(app.step(Event::Starts, 0), [Do::Begin]);
        app.step(Event::Unused(true), 0);
        assert_eq!(app.step(Event::Time, FIRST), [Do::Look]);
        // Somebody finds the question when they come back, however long that takes.
        assert_eq!(app.step(found("2.0.1", 100), FIRST), [Do::Ask(version("2.0.1"))]);
        assert_eq!((app.step(Event::Time, 2 * HOUR), app.wake_at()), (vec![], Some(FIRST + EVERY)));
        assert_eq!(app.step(Event::Agreed, 3 * HOUR), take(true));
        // The administrator said no.
        assert_eq!(app.step(Event::Failed, 3 * HOUR), [Do::Tell(Told::Failed(version("2.0.1")))]);
    }

    #[test]
    fn answers_nobody_waits_for_change_nothing() {
        for event in [found("2.0.1", 100), Event::Fetched(true), Event::Fetched(false), Event::Failed] {
            let mut app = app();
            assert_eq!(app.step(event.clone(), HOUR), [], "{event:?}");
            assert_eq!((app.entry(), app.wake_at()), (Entry::Look, Some(FIRST)), "{event:?}");
            let mut app = has();
            assert_eq!(app.step(event.clone(), HOUR), [], "{event:?}");
            assert_eq!(app.entry(), Entry::StartAgain(version("2.0.1")), "{event:?}");
        }
    }
}
