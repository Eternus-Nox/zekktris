//! Keeping everyone's status dot right.
//!
//! The rules are in status.rs; this is what happens around them. For each
//! person with a device here (or one that just left) the counts go to Redis,
//! where the API and other gateways read them, and whenever something
//! changes, the status is worked out again and written to `users`.
//!
//! Others are told when a status changes. The Node gateway announced a
//! person's status every time one of their devices connected, to everyone in
//! every server they are in: with ten thousand people coming back after a
//! restart, that is a hundred million messages that say nothing. It also gave
//! away that someone invisible had connected.
//!
//! Two rules look as if they could be simpler, and can't. What another process
//! says about a status is never passed on: it takes its time on the way, and
//! may be older than what we have said since. It is a reason to look at the
//! row, and everyone is told what that says. And nobody is left out because
//! they "were told the same before": what was told last is only ever a reason
//! to tell more ([`Someone::told`]). Tried with random trouble on real
//! devices' pictures, each of those left wrong dots behind.
//!
//! Requires, and keeps, this order: our own counts are handed to Redis before
//! the others' are read. Of two processes that look at the same moment, at
//! least one then sees both.

use crate::bus::{Audience, Event, OwnStatus};
use zk_core::id::Id;
use crate::common::{Rarely, warn_rarely};
use zk_core::db::{self, Db, Failed, Params, Query};
use crate::hub::{Device, Keep, SessionId, own_status};
use zk_core::json;
use crate::leavers::{LIST, Leavers, Verdict};
use crate::person;
use zk_core::redis::{Commands, Reply};
use crate::shard::Shard;
use zk_core::status::{Activity, Decision, Occasion, Row, STALE_MS, Status, Tally, decide, sum};
use zk_core::time::{iso, ticks_ms, unix_ms};
use ahash::{AHashMap, AHashSet};
use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;
use tokio::task::spawn_local;
use tokio_postgres::types::Type;

const PATIENCE: Duration = Duration::from_secs(2);
/// How often our entries in Redis are written again.
const BEAT_MS: u64 = 15_000;
/// People written in one go.
const BLOCK: usize = 500;
/// What is left behind at the end has to be written by then.
const LAST_WORDS: Duration = Duration::from_secs(5);
/// With so many people waiting to sign in, someone who was in a call when we
/// started may be among them.
const LONG_QUEUE: i64 = 300;

const ROW: Query = Query {
    name: "status",
    sql: "SELECT status::text, chosen_status::text, chosen_status_auto FROM users WHERE id = $1",
};
const ROWS: Query = Query {
    name: "statuses",
    sql: "SELECT id, status::text, chosen_status::text, chosen_status_auto FROM users WHERE id = ANY($1)",
};
/// Only if nobody else has changed any of it meanwhile. The time they were
/// last seen goes with it: written on its own, it could land after they have
/// turned invisible and give them away.
const WRITE: Query = Query {
    name: "write status",
    sql: "UPDATE users SET status = $1::text::user_status, chosen_status = $2::text::user_status, chosen_status_auto = $3, \
          last_seen_at = CASE WHEN $4 AND deleted_at IS NULL THEN $5::text::timestamptz ELSE last_seen_at END \
          WHERE id = $6 AND status = $7::text::user_status AND chosen_status = $8::text::user_status \
          AND chosen_status_auto = $9 RETURNING id",
};
const SEEN: Query = Query {
    name: "last seen",
    sql: "UPDATE users SET last_seen_at = $1::text::timestamptz \
          WHERE id = ANY($2) AND status <> 'invisible' AND deleted_at IS NULL",
};
const GUILDS_OF: Query = Query { name: "servers", sql: "SELECT guild_id FROM guild_members WHERE user_id = $1" };
const DMS_OF: Query = Query { name: "dms", sql: "SELECT channel_id FROM dm_recipients WHERE user_id = $1" };
/// Who of these is in a call, a voice channel or on a stage.
const IN_VOICE: Query = Query {
    name: "in voice",
    sql: "SELECT user_id FROM voice_states WHERE user_id = ANY($1) \
          UNION SELECT user_id FROM stage_participants WHERE user_id = ANY($1)",
};

/// Why a status is worked out.
#[derive(Debug, Clone, Copy, Default)]
enum Why {
    /// Something about their devices changed.
    #[default]
    Devices,
    /// This session has just started or come back: it needs to know its own.
    Connected(SessionId),
    /// Another process says so, or the row does: it has changed.
    Changed {
        /// Others may not have heard. If not, only the person's own devices.
        for_others: bool,
        /// What that process has told its clients.
        said: Option<Status>,
    },
}

#[derive(Debug, Clone, Default)]
struct Ask {
    why: Why,
    after_server_loss: bool,
    recheck: bool,
    new_legacy_session: bool,
}

/// What working out a status has come to.
#[derive(Default)]
struct Written {
    /// The row as it is now.
    row: Option<Row>,
    /// What others see is not what it was before we wrote, even if a later
    /// write took that back.
    changed: bool,
}

