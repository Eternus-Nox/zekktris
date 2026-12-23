//! The rules behind the status dot.
//!
//! No device sets a person's status. It follows from what they picked and from
//! how many of their devices are connected and in use, over every process that
//! holds connections. Each process keeps an entry with its own counts in
//! Redis; adding those up gives the whole. The API reads the same entries, so
//! their format is shared with it (apps/api/src/gateway/presence.ts).
//!
//! Old apps, from before devices reported whether they are in use, set Away by
//! themselves after some minutes. The API marks that as automatic; it stands
//! while such an app is about and ends when the person is back.

use zk_core::json;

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

/// From the pick and the devices, to what everyone sees.
fn effective(picked: Status, live: i64, active: i64) -> Status {
    match picked {
        Status::Invisible => Status::Invisible,
        _ if live == 0 => Status::Offline,
        Status::Online if active == 0 => Status::Idle,
        other => other,
    }
}

/// One process's counts of a person's devices, as they are in its entry, or
/// the sum of several.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Tally {
    /// Connected, held ones included.
    pub live: i64,
    /// Of those, in use.
    pub active: i64,
    /// Settled holds: gone for a few seconds, still counted as connected.
    pub held: i64,
    /// Of the holds, in use when they left.
    pub held_active: i64,
    /// Of `active`, those that count while an automatic Away stands.
    pub reported: i64,
    /// The same of `held_active`.
    pub held_reported: i64,
    /// Old apps that may have set Away by themselves.
    pub legacy: i64,
}

/// What a status is worked out from.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Counts {
    pub live: i64,
    pub active: i64,
    pub reported: i64,
    pub legacy: i64,
}

/// The device a person closed last, while it still counts as connected.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Hold {
    pub active: bool,
    pub reported: bool,
    /// Over five seconds ago: it no longer counts as in use next to others.
    pub settled: bool,
}

impl Tally {
    /// From the open connections here, or the hold once there are none.
    pub fn own(open: Counts, hold: Option<Hold>) -> Tally {
        let one = i64::from;
        match hold {
            _ if open.live > 0 => Tally {
                live: open.live,
                active: open.active,
                reported: open.reported,
                legacy: open.legacy,
                ..Tally::default()
            },
            None => Tally::default(),
            Some(h) if h.settled => Tally {
                live: 1,
                held: 1,
                held_active: one(h.active),
                held_reported: one(h.active && h.reported),
                legacy: open.legacy,
                ..Tally::default()
            },
            Some(h) => Tally {
                live: 1,
                active: one(h.active),
                reported: one(h.active && h.reported),
                legacy: open.legacy,
                ..Tally::default()
            },
        }
    }

    /// Add another process's entry.
    pub fn add(&mut self, other: &Tally) {
        self.live += other.live;
        self.active += other.active;
        self.held += other.held;
        self.held_active += other.held_active;
        self.reported += other.reported;
        self.held_reported += other.held_reported;
        self.legacy += other.legacy;
    }

    /// A settled hold keeps someone from reading offline, but whether it was
    /// in use counts only when nothing else is connected anywhere.
    pub fn counts(&self) -> Counts {
        let holds_only = self.live == self.held;
        Counts {
            live: self.live,
            active: if holds_only { self.held_active } else { self.active },
            reported: if holds_only { self.held_reported } else { self.reported },
            legacy: self.legacy,
        }
    }

