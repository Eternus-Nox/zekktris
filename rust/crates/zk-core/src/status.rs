//! The rules behind the status dot.
//!
//! Somebody is online while they have Zekktris in front of them. So no device
//! sets a person's status: it follows from what they picked and from what each
//! of their devices says ([`Activity`]), over every process that holds
//! connections. One that is only connected counts for nothing: a phone in a
//! pocket is, for hours. Each process keeps an entry with its own counts in
//! Redis; adding those up gives the whole. The API reads the same entries, so
//! their format is shared with it (apps/api/src/gateway/presence.ts).
//!
//! Old apps, from before devices reported whether they are in use, set Away by
//! themselves after some minutes. The API marks that as automatic; it stands
//! while such an app is about and ends when the person is back.

use crate::json;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Online,
    Idle,
    Dnd,
    Offline,
    Invisible,
}

impl Status {
    const NAMES: [(Status, &str); 5] = [
        (Status::Online, "online"),
        (Status::Idle, "idle"),
        (Status::Dnd, "dnd"),
        (Status::Offline, "offline"),
        (Status::Invisible, "invisible"),
    ];

    pub fn parse(name: &str) -> Option<Status> {
        Self::NAMES.iter().find(|(_, n)| *n == name).map(|(s, _)| *s)
    }

    pub fn name(self) -> &'static str {
        Self::NAMES.iter().find(|(s, _)| *s == self).expect("all listed").1
    }

    /// What other people are told: someone invisible is offline to them.
    pub fn to_others(self) -> Status {
        if self == Status::Invisible { Status::Offline } else { self }
    }
}

/// What somebody does with one of their devices, from least to most.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Activity {
    /// Nothing: the app is in the background, or the phone is locked.
    Absent,
    /// It is on the screen, but nobody has touched it for some minutes.
    Away,
    InUse,
}

/// From the pick and the devices, to what everyone sees.
fn effective(picked: Status, in_use: i64, away: i64) -> Status {
    match picked {
        Status::Invisible => Status::Invisible,
        _ if in_use == 0 && away == 0 => Status::Offline,
        Status::Online if in_use == 0 => Status::Idle,
        other => other,
    }
}

/// One process's counts of a person's devices, as they are in its entry, or
/// the sum of several. A device that has just closed is among them for some
/// seconds.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Tally {
    /// Connected, or not yet given up (`held`).
    pub live: i64,
    pub in_use: i64,
    pub away: i64,
    /// Of `live`, those that have closed, while it is open whether their person
    /// is still in a call (zk-gateway/src/leavers.rs).
    pub held: i64,
    /// Of `in_use`, those that count while an automatic Away stands.
    pub reported: i64,
    /// Old apps that may have set Away by themselves.
    pub legacy: i64,
}

impl Tally {
    /// Add another process's entry.
    pub fn add(&mut self, other: &Tally) {
        self.live += other.live;
        self.in_use += other.in_use;
        self.away += other.away;
        self.held += other.held;
        self.reported += other.reported;
        self.legacy += other.legacy;
    }