/// What is kept of a person who has, or lately had, a device here.
#[derive(Default)]
struct Someone {
    /// Devices whose READY is on its way. They count already: an app may
    /// change its status the moment it has READY, and the API would otherwise
    /// find nobody connected.
    arriving: RefCell<Vec<(u64, Device)>>,
    /// Devices that have closed. Each counts as it was until then: its app may
    /// be back in a moment.
    closed: RefCell<Vec<(u64, Device)>>,
    recheck_at: Cell<Option<u64>>,
    /// Redis or Postgres failed when we looked last.
    unsure: Cell<bool>,
    new_legacy_session: Cell<bool>,
    /// What others see and what the person picked, as everyone here was told
    /// last (at first, what the row said). If the row says something else, a
    /// message about that got lost.
    told: Cell<Option<(Status, Status)>>,
    /// Another process has an entry about them. If it dies, nothing here
    /// changes, and still their status may have to.
    others_count: Cell<bool>,
    asks: RefCell<VecDeque<Ask>>,
    busy: Cell<bool>,
}

impl Someone {
    fn is_idle(&self) -> bool {
        self.arriving.borrow().is_empty()
            && self.closed.borrow().is_empty()
            && self.recheck_at.get().is_none()
            && !self.new_legacy_session.get()
            && !self.unsure.get()
            && !self.busy.get()
    }
}

/// What the metrics counted here last.
#[derive(Default)]
pub struct Counted {
    pub live: Cell<i64>,
    pub ghosts: Cell<i64>,
    pub users: Cell<i64>,
}

#[derive(Default)]
pub struct People {
    all: RefCell<AHashMap<i64, Rc<Someone>>>,
    /// Those whose last connection here has closed.
    leavers: RefCell<Leavers>,
    pub counted: Counted,
    arrivals: Cell<u64>,
    next_beat: Cell<u64>,
    beating: Cell<bool>,
    checking_voice: Cell<bool>,
    checked_voice_ms: Cell<u64>,
    /// Whose last-seen time is due.
    seen: RefCell<Vec<i64>>,
    redis_failed: Rarely,
    database_failed: Rarely,
}

impl People {
    fn of(&self, user: i64) -> Rc<Someone> {
        self.all.borrow_mut().entry(user).or_default().clone()
    }
}

/// A device that counts from before its READY until it is indexed.
pub struct Arrival {
    shard: Rc<Shard>,
    user: i64,
    number: u64,
    device: Device,
    /// It has a session now, which counts from here on.
    pub done: bool,
}

impl Drop for Arrival {
    fn drop(&mut self) {
        let Some(someone) = self.shard.people.all.borrow().get(&self.user).cloned() else { return };
        someone.arriving.borrow_mut().retain(|(n, _)| *n != self.number);
        if !self.done {
            // It never got there, but was counted: it leaves like any other.
            let others = self.shard.has_devices(self.user, &someone);
            self.shard.device_left(self.user, self.device, others);
        }
    }
}

/// Run each statement on nobody.
pub async fn check(db: &Db) -> Result<(), Failed> {
    let (nobody, now) = (0i64, iso(0));
    let none: &[i64] = &[nobody];
    let user: Params<'_> = &[(&nobody, Type::INT8)];
    let users: Params<'_> = &[(&none, Type::INT8_ARRAY)];
    for query in [&ROW, &GUILDS_OF, &DMS_OF] {
        db.rows(query, user).await?;
    }
    for query in [&ROWS, &IN_VOICE] {
        db.rows(query, users).await?;
    }
    db.rows(&SEEN, &[(&now, Type::TEXT), (&none, Type::INT8_ARRAY)]).await?;
    let row = Row { status: Status::Offline, picked: Status::Online, automatic: false };
    let same = decide(row, Tally::default(), Occasion::default());
    write_row(db, nobody, row, &same).await.map(drop)
}

fn key(user: i64) -> String {
    format!("zekktris:presence:u:{user}")
}

impl Shard {
    // ── What happens to a person's devices ──────────────────────────────────

    /// Count a device whose READY is about to go out, and tell Redis first.
    pub async fn device_arriving(self: &Rc<Self>, user: i64, device: Device) -> Arrival {
        let number = self.people.arrivals.get() + 1;
        self.people.arrivals.set(number);
        let someone = self.people.of(user);
        someone.arriving.borrow_mut().push((number, device));
        let arrival = Arrival { shard: self.clone(), user, number, device, done: false };
        let own = self.own_entry(user, &someone).1;
        let entry = Commands::one(&["HSET", &key(user), &self.all.me, &own]).and(&["PEXPIRE", &key(user), "90000"]);
        let _ = self.all.redis.send(entry, Duration::from_secs(1)).await;
        arrival
    }

    /// Whether any of a person's devices is connected here, or about to be.
    fn has_devices(&self, user: i64, someone: &Someone) -> bool {
        !someone.arriving.borrow().is_empty() || self.hub.borrow().sessions_of(user).any(|(_, s)| s.link.is_some())
    }

