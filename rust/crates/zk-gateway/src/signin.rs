//! Finding out who a client is, and what it may see.
//!
//! That takes several questions to the database, and the world goes on
//! meanwhile. Someone can be banned, kicked or lose a channel after the
//! question and before the connection is listed among those that get events,
//! where the signal about it finds nobody. So a sign-in is registered under
//! its person as soon as the token names them, signals are kept for it from the
//! first question on, and what they change is applied before anything is sent.
//! The Node gateway missed those signals.

use crate::bus::Signal;
use zk_core::id::Id;
use crate::common::Comes;
use crate::conn::{Conn, Phase};
use zk_core::db::Failed;
use crate::frame::Shared;
use crate::hub::{Device, Keep, Seat, Session, SessionId, Snapshot};
use crate::person::{self, Person, Refusal};
use zk_core::random;
use zk_core::redis::Commands;
use zk_core::status::{Activity, Said};
use crate::request::{Identify, Resume};
use crate::shard::{INVALID_SESSION, Shard, SignIn, StatusChange};
use zk_core::time::{ticks_ms, unix_ms};
use zk_core::token::Claims;
use crate::views::View;
use ahash::AHashMap;
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::atomic::Ordering::Relaxed;
use std::time::Duration;
use tokio::sync::Mutex;
use tokio::task::spawn_local;

/// People the API should check for new achievements.
const ACHIEVEMENTS: &str = "zekktris:gateway:achievements";
/// Changes of status an app may have missed between loading its lists and
/// being connected.
const JUST_BEFORE_MS: u64 = 10_000;
/// Rounds of reading views, or who is in voice, again. After that the refresh
/// of the server finishes the job.
const ROUNDS: usize = 3;

/// A sign-in under way, and what was signalled about its person since.
pub struct Pending {
    who: Claims,
    /// Its first question has been asked. What was signalled before shows in
    /// the answers.
    begun: Cell<bool>,
    kept: RefCell<Vec<(u64, Signal)>>,
    /// Messages were missed: what was read may be old.
    gap: Cell<bool>,
    /// Shared by all of its person.
    one_by_one: Rc<Mutex<()>>,
}

impl Pending {
    /// If messages were missed, what was kept is not all there was: everything
    /// has to be read from here on. That someone was cut off still counts.
    fn start_over(&self) -> bool {
        let missed = self.gap.take();
        if missed {
            self.kept.borrow_mut().retain(|(_, s)| matches!(s, Signal::ForceDisconnect { .. }));
        }
        missed
    }
}

/// Takes a sign-in off the list again, however it ends.
struct Registered {
    shard: Rc<Shard>,
    pending: Rc<Pending>,
}

impl Drop for Registered {
    fn drop(&mut self) {
        let mut all = self.shard.signing.borrow_mut();
        let user = self.pending.who.user;
        if let Some(list) = all.get_mut(&user) {
            list.retain(|p| !Rc::ptr_eq(p, &self.pending));
            if list.is_empty() {
                all.remove(&user);
            }
        }
        if all.is_empty() {
            self.shard.calls.forget();
        }
    }
}

/// Why a sign-in came to nothing.
enum End {
    /// It is the client's fault: it may not connect.
    Refused(Refusal),
    /// Too many tries.
    Limited,
    /// Signed out while signing in.
    Disconnected,
    /// It can't go on with that session, but may start a new one.
    NoSession,
    Failed(Failed),
    /// The client has left.
    Gone,
}

impl From<Failed> for End {
    fn from(f: Failed) -> End {
        End::Failed(f)
    }
}

/// How a snapshot stands after what was signalled meanwhile.
enum Standing {
    Current,
    /// These servers have to be read again.
    Behind(Vec<i64>),
    /// Everything has.
    Missed,
    Disconnected,
}