    /// The entry in Redis. What is 0 is left out, but for `l` and `a`.
    /// `closed_at`, for one that is held, is when it closed: the API goes by it
    /// when it takes people out of voice.
    pub fn write(&self, now_ms: u64, closed_at: Option<i64>) -> String {
        let mut out = format!(r#"{{"l":{},"a":{}"#, self.live, self.in_use);
        for (key, n) in [("w", self.away), ("h", self.held), ("r", self.reported), ("g", self.legacy)] {
            if n > 0 {
                out += &format!(r#","{key}":{n}"#);
            }
        }
        if let Some(at) = closed_at.filter(|_| self.held > 0) {
            out += &format!(r#","c":{at}"#);
        }
        out + &format!(r#","t":{now_ms}}}"#)
    }

    /// An entry and when it was written. `None` when it can't be used.
    pub fn read(text: &str) -> Option<(Tally, i64)> {
        let [l, a, w, h, r, g, t] = json::fields(text, ["l", "a", "w", "h", "r", "g", "t"])?;
        let number = |v: Option<&_>| v.and_then(json::number).map(|n| n as i64);
        let or_none = |v: Option<&_>| number(v).unwrap_or(0);
        let tally = Tally {
            live: number(l)?,
            in_use: number(a)?,
            away: or_none(w),
            held: or_none(h),
            reported: or_none(r),
            legacy: or_none(g),
        };
        Some((tally, number(t)?))
    }
}

/// An entry this old was left by a process that is gone: three missed beats.
pub const STALE_MS: i64 = 45_000;

/// What the entries of a person add up to: our own as it is in memory, and
/// every other process's that is fresh.
pub fn sum<'a>(own: Tally, me: &str, entries: impl IntoIterator<Item = (&'a str, &'a str)>, now_ms: i64) -> Tally {
    let mut all = own;
    for (process, entry) in entries {
        if process != me
            && let Some((tally, at)) = Tally::read(entry)
            && now_ms - at <= STALE_MS
        {
            all.add(&tally);
        }
    }
    all
}

/// The three columns of `users`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Row {
    pub status: Status,
    pub picked: Status,
    /// `picked` is an Away that an old app set by itself.
    pub automatic: bool,
}

impl Row {
    /// The pick, as the person's own apps show it: one that an app set by
    /// itself isn't theirs.
    pub fn shown_pick(&self) -> Status {
        if self.picked == Status::Idle && self.automatic { Status::Online } else { self.picked }
    }
}

/// Why a status is worked out again, as far as the rules care.
#[derive(Debug, Clone, Copy, Default)]
pub struct Occasion {
    /// A process went away, not the person's devices.
    pub after_server_loss: bool,
    /// The second look at an automatic Away, a minute later.
    pub recheck: bool,
    /// An old app started a new session (now, or while Redis was away).
    pub new_legacy_session: bool,
    /// Redis didn't answer: only this process's devices are known.
    pub partial: bool,
    /// This process has run long enough for every device to be back.
    pub settled_in: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Decision {
    pub row: Row,
    /// The row has to be written.
    pub write: bool,
    /// Note when they were last seen.
    pub stamp: bool,
    /// Look again in a minute.
    pub recheck: bool,
    /// Remember the new session of an old app until everything is known.
    pub remember_session: bool,
}

pub fn decide(row: Row, all: Tally, o: Occasion) -> Decision {
    let away = row.picked == Status::Idle && row.automatic;
    // An old app that has closed is among `legacy` while it may come back.
    let nobody_left = all.live == all.held && all.legacy == 0 && !o.after_server_loss;
    let only_new_apps = all.legacy == 0 && (all.reported > 0 || o.recheck) && !o.after_server_loss && o.settled_in;
    let over = away && !o.partial && (nobody_left || only_new_apps || o.new_legacy_session);
    let picked = if over { Status::Online } else { row.picked };
    let status = if away && !over {
        // As if they had picked Online, and the old apps were all away.
        effective(Status::Online, all.reported, all.away + all.in_use - all.reported)
    } else {
        effective(picked, all.in_use, all.away)
    };
    let there = |status: Status| status.to_others() != Status::Offline;
    Decision {
        row: Row { status, picked, automatic: row.automatic && !over },
        write: status != row.status || over,
        // As others see it: whoever turns invisible has gone, too.
        stamp: there(status) != there(row.status),
        recheck: away && !over && (o.after_server_loss || o.recheck && o.partial),
        remember_session: away && o.partial && o.new_legacy_session,
    }
}

/// Whether a client may be an old app that sets Away by itself. Old Android
/// apps and browser tabs never did.
pub fn may_set_away(user_agent: Option<&str>) -> bool {
    let ua = user_agent.unwrap_or_default();
    let starts = |with: &str| ua.get(..with.len()).is_some_and(|s| s.eq_ignore_ascii_case(with));
    // The desktop app is a browser with this in its name.
    let is_word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let electron = ua.match_indices("Electron/").any(|(i, _)| !ua[..i].ends_with(is_word));
    !(starts("ktor-client") || starts("okhttp/") || ua.starts_with("Mozilla/") && !electron)
}

/// What a device says of itself, and since when it counts. More counts at once.
/// Less has to last for a while first: whoever looks at another app for a
/// moment, or has no network for some seconds, hasn't gone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Said {
    counts: Activity,
    /// It says less than what counts, and from then on that will.
    less: Option<(Activity, u64)>,
}

impl Said {
    pub const fn new(activity: Activity) -> Said {
        Said { counts: activity, less: None }
    }

    pub fn counts(&self) -> Activity {
        self.counts
    }

    /// The device says something. Whether that changes what counts.
    pub fn say(&mut self, activity: Activity, now: u64, wait_ms: u64) -> bool {
        if activity >= self.counts {
            self.less = None;
            return std::mem::replace(&mut self.counts, activity) != activity;
        }
        // What it says again doesn't begin to wait again.
        if self.less.is_none_or(|(less, _)| less != activity) {
            self.less = Some((activity, now + wait_ms));
        }
        false
    }

    /// Whether what it said last counts from now on.
    pub fn is_due(&mut self, now: u64) -> bool {
        let Some((less, _)) = self.less.take_if(|(_, from)| *from <= now) else { return false };
        self.counts = less;
        true
    }

    pub fn is_waiting(&self) -> bool {
        self.less.is_some()
    }

    /// Until when a device that closes counts as it does now, if that was
    /// `until` for one that hadn't said before that it is used less.
    pub fn counts_until(&self, until: u64) -> u64 {
        self.less.map_or(until, |(_, from)| from.min(until))
    }

    /// What it said last, whether or not it counts by now.
    pub fn last(&self) -> Activity {
        self.less.map_or(self.counts, |(less, _)| less)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    /// What Node made of them: `rust/tools/presence-vectors.mjs`.
    fn cases(group: &str) -> Vec<Value> {
        let all: Value = serde_json::from_str(include_str!("../tests/vectors/presence.json")).unwrap();
        let cases = all[group].as_array().unwrap().clone();
        assert!(!cases.is_empty());
        cases
    }
    fn int(v: &Value) -> i64 {
        v.as_i64().unwrap()
    }
    fn ms(v: &Value) -> u64 {
        v.as_u64().unwrap()
    }
    fn status(v: &Value) -> Status {
        Status::parse(v.as_str().unwrap()).unwrap()
    }
    fn tally(v: &Value) -> Tally {
        let [live, in_use, away, held, reported, legacy] = [0, 1, 2, 3, 4, 5].map(|i| int(&v[i]));
        Tally { live, in_use, away, held, reported, legacy }
    }
    fn row(v: &Value) -> Row {
        Row { status: status(&v[0]), picked: status(&v[1]), automatic: v[2] == true }
    }
    fn activity(v: &Value) -> Activity {
        match v.as_str().unwrap() {
            "active" => Activity::InUse,
            "away" => Activity::Away,
            _ => Activity::Absent,
        }
    }

    #[test]
    fn a_status_is_the_apis() {
        for c in cases("effective") {
            assert_eq!(effective(status(&c[0]), int(&c[1]), int(&c[2])), status(&c[3]), "{c}");
        }
        for c in cases("shown") {
            let row = Row { status: Status::Online, picked: status(&c[0]), automatic: c[1] == true };
            assert_eq!(row.shown_pick(), status(&c[2]), "{c}");
        }
        for c in cases("agents") {
            assert_eq!(c[1], may_set_away(c[0].as_str()), "{c}");
        }
    }

    #[test]
    fn entries_are_the_apis() {
        for c in cases("written") {
            let (counts, text) = (tally(&c[0]), c[1].as_str().unwrap());
            let (read, at) = Tally::read(text).unwrap();
            assert_eq!(read, counts, "{c}");
            assert_eq!(counts.write(at as u64, None), text);
        }
        for c in cases("read") {
            let want = c[1].as_array().map(|_| (tally(&c[1]), int(&c[2])));
            assert_eq!(Tally::read(c[0].as_str().unwrap()), want, "{c}");
        }
        for c in cases("sums") {
            let entries = c[1].as_object().unwrap().iter().map(|(k, v)| (k.as_str(), v.as_str().unwrap()));
            assert_eq!(sum(tally(&c[0]), "me", entries, 1_800_000_000_000), tally(&c[2]), "{c}");
        }
    }

    #[test]
    fn an_entry_says_when_their_last_device_closed() {
        let left = Tally { live: 1, held: 1, ..Tally::default() };
        assert_eq!(left.write(9, Some(4)), r#"{"l":1,"a":0,"h":1,"c":4,"t":9}"#);
        assert_eq!(Tally::read(&left.write(9, Some(4))), Some((left, 9)));
        let here = Tally { live: 1, ..Tally::default() };
        assert_eq!(here.write(9, Some(4)), r#"{"l":1,"a":0,"t":9}"#);
    }

    #[test]
    fn decides_as_the_api_does() {
        for c in cases("decided") {
            let flag = |name: &str| c[2].as_array().unwrap().iter().any(|f| f == name);
            let occasion = Occasion {
                after_server_loss: flag("afterServerLoss"),
                recheck: flag("recheck"),
                new_legacy_session: flag("newLegacySession"),
                partial: flag("partial"),
                settled_in: flag("settledIn"),
            };
            let before = row(&c[0]);
            let d = decide(before, tally(&c[1]), occasion);
            let what = [(d.stamp, "cameOrWent"), (d.recheck, "lookAgain"), (d.remember_session, "remember")];
            let what: Vec<_> = what.iter().filter(|(is, _)| *is).map(|(_, name)| *name).collect();
            assert_eq!((d.row, serde_json::json!(what)), (row(&c[3]), c[4].clone()), "{c}");
            assert_eq!(d.write, d.row != before, "{c}");
        }
    }

    #[test]
    fn what_a_device_says_counts_when_it_does_in_the_api() {
        const WAIT: u64 = 100;
        for c in cases("says") {
            let mut said = Said::new(activity(&c["first"]));
            let mut words = c["said"].as_array().unwrap().iter().peekable();
            let mut counted = Vec::new();
            let closes = ms(&c["closes"]);
            for now in 0..=closes {
                if said.is_due(now) {
                    counted.push((now, said.counts()));
                }
                while let Some(word) = words.next_if(|word| ms(&word[0]) == now) {
                    if said.say(activity(&word[1]), now, WAIT) {
                        counted.push((now, said.counts()));
                    }
                }
            }
            let want: Vec<_> = c["counted"].as_array().unwrap().iter().map(|w| (ms(&w[0]), activity(&w[1]))).collect();
            assert_eq!(counted, want, "{c}");
            assert_eq!((said.counts_until(closes + WAIT), said.last()), (ms(&c["until"]), activity(&c["last"])), "{c}");
        }
    }
}