    /// A session has a client: new, or back.
    pub fn device_arrived(self: &Rc<Self>, id: SessionId, user: i64, new_legacy_session: bool) {
        self.people.leavers.borrow_mut().back(user);
        drop(self.all.redis.send(Commands::one(&["HDEL", LIST, &user.to_string()]), Duration::ZERO));
        // A phone that a push has woken hasn't seen anybody.
        let is_used = self.hub.borrow().get(id).is_some_and(|s| s.device.said.counts() != Activity::Absent);
        if is_used {
            self.people.seen.borrow_mut().push(user);
        }
        self.ask(user, Ask { why: Why::Connected(id), new_legacy_session, ..Ask::default() });
    }

    /// A session has lost its client. `others` are still connected.
    pub fn device_left(self: &Rc<Self>, user: i64, device: Device, others: bool) {
        if self.all.is_stopping() {
            return;
        }
        self.count_on(user, device);
        if !others {
            self.people.leavers.borrow_mut().left(user, unix_ms() as i64);
        }
    }

    /// A device has closed, and counts for a while as it was.
    pub fn count_on(&self, user: i64, device: Device) {
        let until = device.said.counts_until(ticks_ms() + self.all.timing.close_grace_ms);
        self.people.of(user).closed.borrow_mut().push((until, device));
    }

    /// A device says what is done with it.
    pub fn activity(self: &Rc<Self>, id: SessionId, activity: Activity) {
        let mut hub = self.hub.borrow_mut();
        let Some(s) = hub.get_mut(id) else { return };
        s.device.reports = true;
        let was_waiting = s.device.said.is_waiting();
        if s.device.said.say(activity, ticks_ms(), self.all.timing.close_grace_ms) {
            let user = s.user;
            drop(hub);
            self.recompute(user);
        } else if s.device.said.is_waiting() && !was_waiting {
            self.waiting_activity.borrow_mut().push(id);
        }
    }

    /// Devices that said some time ago that they are no longer used.
    pub fn apply_waiting_activity(self: &Rc<Self>) {
        let now = ticks_ms();
        let mut waiting = self.waiting_activity.take();
        waiting.retain(|id| {
            let mut hub = self.hub.borrow_mut();
            // For one that has closed since, see `count_on`.
            let Some(s) = hub.get_mut(*id).filter(|s| s.link.is_some()) else { return false };
            if s.device.said.is_due(now) {
                let user = s.user;
                drop(hub);
                self.recompute(user);
                return false;
            }
            s.device.said.is_waiting()
        });
        self.waiting_activity.borrow_mut().append(&mut waiting);
    }

    // ── Working it out ──────────────────────────────────────────────────────

    pub fn recompute(self: &Rc<Self>, user: i64) {
        self.ask(user, Ask::default());
    }

    /// One at a time per person, in the order asked for: that is also the
    /// order in which others hear of it.
    fn ask(self: &Rc<Self>, user: i64, ask: Ask) {
        if self.all.is_stopping() {
            return; // nothing may overwrite what is left behind
        }
        let someone = self.people.of(user);
        let plain = |a: &Ask| matches!(a.why, Why::Devices) && !a.after_server_loss && !a.recheck && !a.new_legacy_session;
        {
            let mut asks = someone.asks.borrow_mut();
            // One that hasn't begun will see what this one is about.
            if !(plain(&ask) && asks.back().is_some_and(plain)) {
                asks.push_back(ask);
            }
        }
        if !someone.busy.replace(true) {
            let shard = self.clone();
            spawn_local(async move {
                while !someone.asks.borrow().is_empty() {
                    let _turn = shard.all.status_turns.acquire().await;
                    let Some(ask) = someone.asks.borrow_mut().pop_front() else { break };
                    if let Err(e) = shard.work_out(user, &someone, &ask).await {
                        someone.unsure.set(true); // the next beat tries again
                        warn_rarely(&shard.people.database_failed, "presence: recompute failed", &e.to_string());
                    }
                }
                someone.busy.set(false);
                shard.flushing.now();
                shard.forget_if_idle(user, &someone);
            });
        }
    }

    fn forget_if_idle(&self, user: i64, someone: &Someone) {
        let has_left = self.people.leavers.borrow().since(user).is_some();
        if someone.is_idle() && !has_left && self.hub.borrow().of_user(user).is_empty() {
            self.people.all.borrow_mut().remove(&user);
        }
    }

    async fn work_out(self: &Rc<Self>, user: i64, someone: &Someone, ask: &Ask) -> Result<(), Failed> {
        let mut written = Written::default();
        let worked = self.settle(user, someone, ask, &mut written).await;
        // Even if it failed in the end: what was written is what is true.
        if let Some(row) = written.row {
            self.announce(user, someone, ask.why, written.changed, row).await?;
        }
        worked
    }

