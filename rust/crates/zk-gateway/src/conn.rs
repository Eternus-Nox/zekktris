//! One client's socket.
//!
//! Whoever has something for a client puts it in the connection's queue. The
//! queues are written out together at the end of a round ([`Flushing`]), so a
//! burst of events costs one system call per client and not one per event. A
//! socket that takes no more is left to its own task until it does; one that
//! is hopelessly behind is cut, and its client starts over.

use crate::frame::SharedFrame;
use crate::hub::{Gone, Link, SessionId};
use crate::limits::Budget;
use crate::outbox::{Flushed, Kind, Outbox};
use zk_core::time::ticks_ms;
use crate::ws::{Opcode, close_frame, frame};
use std::cell::{Cell, RefCell};
use std::net::{IpAddr, Shutdown};
use std::rc::Rc;
use tokio::net::TcpStream;
use tokio::sync::Notify;

/// A client this far behind (and its READY, which may be megabytes on a slow
/// line) isn't reading any more.
const TOO_FAR_BEHIND: usize = 4 * 1024 * 1024;
/// Written at once instead of at the end of the round.
const PLENTY: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    /// HELLO is out; who it is comes next.
    Waiting,
    /// Finding out whether they may.
    Signing,
    Live,
    /// A close was sent. Nothing the client says counts any more, but for its
    /// own close.
    Closing,
    /// To be dropped.
    Over,
}

/// What happens once everything queued is written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Then {
    GoOn,
    /// Say so on the line as well, and wait for the client to hang up.
    HangUp,
    Drop,
}

struct Socket {
    phase: Phase,
    out: Outbox,
    then: Then,
    /// The system takes no more for now.
    full: bool,
    /// In one of the two lists of [`Flushing`].
    listed: bool,
    listed_soon: bool,
    ready_len: usize,
    budget: Budget,
    /// Last heartbeat, or when it opened.
    heard_ms: u64,
    /// IDENTIFY is due by then. The clock stands still while one is handled.
    sign_in_by: u64,
    signing_since: u64,
    closing_since: u64,
}

pub struct Conn {
    stream: TcpStream,
    pub from: IpAddr,
    /// May be an old app that sets Away by itself (by its User-Agent).
    pub may_set_away: bool,
    pub session: Cell<Option<SessionId>>,
    /// Someone tried to resume a session on it before.
    pub tried_to_resume: Cell<bool>,
    pub opened_ms: u64,
    /// Tells its task that there is more to do than read.
    pub wake: Notify,
    flushing: Rc<Flushing>,
    s: RefCell<Socket>,
}

/// Connections with something to write.
#[derive(Default)]
pub struct Flushing {
    now: RefCell<Vec<Rc<Conn>>>,
    /// Changes of status, which can wait a moment for others to join them.
    soon: RefCell<Vec<Rc<Conn>>>,
}

impl Flushing {
    pub fn now(&self) {
        Self::write(&self.now);
    }
    pub fn soon(&self) {
        Self::write(&self.soon);
    }
    fn write(list: &RefCell<Vec<Rc<Conn>>>) {
        let mut due = list.take();
        for conn in due.drain(..) {
            conn.flush();
        }
        // Keep the room for the next round, if nothing was listed meanwhile.
        if list.borrow().is_empty() && due.capacity() <= 4096 {
            list.replace(due);
        }
    }
}

impl Conn {
    /// It has until `sign_in_by` to say who it is.
    pub fn new(
        stream: TcpStream,
        from: IpAddr,
        may_set_away: bool,
        flushing: Rc<Flushing>,
        opened_ms: u64,
        sign_in_by: u64,
    ) -> Rc<Conn> {
        let now = ticks_ms();
        Rc::new(Conn {
            stream,
            from,
            may_set_away,
            session: Cell::new(None),
            tried_to_resume: Cell::new(false),
            opened_ms,
            wake: Notify::new(),
            flushing,
            s: RefCell::new(Socket {
                phase: Phase::Waiting,
                out: Outbox::default(),
                then: Then::GoOn,
                full: false,
                listed: false,
                listed_soon: false,
                ready_len: 0,
                budget: Budget::new(now),
                heard_ms: now,
                sign_in_by,
                signing_since: 0,
                closing_since: 0,
            }),
        })
    }

