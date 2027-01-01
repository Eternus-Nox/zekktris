//! One thread's share of the connections, and everything about the people who
//! are on them.
//!
//! Three kinds of tasks run here, never two at the same instant: one per
//! connection reads what its client sends, one per sign-in finds out who a
//! client is, and one loop delivers events in the order of the bus. Whatever
//! happens without an `await` in between happens in one step for all others;
//! the rules on what a client may see rely on that (signin.rs, refresh.rs).

use crate::bus::{Audience, Body, Event, Signal};
use zk_core::id::Id;
use crate::common::{Common, ToShard};
use crate::conn::{Conn, Flushing, Overdue, Phase};
use crate::http;
use crate::hub::{Hub, Keep, Seat, SessionId};
use crate::limits::{client_ip, limit_key};
use crate::presence::People;
use crate::refresh::Refresh;
use crate::request::{self, Identify, Request, Resume};
use crate::signin::Pending;
use zk_core::status::may_set_away;
use zk_core::time::{ticks_ms, unix_ms};
use zk_core::token::Claims;
use crate::views::View;
use crate::ws::{Decoder, Incoming, Then};
use ahash::AHashMap;
use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::net::SocketAddr;
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::Ordering::Relaxed;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio::task::spawn_local;
use tokio::time::{MissedTickBehavior, interval, timeout};

/// The longest message a client may send.
const LONGEST_MESSAGE: usize = 64 * 1024;
/// A client says who it is within this time.
const SIGN_IN_MS: u64 = 15_000;
/// A request is all there within this time.
const REQUEST: Duration = Duration::from_secs(10);
/// How long changes of status are remembered for clients that come back: they
/// were gone for 50 seconds before we noticed, and have another 60.
const REMEMBER_STATUS_MS: u64 = 3 * 60_000;
/// Messages handled before what they caused is written out.
const ROUND: usize = 256;
/// One person's open connections, and sessions waiting for their client.
const MOST_LIVE: usize = 50;
const MOST_GHOSTS: usize = 10;

pub const INVALID_SESSION: &str = r#"{"op":6,"d":{"resumable":false}}"#;
const HELLO: &str = r#"{"op":7,"d":{"heartbeat_interval":30000}}"#;

/// A client says who it is, to start a session or to go on with one.
pub enum SignIn {
    New(Identify),
    Back(Resume),
}

/// A connection on its way to the shard its user lives on.
pub struct Moving {
    stream: std::net::TcpStream,
    from: std::net::IpAddr,
    may_set_away: bool,
    tried_to_resume: bool,
    opened_ms: u64,
    sign_in_by: u64,
    /// Holds what the client sent behind its request.
    frames: Decoder,
    who: Claims,
    ask: SignIn,
}

/// What follows from a client's frame.
enum Next {
    Then(Then),
    Move(usize, Claims, SignIn),
}

/// Someone's status changed, as everyone was told.
pub struct StatusChange {
    pub number: u64,
    pub user: i64,
    pub at_ms: u64,
    pub event: Arc<Event>,
}

/// When someone last joined or left voice, by server or DM, counted while
/// people are signing in. The list of who is in voice that a client gets must
/// not be older than the first event it gets, or an iPhone finds the person
/// who has just picked up missing, and hangs up on them.
#[derive(Default)]
pub struct Calls {
    count: Cell<u64>,
    last: RefCell<AHashMap<i64, u64>>,
    /// The last one for a single person.
    last_personal: Cell<u64>,
}

impl Calls {
    fn note(&self, audience: &Audience) {
        let number = self.count.get() + 1;
        self.count.set(number);
        let place = match audience {
            Audience::Guild { guild_id } | Audience::Channel { guild_id: Some(guild_id), .. } => guild_id.0,
            Audience::Channel { channel_id, guild_id: None, .. } => channel_id.0,
            _ => return self.last_personal.set(number),
        };
        self.last.borrow_mut().insert(place, number);
    }

    pub fn so_far(&self) -> u64 {
        self.count.get()
    }

    /// Whether there was one in any of these places after the first `before`.
    pub fn since(&self, before: u64, mut places: impl Iterator<Item = i64>) -> bool {
        let last = self.last.borrow();
        self.last_personal.get() > before || places.any(|p| last.get(&p).is_some_and(|n| *n > before))
    }

    /// Nobody is signing in any more.
    pub fn forget(&self) {
        self.last.borrow_mut().clear();
    }
}