    /// Bring the row in line with the devices. Whoever writes looks at
    /// everything once more afterwards, so of several who write at the same
    /// time the last has seen what the others had.
    async fn settle(&self, user: i64, someone: &Someone, ask: &Ask, written: &mut Written) -> Result<(), Failed> {
        let new_legacy_session = ask.new_legacy_session || someone.new_legacy_session.get();
        for _ in 0..4 {
            if self.all.is_stopping() {
                return Ok(());
            }
            let (counts, partial) = self.count_everywhere(user, someone).await;
            let Some(row) = self.read_row(user).await? else {
                return Ok(()); // the account is gone
            };
            if someone.told.get().is_none() {
                someone.told.set(Some((row.status.to_others(), row.shown_pick())));
            }
            let settled_in = ticks_ms() >= self.started_ms + self.all.timing.boot_grace_ms;
            let occasion = Occasion {
                after_server_loss: ask.after_server_loss,
                recheck: ask.recheck,
                new_legacy_session,
                partial,
                settled_in,
            };
            let d = decide(row, counts, occasion);
            someone.new_legacy_session.set(d.remember_session);
            if d.recheck {
                someone.recheck_at.set(Some(ticks_ms() + self.all.timing.recheck_ms));
            }
            if d.write && !write_row(&self.all.db, user, row, &d).await? {
                continue; // somebody else was first: look again
            }
            written.row = Some(d.row);
            written.changed |= d.write && d.row.status.to_others() != row.status.to_others();
            if !d.write {
                return Ok(());
            }
        }
        log!(Warn, "presence: recompute did not settle", userId = Id(user));
        Ok(())
    }

    fn own_tally(&self, user: i64, someone: &Someone) -> Tally {
        let mut all = self.hub.borrow().devices(user);
        for (_, device) in someone.arriving.borrow().iter().chain(someone.closed.borrow().iter()) {
            device.count(&mut all);
        }
        if all.live == 0 && self.people.leavers.borrow().since(user).is_some() {
            (all.live, all.held) = (1, 1);
        }
        all
    }

    /// The same, and as it is written to Redis.
    fn own_entry(&self, user: i64, someone: &Someone) -> (Tally, String) {
        let own = self.own_tally(user, someone);
        let closed_at = self.people.leavers.borrow().since(user);
        (own, own.write(unix_ms(), closed_at))
    }

    /// Everyone's counts, and whether some are missing because Redis failed.
    async fn count_everywhere(&self, user: i64, someone: &Someone) -> (Tally, bool) {
        let now = unix_ms();
        let (own, entry) = self.own_entry(user, someone);
        let (key, me) = (key(user), &self.all.me);
        let mut commands = Commands::one(&["MULTI"]);
        if own.live > 0 {
            commands.push(&["HSET", &key, me, &entry]);
            commands.push(&["PEXPIRE", &key, "90000"]);
        } else {
            commands.push(&["HDEL", &key, me]);
        }
        commands.push(&["HGETALL", &key]);
        commands.push(&["EXEC"]);
        let answers = self.all.redis.send(commands, PATIENCE).await;
        let entries = answers.ok().and_then(|mut a| a.pop()?.array()?.pop()?.array());
        let Some(entries) = entries else {
            someone.unsure.set(true);
            warn_rarely(&self.people.redis_failed, "presence: redis unavailable, using this process only", "no answer");
            return (own, true);
        };
        let texts: Vec<String> = entries.into_iter().filter_map(Reply::text).collect();
        let entries = texts.as_chunks::<2>().0.iter().map(|[process, entry]| (process.as_str(), entry.as_str()));
        someone.others_count.set(entries.clone().any(|(process, _)| process != me));
        (sum(own, me, entries, now as i64), false)
    }

    async fn read_row(&self, user: i64) -> Result<Option<Row>, Failed> {
        let rows = self.all.db.rows(&ROW, &[(&user, Type::INT8)]).await?;
        let Some(r) = rows.first() else { return Ok(None) };
        Ok(row(r.try_get(0)?, r.try_get(1)?, r.try_get(2)?))
    }