    pub fn stream(&self) -> &TcpStream {
        &self.stream
    }

    /// The socket, for another thread to serve. `None` while somebody else
    /// still holds the connection.
    pub fn into_stream(self: Rc<Self>) -> Option<TcpStream> {
        Rc::try_unwrap(self).ok().map(|c| c.stream)
    }

    pub fn phase(&self) -> Phase {
        self.s.borrow().phase
    }

    /// When it has to have said who it is.
    pub fn sign_in_by(&self) -> u64 {
        self.s.borrow().sign_in_by
    }

    pub fn is_full(&self) -> bool {
        self.s.borrow().full
    }

    // ── Signing in ──────────────────────────────────────────────────────────

    pub fn signing(&self) {
        let mut s = self.s.borrow_mut();
        (s.phase, s.signing_since) = (Phase::Signing, ticks_ms());
    }

    /// It has to say again who it is, within what is left of its time.
    pub fn wait_again(&self) {
        let mut s = self.s.borrow_mut();
        s.phase = Phase::Waiting;
        s.sign_in_by += ticks_ms() - s.signing_since;
    }

    pub fn live(&self, session: SessionId, ready_len: usize) {
        let mut s = self.s.borrow_mut();
        (s.phase, s.ready_len) = (Phase::Live, ready_len);
        self.session.set(Some(session));
    }

    // ── What comes in ───────────────────────────────────────────────────────

    /// Whether the client may send this much more now.
    pub fn may_send(&self, bytes: usize) -> bool {
        self.s.borrow_mut().budget.spend(bytes, ticks_ms())
    }