impl Shard {
    /// Keep a signal for the sign-ins it concerns.
    pub fn keep_for_sign_ins(&self, number: u64, signal: &Signal) {
        let signing = self.signing.borrow();
        if signing.is_empty() {
            return;
        }
        let cut_off = matches!(signal, Signal::ForceDisconnect { .. });
        let keep = |user: &i64| {
            for p in signing.get(user).into_iter().flatten().filter(|p| p.begun.get() || cut_off) {
                p.kept.borrow_mut().push((number, signal.clone()));
            }
        };
        match signal {
            Signal::GuildAdd { user, .. }
            | Signal::GuildRemove { user, .. }
            | Signal::DmRemove { user, .. }
            | Signal::Viewability { user: Some(user), .. }
            | Signal::ForceDisconnect { user } => keep(user),
            Signal::DmAdd { users, .. } => users.iter().for_each(keep),
            Signal::GuildDrop { .. } => signing.keys().for_each(keep),
            // Remembered for everyone in one place: Guilds::last_change.
            Signal::Viewability { user: None, .. } => {}
            Signal::SessionDisconnect { .. } | Signal::DmDelivery { .. } | Signal::Tick { .. } => {}
        }
    }

    /// Messages were missed: whatever is being read now may be old.
    pub fn sign_ins_start_over(&self) {
        self.signing.borrow().values().flatten().for_each(|p| p.gap.set(true));
    }

    fn register(self: &Rc<Self>, who: Claims) -> Registered {
        let mut signing = self.signing.borrow_mut();
        let theirs = signing.entry(who.user).or_default();
        let one_by_one = theirs.first().map_or_else(Rc::default, |p| p.one_by_one.clone());
        let pending = Rc::new(Pending {
            who,
            begun: Cell::new(false),
            kept: RefCell::default(),
            gap: Cell::new(false),
            one_by_one,
        });
        theirs.push(pending.clone());
        Registered { shard: self.clone(), pending }
    }

    pub async fn finish_sign_in(self: Rc<Self>, conn: Rc<Conn>, who: Claims, ask: SignIn) {
        let c = &self.all.counters;
        let ended = match &ask {
            SignIn::New(ask) => self.identify(&conn, who, ask).await,
            SignIn::Back(ask) => self.resume(&conn, who, ask).await,
        };
        if conn.phase() == Phase::Signing {
            match ended {
                Ok(()) | Err(End::Gone) => {}
                Err(End::Refused(why)) => self.refuse(&conn, why),
                Err(End::Disconnected) => self.close(&conn, 4004, "account disabled"),
                Err(End::Limited) => {
                    c.limited.fetch_add(1, Relaxed);
                    self.close(&conn, 4008, "rate limited");
                }
                Err(End::NoSession) => {
                    // First free to be asked again: the client does so at once.
                    conn.wait_again();
                    conn.say(INVALID_SESSION);
                }
                Err(End::Failed(why)) => {
                    c.failed.fetch_add(1, Relaxed);
                    log!(Warn, "gateway: client frame handling failed", userId = Id(who.user), err = why.to_string());
                    self.close(&conn, 4000, "internal error");
                }
            }
        }
        self.flushing.now();
    }

    /// Nobody can use up someone else's tries: the token is checked before.
    async fn limit_sign_ins(&self, user: i64) -> Result<(), End> {
        let limit = self.all.config.identifies_per_user;
        self.all.within(limit, "gateway-identify-user", &user.to_string()).await.map_err(|_| End::Limited)
    }

    // ── A new session ───────────────────────────────────────────────────────