pub struct Shard {
    pub index: usize,
    pub all: Arc<Common>,
    pub hub: RefCell<Hub<Rc<Conn>>>,
    pub people: People,
    pub flushing: Rc<Flushing>,
    /// Sign-ins under way, by person.
    pub signing: RefCell<AHashMap<i64, Vec<Rc<Pending>>>>,
    pub refreshes: RefCell<AHashMap<i64, Rc<Refresh>>>,
    /// Changes of status, newest last.
    pub statuses: RefCell<VecDeque<StatusChange>>,
    statuses_seen: Cell<u64>,
    pub calls: Calls,
    /// Every open socket, signed in or not, by where it is in memory.
    conns: RefCell<AHashMap<*const Conn, Rc<Conn>>>,
    /// Sessions with a change of activity that waits for its turn.
    pub waiting_activity: RefCell<Vec<SessionId>>,
    /// What is read from a socket passes through here.
    buf: RefCell<Box<[u8]>>,
    pub started_ms: u64,
}

impl Shard {
    pub fn new(index: usize, all: Arc<Common>) -> Rc<Shard> {
        Rc::new(Shard {
            index,
            all,
            hub: RefCell::default(),
            people: People::default(),
            flushing: Rc::default(),
            signing: RefCell::default(),
            refreshes: RefCell::default(),
            statuses: RefCell::default(),
            statuses_seen: Cell::new(0),
            calls: Calls::default(),
            conns: RefCell::default(),
            waiting_activity: RefCell::default(),
            buf: RefCell::new(vec![0; 64 * 1024].into()),
            started_ms: ticks_ms(),
        })
    }

    // ── The loop ────────────────────────────────────────────────────────────

    /// Deliver, in order, until told to stop.
    pub async fn run(self: Rc<Self>, mut inbox: mpsc::UnboundedReceiver<ToShard>) {
        let mut tick = interval(Duration::from_millis(250));
        tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut ticks = 0u64;
        loop {
            tokio::select! {
                biased;
                _ = tick.tick() => {
                    ticks += 1;
                    self.flushing.soon();
                    self.apply_waiting_activity();
                    if ticks.is_multiple_of(4) {
                        self.sweep(ticks / 4);
                    }
                }
                Some(first) = inbox.recv() => {
                    let mut next = Some(first);
                    for _ in 0..ROUND {
                        let Some(what) = next else { break };
                        if self.handle(what).await {
                            self.flushing.now();
                            return;
                        }
                        next = inbox.try_recv().ok();
                    }
                    // The last one of a full round.
                    if let Some(what) = next && self.handle(what).await {
                        self.flushing.now();
                        return;
                    }
                }
            }
            self.flushing.now();
        }
    }

    /// Whether that was the last thing to do.
    async fn handle(self: &Rc<Self>, what: ToShard) -> bool {
        match what {
            ToShard::Bus(number, body) => match &*body {
                Body::Event(event) if &*event.name == "PRESENCE_UPDATE" => self.status_from_elsewhere(event),
                Body::Event(event) => self.deliver(event),
                Body::Signal(signal) => self.signal(number, signal).await,
                Body::Unknown => {}
            },
            ToShard::Event(event) => {
                if &*event.name == "PRESENCE_UPDATE" {
                    self.remember_status(&event);
                }
                self.deliver(&event);
            }
            ToShard::Move(moving) => self.adopt(*moving),
            ToShard::Gap(number) => {
                spawn_local(self.clone().repair(number));
            }
            ToShard::Sweep(people) => {
                spawn_local(self.clone().sweep_statuses(people));
            }
            ToShard::Recheck(people) => self.recheck_later(&people),
            ToShard::InVoice(people) => self.were_in_voice(&people),
            ToShard::CheckSignIns => {
                let shard = self.clone();
                spawn_local(async move { shard.check_sign_ins().await });
            }
            ToShard::Stop => {
                self.stop().await;
                return true;
            }
        }
        false
    }

    fn deliver(self: &Rc<Self>, event: &Event) {
        if &*event.name == "VOICE_STATE_UPDATE" && !self.signing.borrow().is_empty() {
            self.calls.note(&event.audience);
        }
        self.hub.borrow_mut().deliver(event, ticks_ms());
        self.end_lost();
    }

    /// Sockets that failed while something was sent to them.
    pub fn end_lost(self: &Rc<Self>) {
        let lost = self.hub.borrow_mut().take_lost();
        for (id, conn) in lost {
            conn.session.set(None);
            self.left(id);
        }
    }