    pub fn heartbeat(self: &Rc<Self>) {
        let mut s = self.s.borrow_mut();
        s.heard_ms = ticks_ms();
        // One that still waits answers this one too.
        if !s.out.has(Kind::Ack) {
            s.out.whole(frame(Opcode::Text, br#"{"op":8}"#), Kind::Ack);
            self.list(&mut s);
        }
    }

    pub fn ping(self: &Rc<Self>, payload: &[u8]) {
        let mut s = self.s.borrow_mut();
        if !s.out.has(Kind::Pong) {
            s.out.whole(frame(Opcode::Pong, payload), Kind::Pong);
            self.list(&mut s);
        }
    }

    // ── What goes out ───────────────────────────────────────────────────────

    /// Text for this client alone, outside the numbered events.
    pub fn say(self: &Rc<Self>, text: &str) {
        let mut s = self.s.borrow_mut();
        s.out.whole(frame(Opcode::Text, text.as_bytes()), Kind::Other);
        self.list(&mut s);
    }

    /// Bytes from before the connection is a WebSocket.
    pub fn say_raw(self: &Rc<Self>, bytes: Vec<u8>) {
        let mut s = self.s.borrow_mut();
        s.out.whole(bytes, Kind::Other);
        self.list(&mut s);
    }

    /// Close it, after what is queued already. The caller has let go of the
    /// session.
    pub fn close(self: &Rc<Self>, code: u16, reason: &str) {
        self.finish(close_frame(code, reason), Then::GoOn);
    }

    /// The client broke the protocol: close without waiting for its answer.
    pub fn close_broken(self: &Rc<Self>, code: u16) {
        self.finish(close_frame(code, ""), Then::HangUp);
    }

    /// The client closes: say its code and reason back, and that was it.
    pub fn answer_close(self: &Rc<Self>, payload: &[u8]) {
        self.finish(frame(Opcode::Close, payload), Then::Drop);
    }

    fn finish(self: &Rc<Self>, close: Vec<u8>, then: Then) {
        let mut s = self.s.borrow_mut();
        if matches!(s.phase, Phase::Closing | Phase::Over) {
            return;
        }
        s.phase = Phase::Closing;
        s.then = then;
        s.closing_since = ticks_ms();
        s.out.whole(close, Kind::Other);
        self.list(&mut s);
        drop(s);
        self.wake.notify_one();
    }

    /// Drop it without another word.
    pub fn cut(&self) {
        self.s.borrow_mut().phase = Phase::Over;
        self.wake.notify_one();
    }

    /// End it for the client too. A sign-in under way may hold on to it for a
    /// while yet.
    pub fn hang_up(&self) {
        let socket = socket2::SockRef::from(&self.stream);
        // Not both at once: if the client has ended its side already, a Mac
        // calls that an error and leaves ours open.
        let _ = socket.shutdown(Shutdown::Write);
        let _ = socket.shutdown(Shutdown::Read);
    }

    fn list(self: &Rc<Self>, s: &mut Socket) {
        if !std::mem::replace(&mut s.listed, true) {
            self.flushing.now.borrow_mut().push(self.clone());
        }
    }

    /// Write what the socket takes.
    pub fn flush(&self) {
        let mut s = self.s.borrow_mut();
        (s.listed, s.listed_soon) = (false, false);
        if !s.full {
            self.write(&mut s);
        }
    }

    /// The socket takes more again.
    pub fn writable(&self) {
        let mut s = self.s.borrow_mut();
        s.full = false;
        self.write(&mut s);
    }

    fn write(&self, s: &mut Socket) {
        if s.phase == Phase::Over {
            return;
        }
        match s.out.flush(|bytes| self.stream.try_write_vectored(bytes)) {
            Ok(Flushed::All) if s.then == Then::Drop => s.phase = Phase::Over,
            Ok(Flushed::All) => {
                if s.then == Then::HangUp {
                    s.then = Then::GoOn;
                    let _ = socket2::SockRef::from(&self.stream).shutdown(Shutdown::Write);
                }
                return;
            }
            Ok(Flushed::Blocked) => s.full = true,
            Err(_) => s.phase = Phase::Over,
        }
        self.wake.notify_one();
    }

    // ── Time ────────────────────────────────────────────────────────────────

    /// Why it has to close by now, if it does. A client sends a heartbeat
    /// every 30 seconds.
    pub fn overdue(&self, now: u64) -> Option<Overdue> {
        let s = self.s.borrow();
        match s.phase {
            Phase::Closing if now >= s.closing_since + 30_000 => Some(Overdue::Cut),
            Phase::Closing | Phase::Over => None,
            Phase::Waiting if now >= s.sign_in_by => Some(Overdue::Close("IDENTIFY not received in time")),
            _ if now > s.heard_ms + 40_000 => Some(Overdue::Close("heartbeat lapsed")),
            _ => None,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Overdue {
    /// With code 4009 and this reason.
    Close(&'static str),
    /// It never answered our close.
    Cut,
}

impl Link for Rc<Conn> {
    fn event(&mut self, event: &SharedFrame, seq: u64, soon: bool) -> Result<(), Gone> {
        let mut s = self.s.borrow_mut();
        if s.phase != Phase::Live {
            return Err(Gone);
        }
        if s.out.waiting() > PLENTY && !s.full {
            self.write(&mut s);
        }
        if s.out.waiting() > TOO_FAR_BEHIND + s.ready_len {
            log!(Warn, "gateway: dropping a socket that stopped reading", buffered = s.out.waiting());
            s.phase = Phase::Over;
            self.wake.notify_one();
            return Err(Gone);
        }
        s.out.event(event.clone(), seq);
        if !soon {
            self.list(&mut s);
        } else if !std::mem::replace(&mut s.listed_soon, true) {
            self.flushing.soon.borrow_mut().push(self.clone());
        }
        Ok(())
    }
}