    async fn identify(self: &Rc<Self>, conn: &Rc<Conn>, who: Claims, ask: &Identify) -> Result<(), End> {
        let still_there = || if conn.phase() == Phase::Signing { Ok(()) } else { Err(End::Gone) };
        self.limit_sign_ins(who.user).await?;
        let registered = self.register(who);
        let pending = &registered.pending;
        self.all.counters.waiting.fetch_add(1, Relaxed);
        // An account in thousands of channels takes long to load. Sixty of
        // those at once would leave nobody else a turn.
        let alone = pending.one_by_one.lock().await;
        let comes = if conn.tried_to_resume.get() { Comes::Back } else { Comes::New };
        let turn = self.all.gate.turn(comes).await;
        self.all.counters.waiting.fetch_sub(1, Relaxed);
        still_there()?;

        let (mut person, mut snapshot) = self.read_person(pending).await?.map_err(End::Refused)?;
        // Not once we are stopping: this would undo what was left behind.
        still_there()?;
        let device = Device {
            said: Said::new(ask.activity.unwrap_or(Activity::InUse)),
            reports: ask.activity.is_some(),
            may_set_away: conn.may_set_away,
            phone: matches!(ask.device.as_deref(), Some("ios" | "android")),
            ios: ask.device.as_deref() == Some("ios"),
        };
        let mut arrival = self.device_arriving(who.user, device).await;
        for round in 0.. {
            // Last, and never from memory: someone in a call whose iPhone finds
            // them missing from this list hangs up.
            let guilds: Vec<i64> = snapshot.guilds.keys().copied().collect();
            let dms: Vec<i64> = snapshot.dms.iter().copied().collect();
            let calls = self.calls.so_far();
            let voice = person::voice(&self.all.db, &guilds, &dms).await?;
            still_there()?;
            match self.bring_up_to_date(pending, &mut snapshot) {
                Standing::Disconnected => return Err(End::Disconnected),
                Standing::Missed => {
                    (person, snapshot) = self.read_person(pending).await?.map_err(End::Refused)?;
                    continue;
                }
                Standing::Behind(guilds) if round < ROUNDS => {
                    let roles_read_at = self.all.position.now();
                    person.guilds = person::memberships(&self.all.db, who.user).await?;
                    self.read_seats(&person, &guilds, roles_read_at, &mut snapshot).await?;
                    continue;
                }
                _ => {}
            }
            if round < ROUNDS && self.calls.since(calls, guilds.into_iter().chain(dms)) {
                continue; // somebody picked up or left while the list was read
            }
            // One step from here to the end of READY: nothing can happen
            // between what the client is told and its first event.
            let name = random::text(21);
            let ready = self.ready(&name, &person, &snapshot, &voice, device.ios);
            let behind: Vec<i64> = snapshot.guilds.iter().filter(|(_, s)| s.is_behind()).map(|(g, _)| *g).collect();
            let id = self.begin_session(conn, who, name.into(), device, snapshot, &ready);
            arrival.done = true;
            for guild in behind {
                spawn_local(self.clone().catch_up_later(guild));
            }
            self.all.counters.ready.fetch_add(1, Relaxed);
            log!(Debug, "gateway: identified", userId = Id(who.user));
            self.after_ready(id, conn, &person);
            break;
        }
        drop((arrival, turn, alone));
        Ok(())
    }

    /// Load a session again that has missed messages, and tell its client to
    /// do the same with its lists.
    pub async fn load_again(self: &Rc<Self>, id: SessionId, who: Claims) -> Result<(), Failed> {
        let registered = self.register(who);
        let Ok((mut person, mut snapshot)) = self.read_person(&registered.pending).await? else {
            self.close_devices(who.user, |sign_in| sign_in == who.sign_in, 4004, "account disabled");
            return Ok(());
        };
        for round in 0.. {
            let guilds: Vec<i64> = snapshot.guilds.keys().copied().collect();
            let dms: Vec<i64> = snapshot.dms.iter().copied().collect();
            let calls = self.calls.so_far();
            let voice = person::voice(&self.all.db, &guilds, &dms).await?;
            match self.bring_up_to_date(&registered.pending, &mut snapshot) {
                Standing::Missed => return Ok(()), // the repair that follows does this again
                Standing::Behind(guilds) if round < ROUNDS => {
                    let roles_read_at = self.all.position.now();
                    person.guilds = person::memberships(&self.all.db, who.user).await?;
                    self.read_seats(&person, &guilds, roles_read_at, &mut snapshot).await?;
                    continue;
                }
                // A sign-out meanwhile has closed the connection already.
                _ => {}
            }
            if round < ROUNDS && self.calls.since(calls, guilds.into_iter().chain(dms)) {
                continue;
            }
            let (name, on_ios) = {
                let hub = self.hub.borrow();
                let ours = |s: &&Session<Rc<Conn>>| s.user == who.user && s.sign_in == who.sign_in && s.link.is_some();
                let Some(s) = hub.get(id).filter(ours) else { return Ok(()) };
                (s.name.clone(), s.device.ios)
            };
            let ready = self.ready(&name, &person, &snapshot, &voice, on_ios);
            let behind: Vec<i64> = snapshot.guilds.iter().filter(|(_, s)| s.is_behind()).map(|(g, _)| *g).collect();
            self.hub.borrow_mut().replace_snapshot(id, snapshot);
            self.tell(id, "READY", &ready, Keep::Restart);
            for guild in behind {
                spawn_local(self.clone().catch_up_later(guild));
            }
            self.flushing.now();
            self.recompute(who.user);
            // What was missed may have been about messages for them.
            let shard = self.clone();
            spawn_local(async move { shard.dms_arrived_after_resume(who.user).await });
            return Ok(());
        }
        Ok(())
    }