    fn remember_status(&self, event: &Arc<Event>) {
        let Some(user) = event.subject() else { return };
        let number = self.statuses_seen.get() + 1;
        self.statuses_seen.set(number);
        let at_ms = ticks_ms();
        let mut all = self.statuses.borrow_mut();
        while all.front().is_some_and(|c| c.at_ms + REMEMBER_STATUS_MS < at_ms) {
            all.pop_front();
        }
        all.push_back(StatusChange { number, user, at_ms, event: event.clone() });
    }

    /// The number of the last change of status.
    pub fn last_status(&self) -> u64 {
        self.statuses_seen.get()
    }

    // ── Signals ─────────────────────────────────────────────────────────────

    async fn signal(self: &Rc<Self>, number: u64, signal: &Signal) {
        self.keep_for_sign_ins(number, signal);
        match signal {
            Signal::GuildAdd { user, guild, channels } => {
                // A later message says that they are gone. If everyone waited
                // for each of them, someone who joins and leaves without end
                // would hold the others up more and more.
                if self.all.guilds.has_left_since(*guild, *user, number) {
                    return;
                }
                // The API read this list before it sent the signal. If who
                // sees what changed at about the same time, or they left, the
                // list may be from before that.
                let doubtful = self.all.guilds.is_doubtful(*guild, *user);
                let needs = if doubtful { number } else { 0 };
                let seat = Seat { view: View::new(channels.clone()), read_at: number - 1, needs };
                self.hub.borrow_mut().guild_add(*user, *guild, &seat);
                if doubtful {
                    self.catch_up(*guild).await;
                }
            }
            Signal::GuildRemove { user, guild } => self.hub.borrow_mut().guild_remove(*user, *guild),
            Signal::GuildDrop { guild } => self.hub.borrow_mut().guild_drop(*guild),
            Signal::DmAdd { users, channel } => self.hub.borrow_mut().dm_add(users, *channel),
            Signal::DmRemove { user, channel } => self.hub.borrow_mut().dm_remove(*user, *channel),
            Signal::Viewability { guild, user } => {
                self.hub.borrow_mut().mark(*guild, *user, number);
                self.catch_up(*guild).await;
            }
            Signal::ForceDisconnect { user } => {
                self.close_devices(*user, |_| true, 4004, "account disabled");
            }
            Signal::SessionDisconnect { user, session } => {
                // A closed browser tab whose socket is still open. (Not one that
                // is signing in: a page that is loaded again says this too, and
                // its new self may be the one that waits.)
                if self.close_devices(*user, |sign_in| sign_in == *session, 1000, "page hide beacon") == 0
                    && self.all.shard_of(*user) == self.index
                {
                    self.recompute(*user);
                }
            }
            Signal::DmDelivery { message, channel, author, recipient } => {
                let connected = self.hub.borrow().sessions_of(*recipient).any(|(_, s)| s.link.is_some());
                if connected {
                    spawn_local(self.clone().dm_arrived(*message, *channel, *author, *recipient));
                }
            }
            Signal::Tick { .. } => {}
        }
    }

    /// Close a person's connections opened by some sign-in. How many.
    pub fn close_devices(self: &Rc<Self>, user: i64, opened_by: impl Fn(i64) -> bool, code: u16, why: &str) -> usize {
        let open: Vec<Rc<Conn>> = self
            .hub
            .borrow()
            .sessions_of(user)
            .filter(|(_, s)| opened_by(s.sign_in))
            .filter_map(|(_, s)| s.link.clone())
            .collect();
        for conn in &open {
            self.close(conn, code, why);
        }
        open.len()
    }

    // ── Sockets ─────────────────────────────────────────────────────────────

    pub async fn accept(self: Rc<Self>, listener: tokio::net::TcpListener) {
        loop {
            match listener.accept().await {
                Ok((stream, peer)) => _ = spawn_local(self.clone().welcome(stream, peer)),
                // Out of files, most likely. Asking again at once won't help.
                Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
            }
        }
    }