    /// Tell whoever has to know, once it is worked out.
    async fn announce(
        self: &Rc<Self>,
        user: i64,
        someone: &Someone,
        why: Why,
        changed: bool,
        row: Row,
    ) -> Result<(), Failed> {
        let (now, pick) = (row.status.to_others(), row.shown_pick());
        let (told, told_pick) = someone.told.get().unwrap_or((now, pick));
        let (for_others, said) = match why {
            Why::Changed { for_others, said } => (for_others, said),
            _ => (false, None),
        };
        let everyone = changed || for_others || told != now;
        // A process that says something else than the row has to hear it too.
        let elsewhere = changed || said.is_some_and(|s| s != now);
        let data = format!(r#"{{"user_id":"{user}","status":"{}"}}"#, now.name());
        let own = OwnStatus { user_id: Id(user), chosen_status: pick.name().to_owned() };
        if everyone || elsewhere {
            let audience = self.who_cares(user, own.clone()).await?;
            let event = Arc::new(Event::new("PRESENCE_UPDATE", audience, data.clone()));
            if elsewhere {
                self.all.publish_elsewhere(&event);
            }
            if everyone {
                self.all.publish_here(&event);
                someone.told.set(Some((now, pick)));
                return Ok(());
            }
        }
        let theirs: Vec<SessionId> = match why {
            Why::Connected(id) if told_pick == pick => {
                let still_theirs = self.hub.borrow().get(id).is_some_and(|s| s.user == user);
                if still_theirs { vec![id] } else { Vec::new() }
            }
            Why::Devices if told_pick == pick => Vec::new(),
            _ => {
                someone.told.set(Some((now, pick)));
                self.hub.borrow().of_user(user).to_vec()
            }
        };
        let own = own_status(data.trim_end_matches('}'), &own);
        for id in theirs {
            self.tell(id, "PRESENCE_UPDATE", &own, Keep::No);
        }
        Ok(())
    }

    /// Everyone in the person's servers and DMs, their friends, and themself.
    async fn who_cares(&self, user: i64, own: OwnStatus) -> Result<Audience, Failed> {
        let ids = |v: Vec<i64>| v.into_iter().map(Id).collect::<Vec<Id>>();
        let mut user_ids = ids(person::friends(&self.all.db, user).await?);
        if !user_ids.contains(&Id(user)) {
            user_ids.push(Id(user));
        }
        // A session of theirs knows the rest.
        let known = self.hub.borrow().sessions_of(user).next().map(|(_, s)| {
            let s = s.snapshot();
            (s.guilds.keys().copied().collect(), s.dms.iter().copied().collect())
        });
        let (guilds, dms) = match known {
            Some(known) => known,
            None => {
                let db = &self.all.db;
                let user: Params<'_> = &[(&user, Type::INT8)];
                tokio::try_join!(db.ids(&GUILDS_OF, user), db.ids(&DMS_OF, user))?
            }
        };
        Ok(Audience::Presence { guild_ids: ids(guilds), dm_channel_ids: ids(dms), user_ids, own: Some(own) })
    }

    /// The API, or another process with devices, says that a status changed.
    /// That is never passed on as it is, wherever the person is connected:
    /// see the top of this file.
    pub fn status_from_elsewhere(self: &Rc<Self>, e: &Event) {
        let Some(user) = e.subject() else { return };
        if self.all.shard_of(user) != self.index {
            return;
        }
        let for_others = match &e.audience {
            Audience::Presence { guild_ids, dm_channel_ids, user_ids, .. } => {
                !guild_ids.is_empty() || !dm_channel_ids.is_empty() || user_ids.iter().any(|u| u.0 != user)
            }
            _ => true,
        };
        let said = e.data().and_then(|d| json::fields(d, ["status"])).and_then(|[s]| Status::parse(&json::string(s?)?));
        self.ask(user, Ask { why: Why::Changed { for_others, said }, ..Ask::default() });
    }

    // ── Time ────────────────────────────────────────────────────────────────

    /// Once a second.
    pub fn people_sweep(self: &Rc<Self>, now: u64) {
        if self.all.is_stopping() {
            return;
        }
        let all: Vec<(i64, Rc<Someone>)> = self.people.all.borrow().iter().map(|(u, p)| (*u, p.clone())).collect();
        for (user, p) in all {
            let has_gone = {
                let mut closed = p.closed.borrow_mut();
                let before = closed.len();
                closed.retain(|(until, _)| *until > now);
                closed.len() < before
            };
            if has_gone {
                self.recompute(user);
            }
            if p.recheck_at.get().is_some_and(|at| at <= now) {
                p.recheck_at.set(None);
                self.ask(user, Ask { recheck: true, ..Ask::default() });
            }
        }
        self.look_after_leavers(now);
        if now >= self.people.next_beat.get() && !self.people.beating.replace(true) {
            self.people.next_beat.set(now + BEAT_MS);
            spawn_local(self.clone().beat());
        }
        let seen = self.people.seen.take();
        if !seen.is_empty() {
            let db = self.all.db.clone();
            spawn_local(async move {
                let now = iso(unix_ms() as i64);
                // Not worth a second try: the next sign-in writes it again.
                let _ = db.rows(&SEEN, &[(&now, Type::TEXT), (&seen, Type::INT8_ARRAY)]).await;
            });
        }
    }

    // ── People who have left ────────────────────────────────────────────────

    fn look_after_leavers(self: &Rc<Self>, now: u64) {
        if self.people.checking_voice.get() {
            return;
        }
        // Those on the list only every other second.
        let listed_too = now >= self.people.checked_voice_ms.get() + 2_000;
        let due = {
            let mut leavers = self.people.leavers.borrow_mut();
            let unix = unix_ms() as i64;
            if self.all.counters.waiting.load(std::sync::atomic::Ordering::Relaxed) > LONG_QUEUE {
                leavers.wait_for_the_queue(unix);
            }
            leavers.due(unix, self.all.timing.voice_grace_ms as i64, listed_too)
        };
        if listed_too {
            self.people.checked_voice_ms.set(now);
        }
        if !due.is_empty() {
            self.people.checking_voice.set(true);
            spawn_local(self.clone().judge_leavers(due));
        }
    }

    async fn judge_leavers(self: Rc<Self>, users: Vec<i64>) {
        for users in users.chunks(1000) {
            let Ok(in_voice) = self.all.db.ids::<AHashSet<i64>>(&IN_VOICE, &[(&users, Type::INT8_ARRAY)]).await else {
                break; // in a second, again
            };
            let elsewhere = self.connected_elsewhere(&in_voice).await;
            if self.all.is_stopping() {
                break;
            }
            let now = unix_ms() as i64;
            for user in users {
                let mut leavers = self.people.leavers.borrow_mut();
                let verdict = leavers.judge(*user, in_voice.contains(user), elsewhere.contains(user), now);
                drop(leavers);
                match verdict {
                    None => {}
                    Some(Verdict::List(at)) => self.on_the_list(*user, Some(at)),
                    Some(Verdict::LetGo { take_off }) => {
                        if take_off {
                            self.on_the_list(*user, None);
                        }
                        self.recompute(*user);
                    }
                }
            }
        }
        self.people.checking_voice.set(false);
    }

    /// Put someone on the list of those who left, or take them off.
    fn on_the_list(&self, user: i64, since: Option<i64>) {
        let user = user.to_string();
        let command = match since {
            Some(at) => Commands::one(&["HSET", LIST, &user, &at.to_string()]),
            None => Commands::one(&["HDEL", LIST, &user]),
        };
        drop(self.all.redis.send(command, Duration::ZERO));
    }

    /// Those of these people who are connected to another process. An entry
    /// from before our start doesn't count: whoever wrote it may be the one we
    /// have replaced.
    async fn connected_elsewhere(&self, users: &AHashSet<i64>) -> AHashSet<i64> {
        let users: Vec<i64> = users.iter().copied().collect();
        let mut commands = Commands::default();
        users.iter().for_each(|u| commands.push(&["HGETALL", &key(*u)]));
        if users.is_empty() {
            return AHashSet::new();
        }
        let Ok(answers) = self.all.redis.send(commands, PATIENCE).await else { return AHashSet::new() };
        let now = unix_ms() as i64;
        let started = now - (ticks_ms() - self.started_ms) as i64;
        let is_live = |answer: Reply| {
            let texts: Vec<String> = answer.array().into_iter().flatten().filter_map(Reply::text).collect();
            texts.as_chunks::<2>().0.iter().any(|[process, entry]| {
                let fresh = |at: i64| now - at <= STALE_MS && at > started;
                *process != self.all.me && Tally::read(entry).is_some_and(|(t, at)| fresh(at) && t.live > t.held)
            })
        };
        users.into_iter().zip(answers).filter_map(|(user, answer)| is_live(answer).then_some(user)).collect()
    }

    /// We have just started. These people are in voice; whoever isn't back in
    /// a while has to be taken out.
    pub fn were_in_voice(self: &Rc<Self>, users: &[i64]) {
        for user in users.iter().filter(|u| self.all.shard_of(**u) == self.index) {
            let someone = self.people.all.borrow().get(user).cloned();
            if !self.has_devices(*user, &someone.unwrap_or_default()) {
                // As if they had left a minute from now.
                let since = (unix_ms() + self.all.timing.boot_grace_ms) as i64;
                self.people.leavers.borrow_mut().was_in_voice(*user, since);
                self.on_the_list(*user, Some(since));
            }
        }
    }

    // ── The beat, and the sweep ─────────────────────────────────────────────

    /// Write our entries again, and look at the rows: that finds whatever a
    /// lost message or a Redis that restarted empty has left wrong.
    async fn beat(self: Rc<Self>) {
        let people: Vec<i64> = self.people.all.borrow().keys().copied().chain(self.hub.borrow().people()).collect();
        let mut people = people;
        people.sort_unstable();
        people.dedup();
        for block in people.chunks(BLOCK) {
            self.beat_for(block).await;
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        self.people.beating.set(false);
    }

    async fn beat_for(self: &Rc<Self>, block: &[i64]) {
        if self.all.is_stopping() {
            return;
        }
        let mut commands = Commands::default();
        let mut written = Vec::new();
        for user in block {
            let someone = self.people.of(*user);
            let (own, entry) = self.own_entry(*user, &someone);
            if own.live > 0 {
                commands.push(&["HSET", &key(*user), &self.all.me, &entry]);
                commands.push(&["PEXPIRE", &key(*user), "90000"]);
                written.push((*user, someone));
            } else if someone.unsure.take() {
                // They have left. The row may say so and nobody been told.
                self.recompute(*user);
            } else {
                self.forget_if_idle(*user, &someone);
            }
        }
        if written.is_empty() {
            return;
        }
        // While Redis is away those marks stay: others may rightly have marked
        // our people offline, and undoing that would only flip them back and
        // forth.
        if let Ok(answers) = self.all.redis.send(commands, PATIENCE).await {
            for ((user, someone), answer) in written.iter().zip(answers.iter().step_by(2)) {
                let was_missing = *answer == Reply::Int(1);
                if someone.unsure.take() {
                    // Whoever asked then may not have got an answer.
                    self.ask(*user, Ask { why: Why::Changed { for_others: false, said: None }, ..Ask::default() });
                } else if was_missing {
                    self.recompute(*user);
                }
            }
        }
        // This, Redis or not: someone who turns invisible while it is away
        // counts on being so.
        let users: Vec<i64> = written.iter().map(|(u, _)| *u).collect();
        let Ok(rows) = self.all.db.rows(&ROWS, &[(&users, Type::INT8_ARRAY)]).await else { return };
        let read = |r: &db::Row| Ok::<_, Failed>((r.try_get(0)?, row(r.try_get(1)?, r.try_get(2)?, r.try_get(3)?)));
        for (user, now) in rows.iter().flat_map(read) {
            let told = self.people.all.borrow().get(&user).and_then(|p| p.told.get());
            let says = now.map(|r| (r.status.to_others(), r.shown_pick()));
            if told.is_some() && says.is_some() && says != told {
                self.ask(user, Ask { why: Why::Changed { for_others: true, said: None }, ..Ask::default() });
            }
        }
    }

    /// Of these people, who all read as present, find those no process has any
    /// more. That is what a gateway that died leaves behind. Someone who is
    /// here is looked at too if another process counted them as well: it may
    /// be the one that died.
    pub async fn sweep_statuses(self: Rc<Self>, users: Arc<[i64]>) {
        let to_check = |u: &&i64| {
            let someone = self.people.all.borrow().get(*u).cloned();
            let here = !self.hub.borrow().of_user(**u).is_empty() || someone.as_ref().is_some_and(|p| !p.is_idle());
            self.all.shard_of(**u) == self.index && (!here || someone.is_some_and(|p| p.others_count.get()))
        };
        let users: Vec<i64> = users.iter().filter(to_check).copied().collect();
        for block in users.chunks(BLOCK) {
            let mut commands = Commands::default();
            block.iter().for_each(|u| commands.push(&["HGETALL", &key(*u)]));
            let Ok(answers) = self.all.redis.send(commands, PATIENCE).await else { return };
            let now = unix_ms() as i64;
            let mut stale = Commands::default();
            let mut lost = Vec::new();
            for (user, answer) in block.iter().zip(answers) {
                let Reply::Array(entries) = answer else { return };
                let texts: Vec<String> = entries.into_iter().filter_map(Reply::text).collect();
                let (mut present, mut found_stale) = (false, false);
                for [process, entry] in texts.as_chunks::<2>().0 {
                    match Tally::read(entry).filter(|(_, at)| now - at <= STALE_MS) {
                        Some((tally, _)) => present |= tally.in_use > 0 || tally.away > 0,
                        None => {
                            found_stale = true;
                            stale.push(&["HDEL", &key(*user), process]);
                        }
                    }
                }
                if !present || found_stale {
                    lost.push(*user);
                }
            }
            if !stale.is_empty() && self.all.redis.send(stale, PATIENCE).await.is_err() {
                return;
            }
            for user in lost {
                self.ask(user, Ask { after_server_loss: true, ..Ask::default() });
            }
        }
    }

    /// An automatic Away that stood when we started gets its second look, even
    /// if nothing else happens to the person.
    pub fn recheck_later(self: &Rc<Self>, users: &[i64]) {
        let at = ticks_ms() + self.all.timing.recheck_ms;
        for user in users.iter().filter(|u| self.all.shard_of(**u) == self.index) {
            self.people.of(*user).recheck_at.set(Some(at));
        }
    }

    // ── The end ─────────────────────────────────────────────────────────────

    /// This process stops, and people are back in a second or two. Leave
    /// entries that say so: everyone keeps their status meanwhile, and whoever
    /// doesn't come back is found once the entries are stale. Those in voice go
    /// on the list, in case no gateway follows. Nothing else writes any more.
    pub async fn hand_over_people(self: &Rc<Self>) {
        let _ = tokio::time::timeout(LAST_WORDS, self.leave_word()).await;
    }

    async fn leave_word(self: &Rc<Self>) {
        let mut people: Vec<i64> = self.people.all.borrow().keys().copied().collect();
        people.extend(self.hub.borrow().people());
        people.extend(self.people.leavers.borrow().people());
        people.sort_unstable();
        people.dedup();
        for block in people.chunks(BLOCK) {
            let mut commands = Commands::default();
            for user in block {
                let own = self.own_tally(*user, &self.people.of(*user));
                let closed_at = self.people.leavers.borrow().since(*user).unwrap_or(unix_ms() as i64);
                if own.live > 0 {
                    // All of them have closed by now, and count on until this is stale.
                    let left = Tally { held: own.live, ..own };
                    commands.push(&["HSET", &key(*user), &self.all.me, &left.write(unix_ms(), Some(closed_at))]);
                    commands.push(&["PEXPIRE", &key(*user), "90000"]);
                }
            }
            if let Ok(in_voice) = self.all.db.ids::<Vec<i64>>(&IN_VOICE, &[(&block, Type::INT8_ARRAY)]).await {
                for user in in_voice {
                    let since = self.people.leavers.borrow().since(user).unwrap_or(unix_ms() as i64);
                    commands.push(&["HSET", LIST, &user.to_string(), &since.to_string()]);
                }
            }
            if !commands.is_empty() && self.all.redis.send(commands, PATIENCE).await.is_err() {
                return;
            }
        }
    }
}

/// Whether the row was still as it was read, and is written.
async fn write_row(db: &Db, user: i64, old: Row, d: &Decision) -> Result<bool, Failed> {
    let now = iso(unix_ms() as i64);
    let (status, picked) = (d.row.status.name(), d.row.picked.name());
    let (old_status, old_picked) = (old.status.name(), old.picked.name());
    let params: Params<'_> = &[
        (&status, Type::TEXT),
        (&picked, Type::TEXT),
        (&d.row.automatic, Type::BOOL),
        (&d.stamp, Type::BOOL),
        (&now, Type::TEXT),
        (&user, Type::INT8),
        (&old_status, Type::TEXT),
        (&old_picked, Type::TEXT),
        (&old.automatic, Type::BOOL),
    ];
    Ok(!db.rows(&WRITE, params).await?.is_empty())
}

fn row(status: &str, picked: &str, automatic: bool) -> Option<Row> {
    Some(Row { status: Status::parse(status)?, picked: Status::parse(picked)?, automatic })
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::common::{Common, ToShard};
    use crate::config::Config;
    use crate::guilds::Guilds;
    use tokio::sync::mpsc::{UnboundedReceiver, unbounded_channel};
    use tokio::task::LocalSet;
    use tokio::time::timeout;
    use zk_core::{db, redis};

    /// A shard with the test database, after these rows are in it, and without
    /// Redis.
    pub async fn shard(rows: &'static str) -> Option<(Rc<Shard>, Events)> {
        Some(shard_with(&db::for_tests()?, &[rows]).await)
    }

    async fn shard_with(config: &db::Config, first: &[&'static str]) -> (Rc<Shard>, Events) {
        let database = Db::start(config, 3);
        for sql in first {
            database.rows(&Query { name: "test rows", sql }, &[]).await.unwrap();
        }
        let set = |name: &str| match name {
            "DATABASE_URL" | "REDIS_URL" => Some("not used".into()),
            "JWT_SECRET" => Some("0123456789abcdef0123456789abcdef".into()),
            _ => None,
        };
        let cache = redis::Redis::start(redis::Address::parse("redis://127.0.0.1:1").unwrap());
        let (guilds, config) = (Guilds::start(database.clone(), Arc::default()), Config::read(set).unwrap());
        let all = Common::new(config, Default::default(), String::new(), database, cache, guilds, Arc::default(), 9);
        let (inbox, events) = unbounded_channel();
        all.set_shards(vec![inbox]);
        (Shard::new(0, Arc::new(all)), Events(events))
    }

    /// What the shard tells everyone.
    pub struct Events(UnboundedReceiver<ToShard>);

    impl Events {
        /// Waits for one with this in it.
        pub async fn bring(&mut self, text: &str) {
            let find = async {
                while let Some(what) = self.0.recv().await {
                    if matches!(what, ToShard::Event(e) if &*e.name == text || e.data().is_some_and(|d| d.contains(text))) {
                        return;
                    }
                }
            };
            timeout(Duration::from_secs(5), find).await.expect(text);
        }
    }

    #[tokio::test]
    async fn others_hear_of_a_leaver_though_writing_it_seemed_to_fail() {
        let rows = "INSERT INTO users (id, email, username, display_name, password_hash, status) \
                    VALUES (101, '101', '101', '', '', 'offline') ON CONFLICT (id) DO UPDATE SET status = 'offline'";
        let Some((shard, mut events)) = shard(rows).await else { return };
        let someone = shard.people.of(101);
        someone.told.set(Some((Status::Online, Status::Online)));
        someone.unsure.set(true); // as after an error
        shard.forget_if_idle(101, &someone);
        let beat = async {
            shard.beat_for(&[101]).await;
            events.bring(r#"{"user_id":"101","status":"offline"}"#).await;
        };
        LocalSet::new().run_until(beat).await;
    }

    /// As 45 seconds after the line to this server was cut.
    #[tokio::test]
    async fn many_who_leave_at_once_hold_nobody_up() {
        let Some(mut config) = db::for_tests() else { return };
        config.options("-c search_path=zk_test_crowd,public");
        let slow = "CREATE VIEW users AS SELECT id, 'online' status, 'online' chosen_status, false chosen_status_auto \
                    FROM generate_series(1::int8, 1) id WHERE pg_sleep(0.01) IS NOT NULL";
        let first = ["DROP SCHEMA IF EXISTS zk_test_crowd CASCADE", "CREATE SCHEMA zk_test_crowd", slow];
        let (shard, _) = shard_with(&config, &first).await;
        let someone_else = async {
            (1..=3000).for_each(|user| shard.recompute(user));
            tokio::time::sleep(Duration::from_millis(50)).await;
            let question = Query { name: "else", sql: "SELECT 1" };
            timeout(Duration::from_secs(5), shard.all.db.rows(&question, &[])).await.expect("an answer").unwrap();
        };
        LocalSet::new().run_until(someone_else).await;
    }
}