    fn ready(&self, name: &str, person: &Person, snapshot: &Snapshot, voice: &[person::Voice], on_ios: bool) -> String {
        let sees = |guild: i64, channel: i64| snapshot.guilds.get(&guild).is_some_and(|s| s.view.holds(channel));
        // Whoever joins a server gets a marker for each channel in it.
        let read_states = person.read_states.iter().filter(|r| r.guild.is_none_or(|guild| sees(guild, r.channel)));
        let voice = voice.iter().filter(|v| match v.guild {
            Some(guild) => sees(guild, v.channel),
            None => snapshot.dms.contains(&v.channel),
        });
        let guilds = snapshot.guilds.keys().copied();
        person::ready(name, person, guilds, snapshot.dms.iter().copied(), read_states, voice, on_ios)
    }

    fn begin_session(
        self: &Rc<Self>,
        conn: &Rc<Conn>,
        who: Claims,
        name: Box<str>,
        device: Device,
        snapshot: Snapshot,
        ready: &str,
    ) -> SessionId {
        let now = ticks_ms();
        let frame = Shared::dispatch("READY", ready, now);
        let mut session = Session::new(who.user, who.sign_in, name, conn.clone(), device, snapshot);
        session.status_seen = self.last_status();
        let id = self.hub.borrow_mut().add(session);
        conn.live(id, frame.message_len(1));
        self.hub.borrow_mut().tell(id, &frame, Keep::Restart, now);
        id
    }

    fn after_ready(self: &Rc<Self>, id: SessionId, conn: &Conn, person: &Person) {
        // Written out first: the rest takes its time.
        self.flushing.now();
        let user = person.account.id;
        let tried_to_resume = conn.tried_to_resume.get();
        let (new_legacy_session, on_ios) = {
            let hub = self.hub.borrow();
            let Some(s) = hub.get(id).filter(|s| s.user == user) else { return };
            // An old app that only reconnects has tried to resume first.
            (s.device.is_legacy() && !tried_to_resume, s.device.ios)
        };
        self.device_arrived(id, user, new_legacy_session);
        self.trim_devices(user);
        // It loads its lists when it opens the connection, and may have waited
        // long since.
        let since = conn.opened_ms.saturating_sub(JUST_BEFORE_MS);
        self.tell_missed_statuses(id, |c| c.at_ms >= since);
        let friends = if on_ios { person.friends.clone() } else { Vec::new() };
        let receipts = person.account.dm_read_receipts_enabled;
        let shard = self.clone();
        spawn_local(async move {
            let user_text = user.to_string();
            let check = Commands::one(&["SADD", ACHIEVEMENTS, &user_text]).and(&["PEXPIRE", ACHIEVEMENTS, "3600000"]);
            drop(shard.all.redis.send(check, Duration::ZERO));
            // iPhones load their friends again only when that page opens.
            shard.tell_friends_statuses(id, user, &friends).await;
            shard.dms_arrived(user, receipts).await;
            shard.flushing.now();
        });
    }

    /// Who someone is, and what they may see.
    async fn read_person(&self, pending: &Pending) -> Result<Result<(Person, Snapshot), Refusal>, Failed> {
        pending.begun.set(true);
        pending.start_over();
        let roles_read_at = self.all.position.now();
        let person = match person::load(&self.all.db, pending.who, unix_ms() as i64).await? {
            Ok(person) => person,
            Err(why) => return Ok(Err(why)),
        };
        let mut snapshot = Snapshot { guilds: AHashMap::new(), dms: person.dms.iter().copied().collect() };
        let guilds: Vec<i64> = person.guilds.iter().map(|(guild, _)| *guild).collect();
        self.read_seats(&person, &guilds, roles_read_at, &mut snapshot).await?;
        Ok(Ok((person, snapshot)))
    }