    /// Serve a connection that was just accepted, from its first byte.
    pub async fn welcome(self: Rc<Self>, stream: TcpStream, peer: SocketAddr) {
        self.all.counters.connections.fetch_add(1, Relaxed);
        let open = Open(self.all.clone());
        let _ = stream.set_nodelay(true);
        let mut head = Vec::new();
        let request = match timeout(REQUEST, self.read_request(&stream, &mut head)).await {
            Ok(Some(request)) => request,
            Ok(None) | Err(_) => return, // gone, refused, or too slow
        };
        if !request.upgrade || request.path != "/gateway" {
            let answer = self.all.health.respond(&request, &self.all);
            return write_and_close(stream, answer).await;
        }
        let full = self.all.counters.connections.load(Relaxed) > self.all.most_connections as i64;
        if full || !self.all.health.is_running() {
            // Not all of them again at the same moment.
            let wait = (5 + ticks_ms() % 26).to_string();
            return write_and_close(stream, http::answer(503, &[("Retry-After", &wait)], "")).await;
        }
        let trust = self.all.config.trust_proxy;
        let from = client_ip(trust, peer.ip(), request.real_ip.as_deref(), request.forwarded_for.as_deref());
        let limit = self.all.config.connects_per_ip;
        if let Err(seconds) = self.all.within(limit, "gateway-connect-ip", &limit_key(from)).await {
            // Everyone behind one address of our own: the proxy doesn't say
            // whom it speaks for.
            if from.is_ipv4() && matches!(from, std::net::IpAddr::V4(v4) if v4.is_private()) {
                log!(Warn, "gateway: a private address reached the connect limit; check TRUST_PROXY and X-Real-IP");
            }
            let wait = seconds.to_string();
            return write_and_close(stream, http::answer(429, &[("Retry-After", &wait)], "")).await;
        }
        let opened = match request.accept() {
            Ok(opened) => opened,
            Err(refusal) => return write_and_close(stream, refusal).await,
        };
        let away = may_set_away(request.user_agent.as_deref());
        let now = ticks_ms();
        let conn = Conn::new(stream, from, away, self.flushing.clone(), now, now + SIGN_IN_MS);
        // Early in the program's life the kernel's buffer is empty, so these
        // go out in one packet.
        conn.say_raw(opened);
        conn.say(HELLO);
        let mut early = head.split_off(request.len);
        drop((head, request));
        self.conns.borrow_mut().insert(Rc::as_ptr(&conn), conn.clone());
        self.serve(conn, Decoder::new(LONGEST_MESSAGE), &mut early, None).await;
        drop(open);
    }

    async fn read_request(&self, stream: &TcpStream, head: &mut Vec<u8>) -> Option<http::Request> {
        loop {
            stream.readable().await.ok()?;
            let read = {
                let mut buf = self.buf.borrow_mut();
                let read = stream.try_read(&mut buf[..http::LONGEST]);
                if let Ok(n) = read {
                    head.extend_from_slice(&buf[..n]);
                }
                read
            };
            match read {
                Ok(0) => return None,
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => continue,
                Err(_) => return None,
            }
            match http::parse(head) {
                Ok(Some(request)) => return Some(request),
                Ok(None) => {}
                Err(refusal) => {
                    let _ = stream.try_write(&refusal);
                    return None;
                }
            }
        }
    }

    /// Read from a socket, and write to it when it was full, until it is over.
    async fn serve(self: Rc<Self>, conn: Rc<Conn>, mut frames: Decoder, early: &mut [u8], ask: Option<(Claims, SignIn)>) {
        if let Some((who, ask)) = ask {
            self.start_sign_in(&conn, who, ask);
        }
        let mut moving = self.take_in(&conn, &mut frames, early);
        while moving.is_none() {
            self.flushing.now();
            if conn.phase() == Phase::Over {
                break;
            }
            let ready = tokio::select! {
                r = conn.stream().readable() => r.map(|()| Ready::Read),
                r = conn.stream().writable(), if conn.is_full() => r.map(|()| Ready::Write),
                () = conn.wake.notified() => Ok(Ready::Look),
            };
            match ready {
                Ok(Ready::Read) => moving = self.read(&conn, &mut frames),
                Ok(Ready::Write) => conn.writable(),
                Ok(Ready::Look) => {}
                Err(_) => conn.cut(),
            }
        }
        self.flushing.now();
        self.let_go(&conn);
        self.conns.borrow_mut().remove(&Rc::as_ptr(&conn));
        if moving.is_none() {
            conn.hang_up();
        }
        if let Some((to, who, ask)) = moving {
            let (from, may_set_away, tried_to_resume) = (conn.from, conn.may_set_away, conn.tried_to_resume.get());
            let (opened_ms, sign_in_by) = (conn.opened_ms, conn.sign_in_by());
            let stream = conn.into_stream().and_then(|s| s.into_std().ok());
            let Some(stream) = stream else {
                return log!(Error, "gateway: a connection could not change threads");
            };
            let moving = Moving { stream, from, may_set_away, tried_to_resume, opened_ms, sign_in_by, frames, who, ask };
            self.all.counters.connections.fetch_add(1, Relaxed); // until it is adopted
            self.all.to_shard(to, ToShard::Move(Box::new(moving)));
        }
    }