    /// The entry in Redis. What is 0 is left out, but for `l` and `a`.
    /// `closed_at`, for a settled hold, is when that device closed: the API
    /// goes by it when it takes people out of voice (leavers.rs).
    pub fn write(&self, now_ms: u64, closed_at: Option<i64>) -> String {
        let mut out = format!(r#"{{"l":{},"a":{}"#, self.live, self.active);
        if self.held > 0 {
            out += &format!(r#","h":{},"ha":{}"#, self.held, self.held_active);
        }
        for (key, n) in [("r", self.reported), ("hr", self.held_reported), ("g", self.legacy)] {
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
        let [l, a, h, ha, r, hr, g, t] = json::fields(text, ["l", "a", "h", "ha", "r", "hr", "g", "t"])?;
        let number = |v: Option<&_>| v.and_then(json::number).map(|n| n as i64);
        let or_none = |v: Option<&_>| number(v).unwrap_or(0);
        let tally = Tally {
            live: number(l)?,
            active: number(a)?,
            held: or_none(h),
            held_active: or_none(ha),
            reported: or_none(r),
            held_reported: or_none(hr),
            legacy: or_none(g),
        };
        Some((tally, number(t)?))
    }
}

/// An entry this old was left by a process that is gone: three missed beats.
pub const STALE_MS: i64 = 45_000;

/// What the entries of a person add up to: our own as it is in memory, and
/// every other process's that is fresh.
pub fn sum<'a>(own: Tally, me: &str, entries: impl IntoIterator<Item = (&'a str, &'a str)>, now_ms: i64) -> Counts {
    let mut all = own;
    for (process, entry) in entries {
        if process != me
            && let Some((tally, at)) = Tally::read(entry)
            && now_ms - at <= STALE_MS
        {
            all.add(&tally);
        }
    }
    all.counts()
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

pub fn decide(row: Row, counts: Counts, o: Occasion) -> Decision {
    let away = row.picked == Status::Idle && row.automatic;
    let nobody_left = counts.live == 0 && !o.after_server_loss;
    let only_new_apps =
        counts.legacy == 0 && (counts.reported > 0 || o.recheck) && !o.after_server_loss && o.settled_in;
    let over = away && !o.partial && (nobody_left || only_new_apps || o.new_legacy_session);
    let picked = if over { Status::Online } else { row.picked };
    let status = if away && !over {
        // As if they had picked Online, by the devices that say so themselves.
        effective(Status::Online, counts.live, counts.reported)
    } else {
        effective(picked, counts.live, counts.active)
    };
    let changed = status != row.status;
    let came_or_went = row.status == Status::Offline || status == Status::Offline && row.status != Status::Invisible;
    Decision {
        row: Row { status, picked, automatic: row.automatic && !over },
        write: changed || over,
        stamp: changed && status != Status::Invisible && came_or_went,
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

/// A device may change between "in use" and "idle" once in this time; what it
/// says in between waits, and the last word counts.
pub const WINDOW_MS: u64 = 2000;

#[derive(Debug, Default)]
pub struct Window {
    applied: Option<u64>,
    /// What the device said last, and when that is due.
    waiting: Option<(bool, u64)>,
}

impl Window {
    /// The device says it is in use, or not. Whether that counts at once.
    pub fn say(&mut self, value: bool, current: bool, now: u64) -> bool {
        if let Some((waiting, _)) = &mut self.waiting {
            *waiting = value;
            return false;
        }
        if value == current {
            return false;
        }
        match self.applied.map(|at| at + WINDOW_MS) {
            Some(due) if due > now => {
                self.waiting = Some((value, due));
                false
            }
            _ => {
                self.applied = Some(now);
                true
            }
        }
    }

    /// What has waited long enough and is news.
    pub fn due(&mut self, current: bool, now: u64) -> Option<bool> {
        let (value, _) = self.waiting.take_if(|(_, due)| *due <= now)?;
        if value == current {
            return None;
        }
        self.applied = Some(now);
        Some(value)
    }

    pub fn is_waiting(&self) -> bool {
        self.waiting.is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn cases(group: &str, count: usize) -> Vec<Value> {
        let all: Value = serde_json::from_str(include_str!("../tests/vectors/presence.json")).unwrap();
        let cases = all[group].as_array().unwrap().clone();
        assert_eq!(cases.len(), count, "{group}");
        cases
    }
    fn int(v: &Value) -> i64 {
        v.as_i64().unwrap()
    }
    fn status(v: &Value) -> Status {
        Status::parse(v.as_str().unwrap()).unwrap()
    }
    fn tally(v: &Value) -> Tally {
        Tally {
            live: int(&v["l"]),
            active: int(&v["a"]),
            held: int(&v["h"]),
            held_active: int(&v["ha"]),
            reported: int(&v["r"]),
            held_reported: int(&v["hr"]),
            legacy: int(&v["g"]),
        }
    }
    fn counts(v: &Value) -> Counts {
        Counts {
            live: int(&v["live"]),
            active: int(&v["active"]),
            reported: int(&v["reported"]),
            legacy: int(&v["legacy"]),
        }
    }

    #[test]
    fn status_and_counts_are_the_apis() {
        for c in cases("effectiveStatus", 24) {
            assert_eq!(effective(status(&c["chosen"]), int(&c["live"]), int(&c["active"])), status(&c["expect"]), "{c}");
        }
        for c in cases("reduceTally", 15) {
            assert_eq!(tally(&c["tally"]).counts(), counts(&c["expect"]), "{c}");
        }
        for c in cases("shownChosenStatus", 8) {
            let auto = c["auto"] == true;
            assert_eq!(c["expect"], crate::account::shown_pick(c["chosen"].as_str().unwrap(), auto), "{c}");
            let row = Row { status: Status::Online, picked: status(&c["chosen"]), automatic: auto };
            assert_eq!(status(&c["expect"]), row.shown_pick(), "{c}");
        }
        for c in cases("userAgent", 18) {
            assert_eq!(c["legacyAutoAway"], may_set_away(c["userAgent"].as_str()), "{c}");
        }
    }

    #[test]
    fn entries_are_the_apis() {
        for c in cases("serializeEntry", 9) {
            assert_eq!(c["expect"], tally(&c["tally"]).write(c["now"].as_u64().unwrap(), None), "{c}");
        }
        for c in cases("parseEntry", 24) {
            if c["note"] == "fractions are accepted as numbers" {
                continue; // nobody writes any
            }
            let want = c["expect"].as_object().map(|_| (tally(&c["expect"]), int(&c["expect"]["t"])));
            assert_eq!(Tally::read(c["raw"].as_str().unwrap()), want, "{c}");
        }
        for c in cases("entryRoundTrip", 16) {
            let wire = tally(&c["tally"]).write(c["now"].as_u64().unwrap(), None);
            assert_eq!(c["wire"], wire);
            let (read, at) = Tally::read(&wire).unwrap();
            assert_eq!((read, at), (tally(&c["parsed"]), int(&c["parsed"]["t"])));
            assert_eq!(read.counts(), counts(&c["summary"]), "{c}");
        }
    }

    #[test]
    fn a_settled_hold_says_when_the_device_closed() {
        let hold = |settled| Some(Hold { active: true, reported: true, settled });
        let entry = |hold| Tally::own(Counts::default(), hold).write(9, Some(4));
        assert_eq!(entry(hold(true)), r#"{"l":1,"a":0,"h":1,"ha":1,"hr":1,"c":4,"t":9}"#);
        assert_eq!(entry(hold(false)), r#"{"l":1,"a":1,"r":1,"t":9}"#);
        assert_eq!(Tally::read(&entry(hold(true))), Some((Tally::own(Counts::default(), hold(true)), 9)));
    }

    #[test]
    fn devices_add_up_as_in_the_api() {
        for c in cases("ownEntry", 12) {
            let hold = c["hold"].as_object().map(|h| Hold {
                active: h["active"] == true,
                reported: h["reported"] == true,
                settled: h["settled"] == true,
            });
            let own = Tally::own(counts(&c["sockets"]), hold);
            let field = (own.live > 0).then(|| own.write(c["now"].as_u64().unwrap(), None));
            assert_eq!(field.as_deref(), c["expectField"].as_str(), "{c}");
            assert_eq!(own.counts(), counts(&c["expectSummary"]), "{c}");
        }
        for c in cases("clusterSum", 9) {
            let others = c["otherFields"].as_object().unwrap();
            let others = others.iter().map(|(k, v)| (k.as_str(), v.as_str().unwrap()));
            let own = Tally::own(counts(&c["sockets"]), None);
            assert_eq!(int(&c["staleMs"]), STALE_MS);
            assert_eq!(sum(own, "me", others, int(&c["now"])), counts(&c["expectSummary"]), "{c}");
        }
    }

    #[test]
    fn decides_as_the_api_does() {
        for c in cases("recompute", 41) {
            let flag = |of: &str, name: &str| c[of][name] == true;
            let row = Row { status: status(&c["row"]["status"]), picked: status(&c["row"]["chosen"]), automatic: flag("row", "auto") };
            let occasion = Occasion {
                after_server_loss: flag("opts", "afterServerLoss"),
                recheck: flag("opts", "recheck"),
                new_legacy_session: flag("opts", "legacyIdentified") || flag("ctx", "pendingLegacy"),
                partial: flag("view", "partial"),
                settled_in: flag("ctx", "bootGraceOver"),
            };
            let d = decide(row, counts(&c["view"]), occasion);
            let want = &c["expect"];
            let new = Row { status: status(&want["status"]), picked: status(&want["chosen"]), automatic: want["auto"] == true };
            assert_eq!(d.row, new, "{c}");
            assert_eq!(d.write, new != row, "{c}");
            assert_eq!((d.stamp, d.recheck), (want["stamped"] == true, want["armedRecheck"] == true), "{c}");
            assert_eq!(d.remember_session, want["pendingLegacy"] == true, "{c}");
            assert_eq!(status(&want["returned"]), d.row.status);
            // What Node announces is what others and the person are shown.
            for f in want["frames"].as_array().unwrap() {
                assert_eq!((status(&f["status"]), status(&f["chosen"])), (d.row.status.to_others(), d.row.shown_pick()), "{c}");
            }
        }
    }

    #[test]
    fn a_devices_changes_are_spaced_out() {
        for c in cases("op3", 12) {
            let events = c["events"].as_array().unwrap();
            let at = |e: &Value| e["ms"].as_u64().unwrap();
            let closed = events.iter().find(|e| e["value"] == "close").map_or(10_000, at);
            let mut current = c["startActive"] == true;
            let mut window = Window::default();
            let mut applied = Vec::new();
            for now in 0..closed {
                if let Some(v) = window.due(current, now) {
                    current = v;
                    applied.push((now, v));
                }
                for e in events.iter().filter(|e| at(e) == now) {
                    let v = e["value"] == true;
                    if window.say(v, current, now) {
                        current = v;
                        applied.push((now, v));
                    }
                }
            }
            let want: Vec<(u64, bool)> = c["expectApplied"]
                .as_array()
                .unwrap()
                .iter()
                .map(|a| (a["ms"].as_u64().unwrap(), a["active"] == true))
                .collect();
            assert_eq!((applied, current), (want, c["endActive"] == true), "{c}");
        }
    }
}