    /// Read the person's views of these servers. One they have left meanwhile
    /// goes.
    async fn read_seats(
        &self,
        person: &Person,
        guilds: &[i64],
        roles_read_at: u64,
        snapshot: &mut Snapshot,
    ) -> Result<(), Failed> {
        let roles: AHashMap<i64, &[i64]> = person.guilds.iter().map(|(g, roles)| (*g, roles.as_slice())).collect();
        let mut read = self.all.guilds.get(guilds).await?;
        // A role that was made after the server was read: read it once more.
        let unknown: Vec<i64> = guilds
            .iter()
            .filter(|g| {
                let held = roles.get(*g).copied().unwrap_or_default();
                read[*g].guild.as_ref().is_some_and(|guild| !guild.lock().expect("never poisoned").knows(held))
            })
            .copied()
            .collect();
        if !unknown.is_empty() {
            self.all.guilds.forget(&unknown);
            read.extend(self.all.guilds.get(&unknown).await?);
        }
        for guild in guilds {
            let Some(held) = roles.get(guild) else {
                snapshot.guilds.remove(guild);
                continue;
            };
            let r = &read[guild];
            let view = match &r.guild {
                Some(guild) => guild.lock().expect("never poisoned").view(person.account.id, held),
                None => View::new(Vec::new()),
            };
            snapshot.guilds.insert(*guild, Seat { view, read_at: r.as_of.min(roles_read_at), needs: 0 });
        }
        Ok(())
    }

    /// Apply what was signalled since the snapshot was read.
    fn bring_up_to_date(&self, pending: &Pending, snapshot: &mut Snapshot) -> Standing {
        if pending.start_over() {
            return Standing::Missed;
        }
        for (number, signal) in pending.kept.take() {
            match signal {
                Signal::ForceDisconnect { .. } => return Standing::Disconnected,
                Signal::GuildAdd { user, guild, channels } => {
                    snapshot.guilds.entry(guild).or_insert_with(|| {
                        let needs = if self.all.guilds.is_doubtful(guild, user) { number } else { 0 };
                        Seat { view: View::new(channels), read_at: number - 1, needs }
                    });
                }
                Signal::GuildRemove { guild, .. } | Signal::GuildDrop { guild } => _ = snapshot.guilds.remove(&guild),
                Signal::DmAdd { channel, .. } => _ = snapshot.dms.insert(channel),
                Signal::DmRemove { channel, .. } => _ = snapshot.dms.remove(&channel),
                Signal::Viewability { guild, .. } => {
                    if let Some(seat) = snapshot.guilds.get_mut(&guild) {
                        seat.needs = seat.needs.max(number);
                    }
                }
                _ => {}
            }
        }
        for (guild, seat) in &mut snapshot.guilds {
            seat.needs = seat.needs.max(self.all.guilds.last_change(*guild, 5 * 60_000));
        }
        let behind: Vec<i64> = snapshot.guilds.iter().filter(|(_, s)| s.is_behind()).map(|(g, _)| *g).collect();
        if behind.is_empty() { Standing::Current } else { Standing::Behind(behind) }
    }

    // ── Back to a session ───────────────────────────────────────────────────