    /// Go on with a connection another shard has started.
    fn adopt(self: &Rc<Self>, m: Moving) {
        let open = Open(self.all.clone());
        let Ok(stream) = TcpStream::from_std(m.stream) else {
            return;
        };
        let conn = Conn::new(stream, m.from, m.may_set_away, self.flushing.clone(), m.opened_ms, m.sign_in_by);
        conn.tried_to_resume.set(m.tried_to_resume);
        self.conns.borrow_mut().insert(Rc::as_ptr(&conn), conn.clone());
        let shard = self.clone();
        spawn_local(async move {
            shard.serve(conn, m.frames, &mut [], Some((m.who, m.ask))).await;
            drop(open);
        });
    }

    fn read(self: &Rc<Self>, conn: &Rc<Conn>, frames: &mut Decoder) -> Option<(usize, Claims, SignIn)> {
        let mut buf = self.buf.borrow_mut();
        // A client that sends without end lets others have their turn.
        for _ in 0..4 {
            match conn.stream().try_read(&mut buf) {
                Ok(0) => conn.cut(),
                Ok(n) => {
                    let moving = self.take_in(conn, frames, &mut buf[..n]);
                    if moving.is_some() {
                        return moving;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                Err(_) => conn.cut(),
            }
            if conn.phase() == Phase::Over {
                break;
            }
        }
        None
    }

    fn take_in(self: &Rc<Self>, conn: &Rc<Conn>, frames: &mut Decoder, data: &mut [u8]) -> Option<(usize, Claims, SignIn)> {
        let mut moving = None;
        let taken = frames.feed(data, |incoming| match self.frame(conn, incoming) {
            Next::Then(then) => then,
            Next::Move(to, who, ask) => {
                moving = Some((to, who, ask));
                Then::Pause
            }
        });
        if let Err(broken) = taken {
            self.let_go(conn);
            conn.close_broken(broken.close_code());
        }
        moving
    }

    fn frame(self: &Rc<Self>, conn: &Rc<Conn>, incoming: Incoming<'_>) -> Next {
        if conn.phase() == Phase::Closing {
            // Nothing counts any more but the answer to our close.
            let answered = matches!(incoming, Incoming::Close(_));
            if answered {
                conn.flush(); // it may have sent its own first
                conn.cut();
            }
            return Next::Then(if answered { Then::Stop } else { Then::GoOn });
        }
        let bytes = match incoming {
            Incoming::Message { data, .. } | Incoming::Ping(data) | Incoming::Pong(data) => data.len(),
            Incoming::Fragment(bytes) => bytes,
            Incoming::Close(payload) => {
                self.let_go(conn);
                conn.answer_close(payload);
                return Next::Then(Then::Stop);
            }
        };
        if !conn.may_send(bytes) {
            log!(Warn, "gateway: closing a socket over its frame budget", userId = self.user_on(conn));
            self.close(conn, 4008, "rate limited");
            return Next::Then(Then::GoOn);
        }
        match incoming {
            Incoming::Ping(payload) => conn.ping(payload),
            Incoming::Message { data, .. } => return self.message(conn, data),
            _ => {}
        }
        Next::Then(Then::GoOn)
    }

    fn user_on(&self, conn: &Conn) -> Option<Id> {
        self.hub.borrow().get(conn.session.get()?).map(|s| Id(s.user))
    }

    fn message(self: &Rc<Self>, conn: &Rc<Conn>, data: &[u8]) -> Next {
        const GO_ON: Next = Next::Then(Then::GoOn);
        match request::parse(data) {
            Err(why) => self.close(conn, 4000, &why),
            Ok(Request::Heartbeat { seen }) => {
                conn.heartbeat();
                if let Some((id, seen)) = conn.session.get().zip(seen) {
                    let last_status = self.last_status();
                    if let Some(s) = self.hub.borrow_mut().get_mut(id) {
                        s.has_seen(seen, last_status);
                    }
                }
            }
            Ok(Request::Activity(activity)) => {
                if let Some((id, activity)) = conn.session.get().zip(activity) {
                    self.activity(id, activity);
                }
            }
            Ok(Request::Identify(ask)) => return self.sign_in(conn, SignIn::New(ask)),
            Ok(Request::Resume(ask)) => {
                if conn.phase() != Phase::Waiting {
                    self.close(conn, 4005, "already authenticated");
                    return GO_ON;
                }
                conn.tried_to_resume.set(true);
                match ask {
                    Some(ask) => return self.sign_in(conn, SignIn::Back(ask)),
                    None => conn.say(INVALID_SESSION), // it may still IDENTIFY
                }
            }
        }
        GO_ON
    }

    fn sign_in(self: &Rc<Self>, conn: &Rc<Conn>, ask: SignIn) -> Next {
        const GO_ON: Next = Next::Then(Then::GoOn);
        if conn.phase() != Phase::Waiting {
            self.close(conn, 4005, "already authenticated");
            return GO_ON;
        }
        let token = match &ask {
            SignIn::New(i) => i.token.as_deref(),
            SignIn::Back(r) => Some(r.token.as_str()),
        };
        let Some(token) = token else {
            self.refuse(conn, "missing token");
            return GO_ON;
        };
        let Some(who) = self.all.verifier.verify(token, unix_ms()) else {
            self.refuse(conn, "invalid token");
            return GO_ON;
        };
        let home = self.all.shard_of(who.user);
        if home != self.index {
            return Next::Move(home, who, ask);
        }
        self.start_sign_in(conn, who, ask);
        GO_ON
    }

    fn start_sign_in(self: &Rc<Self>, conn: &Rc<Conn>, who: Claims, ask: SignIn) {
        conn.signing();
        spawn_local(self.clone().finish_sign_in(conn.clone(), who, ask));
    }

    /// The client is not who it says, or may not connect. The web app stops
    /// for good when an IDENTIFY is answered like this, so it is never the
    /// answer to a failure of ours.
    pub fn refuse(self: &Rc<Self>, conn: &Rc<Conn>, why: &str) {
        self.all.counters.refused.fetch_add(1, Relaxed);
        conn.say(INVALID_SESSION);
        self.close(conn, 4004, why);
    }

    /// Close a connection. Its session waits for the client to come back.
    pub fn close(self: &Rc<Self>, conn: &Rc<Conn>, code: u16, why: &str) {
        self.let_go(conn);
        conn.close(code, why);
    }

    /// The session of a connection that is ending, if it has one, goes on
    /// without it.
    fn let_go(self: &Rc<Self>, conn: &Rc<Conn>) {
        if let Some(id) = conn.session.take() {
            if let Some(s) = self.hub.borrow_mut().get_mut(id) {
                s.link = None;
            }
            self.left(id);
        }
    }

    /// A session has lost its socket.
    fn left(self: &Rc<Self>, id: SessionId) {
        let (user, device, others) = {
            let mut hub = self.hub.borrow_mut();
            let Some(s) = hub.get_mut(id) else { return };
            s.left_ms = ticks_ms();
            let (user, device) = (s.user, s.device);
            let mut ghosts: Vec<(u64, SessionId)> =
                hub.sessions_of(user).filter(|(_, s)| s.link.is_none()).map(|(id, s)| (s.left_ms, id)).collect();
            if ghosts.len() > MOST_GHOSTS {
                ghosts.sort_unstable();
                hub.remove(ghosts[0].1);
            }
            let others = hub.sessions_of(user).any(|(_, s)| s.link.is_some());
            (user, device, others)
        };
        self.device_left(user, device, others);
    }

    /// A session has a socket: count its person's others.
    pub fn trim_devices(self: &Rc<Self>, user: i64) {
        let open: Vec<(SessionId, Rc<Conn>)> =
            self.hub.borrow().sessions_of(user).filter_map(|(id, s)| Some((id, s.link.clone()?))).collect();
        if open.len() > MOST_LIVE {
            log!(Warn, "gateway: too many connections of one person", userId = Id(user), open = open.len());
            // In the order they were opened.
            self.close(&open[0].1, 4008, "too many connections");
        }
    }

    // ── Time ────────────────────────────────────────────────────────────────

    /// Once a second.
    fn sweep(self: &Rc<Self>, second: u64) {
        let now = ticks_ms();
        let overdue: Vec<(Rc<Conn>, Overdue)> =
            self.conns.borrow().values().filter_map(|c| Some((c.clone(), c.overdue(now)?))).collect();
        for (conn, why) in overdue {
            match why {
                Overdue::Close(reason) => self.close(&conn, 4009, reason),
                Overdue::Cut => conn.cut(),
            }
        }
        let window = self.all.timing.resume_window_ms;
        let over: Vec<SessionId> = {
            let hub = self.hub.borrow();
            let is_over = |s: &crate::hub::Session<Rc<Conn>>| s.link.is_none() && s.left_ms + window <= now;
            hub.all().filter(|(_, s)| is_over(s)).map(|(id, _)| id).collect()
        };
        for id in over {
            let Some(s) = self.hub.borrow_mut().remove(id) else { continue };
            if s.device.is_legacy() {
                // It may have been the last old app that kept an automatic
                // Away standing.
                self.recompute(s.user);
            }
        }
        if second.is_multiple_of(10) {
            self.hub.borrow_mut().all_mut().for_each(|(_, s)| s.prune(now));
        }
        self.people_sweep(now);
        self.count();
    }

    /// For the metrics: what this shard has changed since it last looked.
    fn count(&self) {
        let sent = std::mem::take(&mut self.hub.borrow_mut().sent);
        self.all.counters.frames_out.fetch_add(sent, Relaxed);
        let hub = self.hub.borrow();
        let (mut live, mut ghosts, mut users) = (0, 0, 0);
        for (id, s) in hub.all() {
            if s.link.is_some() {
                live += 1;
                let first = hub.sessions_of(s.user).find(|(_, s)| s.link.is_some());
                users += i64::from(first.is_some_and(|(f, _)| f == id));
            } else {
                ghosts += 1;
            }
        }
        let c = &self.all.counters;
        for (counter, now, before) in [
            (&c.signed_in, live, &self.people.counted.live),
            (&c.ghosts, ghosts, &self.people.counted.ghosts),
            (&c.users, users, &self.people.counted.users),
        ] {
            counter.fetch_add(now - before.replace(now), Relaxed);
        }
    }

    // ── The end ─────────────────────────────────────────────────────────────

    /// Tell everyone to come back in a moment, and wait until they have heard.
    ///
    /// By now everyone else has seen that we are stopping, and works out no
    /// status any more. Sign-ins end first: one that got through while we
    /// write down who was here would count as connected for good.
    async fn stop(self: &Rc<Self>) {
        let not_in: Vec<Rc<Conn>> = {
            let conns = self.conns.borrow();
            conns.values().filter(|c| matches!(c.phase(), Phase::Waiting | Phase::Signing)).cloned().collect()
        };
        not_in.iter().for_each(|c| c.close(1001, "server shutting down"));
        self.flushing.now();
        self.hand_over_people().await;
        let conns: Vec<Rc<Conn>> = self.conns.borrow().values().cloned().collect();
        for conn in &conns {
            conn.session.set(None); // nobody is told that they left
            conn.close(1001, "server shutting down");
        }
        self.flushing.now();
        let until = ticks_ms() + 5_000;
        while ticks_ms() < until && conns.iter().any(|c| c.phase() != Phase::Over) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// A numbered event for one session alone.
    pub fn tell(self: &Rc<Self>, id: SessionId, name: &str, data: &str, keep: Keep) {
        let now = ticks_ms();
        let frame = crate::frame::Shared::dispatch(name, data, now);
        self.hub.borrow_mut().tell(id, &frame, keep, now);
        self.end_lost();
    }
}

enum Ready {
    Read,
    Write,
    Look,
}

/// Counts a connection for as long as it is open.
struct Open(Arc<Common>);
impl Drop for Open {
    fn drop(&mut self) {
        self.0.counters.connections.fetch_sub(1, Relaxed);
    }
}

/// An answer to something that isn't a WebSocket: write it, and wait a moment
/// for the client to hang up first, or it may lose the answer.
async fn write_and_close(stream: TcpStream, answer: Vec<u8>) {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    let mut stream = stream;
    let _ = timeout(Duration::from_secs(5), async {
        stream.write_all(&answer).await.ok()?;
        stream.shutdown().await.ok()?;
        let mut rest = [0u8; 256];
        while stream.read(&mut rest).await.ok()? > 0 {}
        Some(())
    })
    .await;
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use zk_core::status::{Activity, Said};
    use crate::config::Config;
    use crate::guilds::Guilds;
    use crate::health::Step;
    use crate::hub::{Device, Session, Snapshot};
    use std::net::Ipv4Addr;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpListener;
    use tokio::task::LocalSet;
    use zk_core::{db, redis};

    /// One that reaches neither Postgres nor Redis.
    pub fn shard() -> Rc<Shard> {
        let set = |name: &str| {
            let value = match name {
                "DATABASE_URL" => "postgres://nobody@127.0.0.1:1/none",
                "REDIS_URL" => "redis://127.0.0.1:1",
                "JWT_SECRET" => "0123456789abcdef0123456789abcdef",
                "GATEWAY_IDENTIFIES_PER_MINUTE_PER_USER" => "0",
                _ => return None,
            };
            Some(value.to_owned())
        };
        let config = Config::read(set).unwrap();
        let database = db::Db::start(&db::address(&config.database_url, "tests").unwrap(), 1);
        let cache = redis::Redis::start(redis::Address::parse(&config.redis_url).unwrap());
        let guilds = Guilds::start(database.clone(), Arc::default());
        let timing = Default::default();
        let all = Common::new(config, timing, String::new(), database, cache, guilds, Arc::default(), 9);
        all.health.at(Step::Running);
        Shard::new(0, Arc::new(all))
    }

    const REQUEST: &[u8] = b"GET /gateway HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\
        Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n";
    const CLOSE: &[u8] = &[0x88, 0x82, 0, 0, 0, 0, 0x03, 0xe8];

    /// The frame of a message of more than 125 bytes.
    fn text(message: &str) -> Vec<u8> {
        let [.., high, low] = message.len().to_be_bytes();
        [&[0x81, 0xfe, high, low, 0, 0, 0, 0], message.as_bytes()].concat()
    }

    /// All a client is told that connects and sends these, one after the other.
    async fn answers_to(sent: &[&[u8]]) -> String {
        let told = async {
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
            let mut client = TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
            let (stream, peer) = listener.accept().await.unwrap();
            spawn_local(shard().welcome(stream, peer));
            for bytes in [REQUEST].iter().chain(sent) {
                client.write_all(bytes).await.unwrap();
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            let mut told = Vec::new();
            let end = timeout(Duration::from_secs(5), client.read_to_end(&mut told)).await;
            end.expect("the connection ends").unwrap();
            String::from_utf8_lossy(&told).into_owned()
        };
        LocalSet::new().run_until(told).await
    }

    #[tokio::test]
    async fn a_refusal_arrives_though_the_client_closes_too() {
        let told = answers_to(&[&[&text(&" ".repeat(200)), CLOSE].concat()]).await;
        assert!(told.ends_with("malformed frame"), "{told}");
    }

    /// Someone who joins and leaves without end: nobody waits for the joins
    /// that are over by the time they are looked at.
    #[tokio::test]
    async fn a_join_that_is_over_holds_nobody_up() {
        let joins = async {
            let shard = shard();
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
            let stream = TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
            let conn = Conn::new(stream, Ipv4Addr::LOCALHOST.into(), false, Rc::default(), 0, u64::MAX);
            let said = Said::new(Activity::InUse);
            let device = Device { said, reports: true, may_set_away: false, phone: false, ios: false };
            let session = Session::new(5, 1, "one".into(), conn, device, Snapshot::default());
            shard.hub.borrow_mut().add(session);
            shard.all.guilds.left(1, 5, 7);
            // Without a database, looking at what they see takes long.
            let holds_up = async |number| {
                let join = Signal::GuildAdd { user: 5, guild: 1, channels: vec![10] };
                timeout(Duration::from_millis(100), shard.signal(number, &join)).await.is_err()
            };
            assert!(!holds_up(6).await);
            assert!(holds_up(8).await);
        };
        LocalSet::new().run_until(joins).await;
    }

    /// A sign-in waits ten seconds for a database that is away. Its client
    /// doesn't have to.
    #[tokio::test]
    async fn a_closed_connection_ends_at_once() {
        let token = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIiwic2lkIjoiMSIsImlzcyI6Inpla2t0cmlzIiwiYXVkIjoiemVra3RyaXMtd2ViIiwiZXhwIjo0MTAyNDQ0ODAwfQ.\
                     uB3izlPdjoSn3j-wkovykMbEpmmeIEOdlRG2h-DLvZ8";
        let identify = format!(r#"{{"op":2,"d":{{"token":"{token}"}}}}"#);
        let told = answers_to(&[&text(&identify), CLOSE]).await;
        assert!(told.contains(HELLO) && !told.contains("\"op\":6"), "{told}");
    }
}