    async fn resume(self: &Rc<Self>, conn: &Rc<Conn>, who: Claims, ask: &Resume) -> Result<(), End> {
        let find = || self.hub.borrow().find(who.user, &ask.session);
        self.limit_sign_ins(who.user).await?;
        // After a restart nobody's session is here. The client signs in anew
        // in a moment, and is checked then.
        if find().is_none() {
            return Err(End::NoSession);
        }
        let registered = self.register(who);
        person::may_return(&self.all.db, who, unix_ms() as i64).await?.map_err(End::Refused)?;
        if conn.phase() != Phase::Signing {
            return Err(End::Gone);
        }
        // One step from here on.
        let cut_off = |(_, s): &(u64, Signal)| matches!(s, Signal::ForceDisconnect { .. });
        if registered.pending.kept.borrow().iter().any(cut_off) {
            return Err(End::Disconnected);
        }
        // Looked for again: a minute may have passed, and it with it.
        let id = find().ok_or(End::NoSession)?;
        conn.live(id, 0);
        let taken = self.hub.borrow_mut().take_over(id, conn.clone(), ask.seen);
        let Some((replayed, before)) = taken else {
            conn.session.set(None);
            conn.signing();
            // The client has thrown the session away; so do we, unless another
            // connection still uses it.
            let is_ghost = self.hub.borrow().get(id).is_some_and(|s| s.link.is_none());
            if is_ghost {
                self.hub.borrow_mut().remove(id);
            }
            return Err(End::NoSession);
        };
        let (status_seen, was) = {
            let mut hub = self.hub.borrow_mut();
            let s = hub.get_mut(id).expect("just taken over");
            let was = s.device;
            s.sign_in = who.sign_in;
            s.device.may_set_away = conn.may_set_away;
            s.device.reports |= ask.activity.is_some();
            s.device.said = Said::new(ask.activity.unwrap_or(was.said.last()));
            (s.status_seen, was)
        };
        if let Some(before) = before {
            before.session.set(None);
            before.close(4000, "resumed on a new connection");
            self.count_on(who.user, was);
        }
        self.end_lost();
        self.tell_missed_statuses(id, |c| c.number > status_seen);
        self.tell(id, "RESUMED", &format!(r#"{{"session_id":"{}"}}"#, ask.session), Keep::No);
        self.flushing.now();
        self.all.counters.resumed.fetch_add(1, Relaxed);
        log!(Debug, "gateway: resumed", userId = Id(who.user), replayed = replayed);
        if conn.phase() == Phase::Live {
            self.device_arrived(id, who.user, false);
            if replayed > 0 {
                let shard = self.clone();
                spawn_local(async move { shard.dms_arrived_after_resume(who.user).await });
            }
        }
        Ok(())
    }

    /// Changes of status aren't kept for a client that is away. Tell it the
    /// latest of everyone who changed since.
    fn tell_missed_statuses(self: &Rc<Self>, id: SessionId, missed: impl Fn(&StatusChange) -> bool) {
        let mut latest = AHashMap::new();
        for change in self.statuses.borrow().iter().rev().take_while(|c| missed(c)) {
            latest.entry(change.user).or_insert_with(|| change.event.clone());
        }
        let now = ticks_ms();
        for event in latest.values() {
            self.hub.borrow_mut().tell_status(id, event, now);
        }
        self.end_lost();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shard::tests::shard;
    use std::net::{Ipv4Addr, TcpListener};

    /// Whoever signs in many times at once waits for themselves, and nobody
    /// else does.
    #[tokio::test]
    async fn new_sessions_of_one_person_come_one_by_one() {
        let begin = async {
            let shard = shard();
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
            for user in [1, 1, 1, 2] {
                let stream = tokio::net::TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
                let conn = Conn::new(stream, Ipv4Addr::LOCALHOST.into(), false, Rc::default(), 0, u64::MAX);
                let ask = SignIn::New(Identify { token: None, activity: None, device: None });
                conn.signing();
                spawn_local(shard.clone().finish_sign_in(conn, Claims { user, sign_in: 1 }, ask));
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
            // The database being away, nobody gets any further than their turn.
            assert_eq!(shard.all.counters.waiting.load(Relaxed), 2);
        };
        tokio::task::LocalSet::new().run_until(begin).await;
    }

    /// Someone may join and leave a server without end while many sign-ins of
    /// theirs wait for their turn: that would fill the memory.
    #[tokio::test]
    async fn what_was_signalled_before_the_first_question_is_not_kept() {
        let shard = shard();
        let [waits, begun] = [2, 3].map(|sign_in| shard.register(Claims { user: 1, sign_in }));
        tokio::select! {
            biased;
            _ = shard.read_person(&begun.pending) => panic!("answered without a database"),
            () = std::future::ready(()) => {}
        }
        shard.keep_for_sign_ins(5, &Signal::DmAdd { users: vec![1], channel: 9 });
        shard.keep_for_sign_ins(6, &Signal::ForceDisconnect { user: 1 });
        let kept = |r: &Registered| r.pending.kept.borrow().iter().map(|(number, _)| *number).collect::<Vec<u64>>();
        assert_eq!((kept(&waits), kept(&begun)), (vec![6], vec![5, 6]));
    }

    #[tokio::test]
    async fn after_a_gap_only_being_cut_off_still_counts() {
        let registered = shard().register(Claims { user: 1, sign_in: 2 });
        let pending = &registered.pending;
        let kept = [(3, Signal::DmAdd { users: vec![1], channel: 9 }), (4, Signal::ForceDisconnect { user: 1 })];
        pending.kept.borrow_mut().extend(kept);
        assert!(!pending.start_over() && pending.kept.borrow().len() == 2);
        pending.gap.set(true);
        assert!(pending.start_over() && !pending.start_over());
        assert!(matches!(pending.kept.borrow()[..], [(4, Signal::ForceDisconnect { .. })]));
    }
}
