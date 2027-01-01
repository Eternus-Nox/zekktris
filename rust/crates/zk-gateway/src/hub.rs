//! Who is connected, what they may receive, and handing it to them.
//!
//! A session is one signed-in connection. It outlives its socket by a minute:
//! until then it goes on collecting what the client misses (a *ghost*), and a
//! client that comes back in time carries on where it was. Everything here
//! treats ghosts like live sessions, membership changes included, or someone
//! removed from a server while their phone was reconnecting would go on
//! reading it.
//!
//! Members of a server who can see the same channels are kept in one group,
//! so an event of a channel looks at a few dozen groups, not at ten thousand
//! people.
//!
//! Nothing here waits or does I/O of its own: a [`Link`] is the socket, and
//! the tests' links write to memory.

use crate::bus::{Audience, Event, OwnStatus};
use crate::frame::{Shared, SharedFrame};
use crate::replay::Replay;
use zk_core::status::{Activity, Said, Tally};
use crate::views::View;
use ahash::{AHashMap, AHashSet};

/// Where a session is in [`Hub::sessions`]. Used again after it is gone.
pub type SessionId = usize;

/// The socket is gone, or too far behind to ever catch up.
#[derive(Debug)]
pub struct Gone;

/// One session's socket.
pub trait Link {
    /// Send an event numbered `seq`. One that may be sent `soon` can wait a
    /// moment for others.
    fn event(&mut self, frame: &SharedFrame, seq: u64, soon: bool) -> Result<(), Gone>;
}

/// A session's place in a server.
#[derive(Debug, Clone)]
pub struct Seat {
    pub view: View,
    /// The view shows every change that was announced up to this message on
    /// the bus.
    pub read_at: u64,
    /// It has to show those up to this one. Until it does, the seat is
    /// *behind*.
    pub needs: u64,
}

impl Seat {
    pub fn is_behind(&self) -> bool {
        self.read_at < self.needs
    }
}

/// What a session was given when it signed in, and signals have changed since.
#[derive(Default)]
pub struct Snapshot {
    pub guilds: AHashMap<i64, Seat>,
    pub dms: AHashSet<i64>,
}

/// What a client told about itself.
#[derive(Debug, Clone, Copy)]
pub struct Device {
    /// What is done with it. One that says nothing counts as in use.
    pub said: Said,
    /// It has said so at least once.
    pub reports: bool,
    /// May be an old app that sets Away by itself.
    pub may_set_away: bool,
    /// One of the phone apps, which keep one status per person and not one
    /// per server.
    pub phone: bool,
    /// The iPhone app. It can't receive long messages.
    pub ios: bool,
}

impl Device {
    pub fn is_legacy(&self) -> bool {
        self.may_set_away && !self.reports
    }

    /// Counts this device, connected.
    pub fn count(&self, all: &mut Tally) {
        all.live += 1;
        match self.said.counts() {
            Activity::InUse => {
                all.in_use += 1;
                all.reported += i64::from(!self.is_legacy());
            }
            Activity::Away => all.away += 1,
            Activity::Absent => {}
        }
        all.legacy += i64::from(self.is_legacy());
    }
}

pub struct Session<L> {
    pub user: i64,
    /// The sign-in (sessions.id) whose token opened it.
    pub sign_in: i64,
    /// What the client calls it when it comes back.
    pub name: Box<str>,
    /// `None` for a ghost.
    pub link: Option<L>,
    /// Since when it is one.
    pub left_ms: u64,
    pub device: Device,
    snapshot: Snapshot,
    /// Messages were missed since the snapshot was read. Nobody may come back
    /// to it.
    stale: bool,
    replay: Replay,
    /// The number of the last event sent.
    seq: u64,
    /// The last delivery that picked this session (see [`Hub::pick`]).
    picked: u64,
    /// The last change of status this phone was told of.
    told: u64,
    /// The last change of status (counted by the shard) that the client is
    /// known to have. Those aren't kept for it, so it is told the later ones
    /// again when it comes back.
    pub status_seen: u64,
}

impl<L> Session<L> {
    pub fn new(user: i64, sign_in: i64, name: Box<str>, link: L, device: Device, snapshot: Snapshot) -> Self {
        Session {
            user,
            sign_in,
            name,
            link: Some(link),
            left_ms: 0,
            device,
            snapshot,
            stale: false,
            replay: Replay::default(),
            seq: 0,
            picked: 0,
            told: 0,
            status_seen: 0,
        }
    }

    pub fn snapshot(&self) -> &Snapshot {
        &self.snapshot
    }

    /// The client has everything up to `seen`, so nobody will ask for it.
    /// `last_status` is the number of the last change of status there was: if
    /// the client is all caught up, it has that too.
    pub fn has_seen(&mut self, seen: u64, last_status: u64) {
        if seen <= self.seq {
            self.replay.forget(seen);
        }
        if seen == self.seq {
            self.status_seen = last_status;
        }
    }

    pub fn prune(&mut self, now_ms: u64) {
        self.replay.prune(now_ms);
    }
}

/// What becomes of an event for a client that loses its connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Keep {
    /// It is sent again.
    Yes,
    /// The client is told the current state instead (a status), or doesn't
    /// need it (RESUMED).
    No,
    /// READY: everything before it is void, and a client that never got it
    /// has to start over.
    Restart,
}

/// Members of one server by what they can see.
type Groups = AHashMap<View, AHashSet<SessionId>>;

pub struct Hub<L> {
    sessions: Vec<Option<Session<L>>>,
    free: Vec<SessionId>,
    by_user: AHashMap<i64, Vec<SessionId>>,
    by_guild: AHashMap<i64, Groups>,
    by_dm: AHashMap<i64, Vec<SessionId>>,
    /// Events written to sockets so far.
    pub sent: u64,
    /// Counts deliveries, to pick a session once in each.
    round: u64,
    picked: Vec<SessionId>,
    /// Set while something goes to this session and nobody else.
    only: Option<SessionId>,
    /// Sessions whose socket failed while something was sent to them.
    lost: Vec<(SessionId, L)>,
}

impl<L> Default for Hub<L> {
    fn default() -> Self {
        Hub {
            sessions: Vec::new(),
            free: Vec::new(),
            by_user: AHashMap::new(),
            by_guild: AHashMap::new(),
            by_dm: AHashMap::new(),
            sent: 0,
            round: 0,
            picked: Vec::new(),
            only: None,
            lost: Vec::new(),
        }
    }
}

impl<L: Link> Hub<L> {
    // ── Sessions ────────────────────────────────────────────────────────────

    pub fn add(&mut self, mut session: Session<L>) -> SessionId {
        let id = self.free.pop().unwrap_or_else(|| {
            self.sessions.push(None);
            self.sessions.len() - 1
        });
        self.by_user.entry(session.user).or_default().push(id);
        for (guild, seat) in &mut session.snapshot.guilds {
            seat.view = join(self.by_guild.entry(*guild).or_default(), &seat.view, id);
        }
        for dm in &session.snapshot.dms {
            self.by_dm.entry(*dm).or_default().push(id);
        }
        self.sessions[id] = Some(session);
        id
    }

    pub fn remove(&mut self, id: SessionId) -> Option<Session<L>> {
        let session = self.sessions.get_mut(id)?.take()?;
        self.free.push(id);
        drop_from(&mut self.by_user, session.user, id);
        for (guild, seat) in &session.snapshot.guilds {
            part(&mut self.by_guild, *guild, &seat.view, id);
        }
        for dm in &session.snapshot.dms {
            drop_from(&mut self.by_dm, *dm, id);
        }
        Some(session)
    }

    /// Give a session another snapshot.
    pub fn replace_snapshot(&mut self, id: SessionId, snapshot: Snapshot) {
        let Some(mut session) = self.remove(id) else {
            return;
        };
        (session.snapshot, session.stale) = (snapshot, false);
        let again = self.add(session);
        debug_assert_eq!(id, again); // the place just freed is used first
    }

    pub fn get(&self, id: SessionId) -> Option<&Session<L>> {
        self.sessions.get(id)?.as_ref()
    }

    pub fn get_mut(&mut self, id: SessionId) -> Option<&mut Session<L>> {
        self.sessions.get_mut(id)?.as_mut()
    }

    pub fn all(&self) -> impl Iterator<Item = (SessionId, &Session<L>)> {
        self.sessions.iter().enumerate().filter_map(|(id, s)| Some((id, s.as_ref()?)))
    }

    pub fn all_mut(&mut self) -> impl Iterator<Item = (SessionId, &mut Session<L>)> {
        self.sessions.iter_mut().enumerate().filter_map(|(id, s)| Some((id, s.as_mut()?)))
    }

    /// Messages were missed, and nobody carries on across the hole: neither
    /// those who are away, nor those who lose their connection before they
    /// have been loaded again.
    pub fn missed(&mut self) {
        let ghosts: Vec<SessionId> = self.all().filter(|(_, s)| s.link.is_none()).map(|(id, _)| id).collect();
        for id in ghosts {
            self.remove(id);
        }
        self.all_mut().for_each(|(_, s)| s.stale = true);
    }

    /// The session of theirs that a client may come back to by this name.
    pub fn find(&self, user: i64, name: &str) -> Option<SessionId> {
        self.sessions_of(user).find(|(_, s)| *s.name == *name && !s.stale).map(|(id, _)| id)
    }

    /// Every session of a person, ghosts included.
    pub fn of_user(&self, user: i64) -> &[SessionId] {
        self.by_user.get(&user).map_or(&[], Vec::as_slice)
    }

    pub fn sessions_of(&self, user: i64) -> impl Iterator<Item = (SessionId, &Session<L>)> {
        self.of_user(user).iter().filter_map(|id| Some((*id, self.get(*id)?)))
    }

    /// How many people have a session here, ghosts included.
    pub fn people(&self) -> impl Iterator<Item = i64> {
        self.by_user.keys().copied()
    }

    /// A person's devices: those connected, and old apps that may be about to
    /// come back.
    pub fn devices(&self, user: i64) -> Tally {
        let mut all = Tally::default();
        for (_, s) in self.sessions_of(user) {
            if s.link.is_some() {
                s.device.count(&mut all);
            } else {
                all.legacy += i64::from(s.device.is_legacy());
            }
        }
        all
    }

    /// Sessions whose socket failed since this was last asked, with it. They
    /// are ghosts now.
    pub fn take_lost(&mut self) -> Vec<(SessionId, L)> {
        std::mem::take(&mut self.lost)
    }

    /// Hand a session to another socket and send that what it has missed
    /// since `seen`. How much that was, and the socket it was taken from, if
    /// that seemed fine. `None` changes nothing: some of it is gone.
    pub fn take_over(&mut self, id: SessionId, link: L, seen: u64) -> Option<(usize, Option<L>)> {
        let session = self.get_mut(id)?;
        let missed: Vec<(u64, SharedFrame)> =
            session.replay.since(seen, session.seq)?.map(|(seq, f)| (seq, f.clone())).collect();
        let before = session.link.replace(link);
        for (seq, frame) in &missed {
            if session.link.as_mut().is_some_and(|l| l.event(frame, *seq, false).is_err()) {
                self.lose(id);
                break;
            }
        }
        Some((missed.len(), before))
    }

    // ── What changes membership ─────────────────────────────────────────────

    /// Someone joined a server. A session that has it already is left alone:
    /// what it holds was read later than this list, or is being read again.
    pub fn guild_add(&mut self, user: i64, guild: i64, seat: &Seat) {
        for id in self.of_user(user).to_vec() {
            let session = self.sessions[id].as_mut().expect("indexed");
            if session.snapshot.guilds.contains_key(&guild) {
                continue;
            }
            let view = join(self.by_guild.entry(guild).or_default(), &seat.view, id);
            session.snapshot.guilds.insert(guild, Seat { view, ..*seat });
        }
    }

    /// Someone left a server, or was removed.
    pub fn guild_remove(&mut self, user: i64, guild: i64) {
        for id in self.of_user(user).to_vec() {
            self.forget_guild(id, guild);
        }
    }

    /// A server is gone.
    pub fn guild_drop(&mut self, guild: i64) {
        for id in self.members(guild) {
            self.forget_guild(id, guild);
        }
    }

    fn members(&self, guild: i64) -> Vec<SessionId> {
        self.by_guild.get(&guild).into_iter().flat_map(|g| g.values().flatten().copied()).collect()
    }

    fn forget_guild(&mut self, id: SessionId, guild: i64) {
        let Some(session) = self.sessions.get_mut(id).and_then(Option::as_mut) else {
            return;
        };
        if let Some(seat) = session.snapshot.guilds.remove(&guild) {
            part(&mut self.by_guild, guild, &seat.view, id);
        }
    }

    pub fn dm_add(&mut self, users: &[i64], channel: i64) {
        for user in users {
            for id in self.of_user(*user).to_vec() {
                let session = self.sessions[id].as_mut().expect("indexed");
                if session.snapshot.dms.insert(channel) {
                    self.by_dm.entry(channel).or_default().push(id);
                }
            }
        }
    }

    pub fn dm_remove(&mut self, user: i64, channel: i64) {
        for id in self.of_user(user).to_vec() {
            let session = self.sessions[id].as_mut().expect("indexed");
            if session.snapshot.dms.remove(&channel) {
                drop_from(&mut self.by_dm, channel, id);
            }
        }
    }

    // ── What changes views ──────────────────────────────────────────────────

    /// Message `number` changed who sees what in a server, for one member or
    /// for all of them.
    pub fn mark(&mut self, guild: i64, user: Option<i64>, number: u64) {
        let named = user.map_or_else(|| self.members(guild), |u| self.of_user(u).to_vec());
        for id in named {
            if let Some(seat) = self.sessions[id].as_mut().and_then(|s| s.snapshot.guilds.get_mut(&guild)) {
                seat.needs = seat.needs.max(number);
            }
        }
    }

    /// People whose view of a server has yet to catch up with a change, each
    /// once.
    pub fn behind(&self, guild: i64) -> Vec<i64> {
        let is_behind = |s: &Session<L>| s.snapshot.guilds.get(&guild).is_some_and(Seat::is_behind);
        let mut users: Vec<i64> =
            self.members(guild).into_iter().filter_map(|id| self.get(id).filter(|s| is_behind(s)).map(|s| s.user)).collect();
        users.sort_unstable();
        users.dedup();
        users
    }

    /// A member's view was read again, and shows every change up to message
    /// `read_at`. `None`: they are no member, and lose their seat. The sessions
    /// it is news to, with what they saw before.
    pub fn see(&mut self, user: i64, guild: i64, view: Option<&View>, read_at: u64) -> Vec<(SessionId, View)> {
        let mut changed = Vec::new();
        for id in self.of_user(user).to_vec() {
            let session = self.sessions[id].as_mut().expect("indexed");
            let Some(seat) = session.snapshot.guilds.get_mut(&guild).filter(|s| s.read_at < read_at) else {
                continue; // left meanwhile, or read later than this
            };
            let Some(view) = view else {
                changed.push((id, seat.view.clone()));
                self.forget_guild(id, guild);
                continue;
            };
            seat.read_at = read_at;
            if seat.view != *view {
                let new = join(self.by_guild.entry(guild).or_default(), view, id);
                let old = std::mem::replace(&mut seat.view, new);
                part(&mut self.by_guild, guild, &old, id);
                changed.push((id, old));
            }
        }
        changed
    }

    // ── Delivery ────────────────────────────────────────────────────────────

    /// Send an event to its audience.
    pub fn deliver(&mut self, event: &Event, now_ms: u64) {
        if let Audience::Presence { .. } = event.audience {
            return self.deliver_status(event, now_ms);
        }
        self.pick(&event.audience);
        if !self.picked.is_empty() {
            let frame = Shared::dispatch_opt(&event.name, event.data(), now_ms);
            self.send_to_picked(&frame, Keep::Yes, false, now_ms);
        }
    }

    /// Send something to one session.
    pub fn tell(&mut self, id: SessionId, frame: &SharedFrame, keep: Keep, now_ms: u64) {
        self.picked.clear();
        self.picked.push(id);
        self.send_to_picked(frame, keep, false, now_ms);
    }

    /// Collect the sessions an audience names in `picked`, each once.
    fn pick(&mut self, audience: &Audience) {
        self.picked.clear();
        match audience {
            Audience::User { user_id } => {
                if let Some(ids) = self.by_user.get(&user_id.0) {
                    self.picked.extend_from_slice(ids);
                }
            }
            Audience::DmRecipient { user_id, channel_id } => {
                let ids = self.by_user.get(&user_id.0).map_or(&[][..], Vec::as_slice);
                for &id in ids {
                    if self.sessions[id].as_ref().is_some_and(|s| s.snapshot.dms.contains(&channel_id.0)) {
                        self.picked.push(id);
                    }
                }
            }
            Audience::Guild { guild_id } => {
                if let Some(groups) = self.by_guild.get(&guild_id.0) {
                    self.picked.extend(groups.values().flatten());
                }
            }
            Audience::Channel { channel_id, guild_id: Some(guild), but_not } => {
                if let Some(groups) = self.by_guild.get(&guild.0) {
                    for (view, group) in groups {
                        if view.holds(channel_id.0) && !but_not.is_some_and(|other| view.holds(other.0)) {
                            self.picked.extend(group);
                        }
                    }
                }
            }
            Audience::Channel { channel_id, guild_id: None, .. } => {
                if let Some(ids) = self.by_dm.get(&channel_id.0) {
                    self.picked.extend_from_slice(ids);
                }
            }
            Audience::Users { user_ids } => {
                self.round += 1;
                for user in user_ids {
                    self.pick_user(user.0);
                }
            }
            Audience::MultiUser { guild_ids, user_ids } => {
                self.round += 1;
                for guild in guild_ids {
                    if let Some(groups) = self.by_guild.get(&guild.0) {
                        for &id in groups.values().flatten() {
                            pick_once(&mut self.sessions, &mut self.picked, self.round, id);
                        }
                    }
                }
                for user in user_ids {
                    self.pick_user(user.0);
                }
            }
            Audience::Presence { .. } => {}
        }
    }

    fn pick_user(&mut self, user: i64) {
        if let Some(ids) = self.by_user.get(&user) {
            for &id in ids {
                pick_once(&mut self.sessions, &mut self.picked, self.round, id);
            }
        }
    }

    fn send_to_picked(&mut self, frame: &SharedFrame, keep: Keep, soon: bool, now_ms: u64) {
        self.sent += self.picked.len() as u64;
        for i in 0..self.picked.len() {
            let id = self.picked[i];
            let Some(session) = self.sessions[id].as_mut() else {
                continue;
            };
            session.seq += 1;
            match keep {
                Keep::Yes => session.replay.push(session.seq, frame.clone(), now_ms),
                Keep::No => {}
                Keep::Restart => session.replay.restart(session.seq),
            }
            if session.link.as_mut().is_some_and(|l| l.event(frame, session.seq, soon).is_err()) {
                self.lose(id);
            }
        }
    }

    fn lose(&mut self, id: SessionId) {
        if let Some(link) = self.get_mut(id).and_then(|s| s.link.take()) {
            self.lost.push((id, link));
        }
    }

    /// Tell one session of a change of status, as far as it concerns it.
    pub fn tell_status(&mut self, id: SessionId, event: &Event, now_ms: u64) {
        self.only = Some(id);
        self.deliver_status(event, now_ms);
        self.only = None;
    }

    /// A change of status. Apps keep a list of members per server, so everyone
    /// gets it once for each server they share with the person, naming the
    /// server, and friends and DM partners once more without one. The phone
    /// apps don't look at the server, so once is enough for them. The payload
    /// is the plain `{"user_id":…,"status":…}`.
    fn deliver_status(&mut self, event: &Event, now_ms: u64) {
        let Audience::Presence { guild_ids, dm_channel_ids, user_ids, own } = &event.audience else {
            return;
        };
        let Some(open) = event.data().and_then(|d| d.trim_end().strip_suffix('}')) else {
            return;
        };
        self.round += 1;
        let change = self.round;
        for guild in guild_ids {
            self.pick(&Audience::Guild { guild_id: *guild });
            self.leave_out(change);
            if !self.picked.is_empty() {
                let frame = Shared::dispatch(&event.name, &format!("{open},\"guild_id\":\"{}\"}}", guild.0), now_ms);
                self.send_to_picked(&frame, Keep::No, true, now_ms);
            }
        }
        self.round += 1;
        self.picked.clear();
        for dm in dm_channel_ids {
            if let Some(ids) = self.by_dm.get(&dm.0) {
                for &id in ids {
                    pick_once(&mut self.sessions, &mut self.picked, self.round, id);
                }
            }
        }
        for user in user_ids {
            self.pick_user(user.0);
        }
        // The person's own devices alone are told what they picked: it says
        // "invisible" where everyone else reads "offline".
        let is_own = |id: &SessionId| {
            let user = self.sessions[*id].as_ref().map(|s| s.user);
            own.as_ref().is_some_and(|o| user == Some(o.user_id.0))
        };
        let (theirs, others): (Vec<_>, Vec<_>) = self.picked.iter().partition(|id| is_own(id));
        self.picked = others;
        self.leave_out(change);
        if !self.picked.is_empty() {
            let frame = Shared::dispatch(&event.name, &format!("{open},\"guild_id\":null}}"), now_ms);
            self.send_to_picked(&frame, Keep::No, true, now_ms);
        }
        if let Some(own) = own.as_ref().filter(|_| !theirs.is_empty()) {
            self.picked = theirs;
            self.picked.retain(|id| self.only.is_none_or(|only| *id == only));
            let frame = Shared::dispatch(&event.name, &own_status(open, own), now_ms);
            self.send_to_picked(&frame, Keep::No, false, now_ms);
        }
    }

    /// Of those picked, drop the phones that were told of this change of
    /// status already, and note that the others are told now.
    fn leave_out(&mut self, change: u64) {
        let (sessions, only) = (&mut self.sessions, self.only);
        self.picked.retain(|id| {
            if only.is_some_and(|only| *id != only) {
                return false;
            }
            let Some(s) = sessions[*id].as_mut().filter(|s| s.device.phone) else {
                return true;
            };
            std::mem::replace(&mut s.told, change) != change
        });
    }
}

/// The payload of a status for the person's own devices; `open` is the plain
/// one without its closing brace.
pub fn own_status(open: &str, own: &OwnStatus) -> String {
    let picked = serde_json::to_string(&own.chosen_status).expect("a string");
    format!("{open},\"guild_id\":null,\"chosen_status\":{picked}}}")
}

/// Put `id` into the group of those who see `view`. The group's own copy of
/// the view, which all of them share.
fn join(groups: &mut Groups, view: &View, id: SessionId) -> View {
    if let Some((shared, _)) = groups.get_key_value(view) {
        let shared = shared.clone();
        groups.get_mut(&shared).expect("just found").insert(id);
        return shared;
    }
    groups.insert(view.clone(), AHashSet::from_iter([id]));
    view.clone()
}

fn part(by_guild: &mut AHashMap<i64, Groups>, guild: i64, view: &View, id: SessionId) {
    let Some(groups) = by_guild.get_mut(&guild) else {
        return;
    };
    if let Some(group) = groups.get_mut(view) {
        group.remove(&id);
        if group.is_empty() {
            groups.remove(view);
        }
    }
    if groups.is_empty() {
        by_guild.remove(&guild);
    }
}

fn pick_once<L>(sessions: &mut [Option<Session<L>>], picked: &mut Vec<SessionId>, round: u64, id: SessionId) {
    if let Some(s) = sessions[id].as_mut()
        && s.picked != round
    {
        s.picked = round;
        picked.push(id);
    }
}

fn drop_from(index: &mut AHashMap<i64, Vec<SessionId>>, key: i64, id: SessionId) {
    if let Some(ids) = index.get_mut(&key) {
        ids.retain(|i| *i != id);
        if ids.is_empty() {
            index.remove(&key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bus::{Body, Signal, parse};
    use zk_core::id::Id;
    use crate::frame::tail;
    use serde_json::Value;
    use std::cell::RefCell;
    use std::collections::BTreeMap;
    use std::rc::Rc;

    /// A socket that writes to memory, and can be made to fail.
    #[derive(Clone, Default)]
    struct Wire(Rc<RefCell<(Vec<String>, bool)>>);
    impl Link for Wire {
        fn event(&mut self, frame: &SharedFrame, seq: u64, _: bool) -> Result<(), Gone> {
            let mut w = self.0.borrow_mut();
            if w.1 {
                return Err(Gone);
            }
            w.0.push(text(frame, seq));
            Ok(())
        }
    }
    fn text(frame: &SharedFrame, seq: u64) -> String {
        let (t, n) = tail(seq);
        String::from_utf8([frame.body(), &t[..n]].concat()).unwrap()
    }

    fn list(v: &Value) -> Vec<i64> {
        v.as_array().unwrap().iter().map(|x| x.as_str().unwrap().parse().unwrap()).collect()
    }

    fn sorted(v: &Value) -> Vec<i64> {
        let mut l = list(v);
        l.sort_unstable();
        l
    }

    fn apply(hub: &mut Hub<Wire>, signal: Signal, closed: &mut BTreeMap<SessionId, &'static str>) {
        match signal {
            Signal::GuildAdd { user, guild, channels } => hub.guild_add(user, guild, &seat(channels)),
            Signal::GuildRemove { user, guild } => hub.guild_remove(user, guild),
            Signal::GuildDrop { guild } => hub.guild_drop(guild),
            Signal::DmAdd { users, channel } => hub.dm_add(&users, channel),
            Signal::DmRemove { user, channel } => hub.dm_remove(user, channel),
            Signal::ForceDisconnect { user } => {
                for id in hub.of_user(user).to_vec() {
                    if hub.get_mut(id).unwrap().link.take().is_some() {
                        closed.insert(id, "4004 account disabled");
                    }
                }
            }
            other => panic!("not in the recordings: {other:?}"),
        }
    }

    fn seat(channels: Vec<i64>) -> Seat {
        Seat { view: View::new(channels), read_at: 0, needs: 0 }
    }
    const DEVICE: Device =
        Device { said: Said::new(Activity::InUse), reports: true, may_set_away: false, phone: false, ios: false };

    /// Every index says what the sessions say, and nothing more.
    fn check(hub: &Hub<Wire>) {
        let mut users: BTreeMap<i64, Vec<SessionId>> = BTreeMap::new();
        let (mut in_guilds, mut in_dms) = (0, 0);
        for (id, s) in hub.all() {
            users.entry(s.user).or_default().push(id);
            for (g, seat) in &s.snapshot.guilds {
                let (shared, group) = hub.by_guild[g].get_key_value(&seat.view).unwrap();
                assert!(group.contains(&id) && shared.is(&seat.view));
                in_guilds += 1;
            }
            for dm in &s.snapshot.dms {
                assert_eq!(hub.by_dm[dm].iter().filter(|i| **i == id).count(), 1);
                in_dms += 1;
            }
        }
        assert_eq!(in_guilds, hub.by_guild.values().flat_map(|g| g.values()).map(|s| s.len()).sum::<usize>());
        assert_eq!(in_dms, hub.by_dm.values().map(Vec::len).sum::<usize>());
        assert!(hub.by_guild.values().all(|g| !g.is_empty() && g.values().all(|s| !s.is_empty())));
        for (user, ids) in users {
            let mut have = hub.by_user[&user].clone();
            have.sort_unstable();
            assert_eq!(have, ids);
        }
    }

    #[test]
    fn delivers_what_the_node_gateway_delivered() {
        let all: Value = serde_json::from_str(include_str!("../tests/vectors/fanout.json")).unwrap();
        let cases = all["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 22);
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let mut hub = Hub::default();
            let mut people = BTreeMap::new();
            for (who, p) in all["population"].as_object().unwrap() {
                let mut guilds: AHashMap<i64, Vec<i64>> = list(&p["guilds"]).into_iter().map(|g| (g, vec![])).collect();
                for pair in p["viewable"].as_array().unwrap() {
                    let pair = list(pair);
                    guilds.get_mut(&pair[1]).unwrap().push(pair[0]);
                }
                let snapshot = Snapshot {
                    guilds: guilds.into_iter().map(|(g, v)| (g, seat(v))).collect(),
                    dms: list(&p["dms"]).into_iter().collect(),
                };
                let wire = Wire::default();
                let user = p["user"].as_str().unwrap().parse().unwrap();
                let id = hub.add(Session::new(user, 0, who.as_str().into(), wire.clone(), DEVICE, snapshot));
                if p["detached"] == true {
                    hub.get_mut(id).unwrap().link = None;
                }
                people.insert(who.clone(), (id, wire));
            }
            check(&hub);
            let mut closed = BTreeMap::new();
            let mut ghost: Vec<String> = Vec::new();
            for raw in case["redis"].as_array().unwrap() {
                let Ok(m) = parse(raw.as_str().unwrap().into()) else {
                    assert_eq!(name, "own echo, malformed, unknown");
                    continue;
                };
                if m.from == "PEER-B" {
                    continue; // our own, sent back to us
                }
                match m.body {
                    Body::Event(event) => {
                        // A ghost's status changes aren't kept: count them here.
                        let g = people["u-ghost"].0;
                        let before = hub.get(g).unwrap().seq;
                        hub.deliver(&event, 1);
                        if &*event.name == "PRESENCE_UPDATE" {
                            ghost.push(format!("{} numbers", hub.get(g).unwrap().seq - before));
                        }
                    }
                    Body::Signal(s) => apply(&mut hub, s, &mut closed),
                    Body::Unknown => {}
                }
                check(&hub);
            }
            for (who, (id, wire)) in &people {
                let want: Vec<&str> = case["frames"]
                    .get(who)
                    .and_then(Value::as_array)
                    .map_or(vec![], |f| f.iter().map(|x| x.as_str().unwrap()).collect());
                let session = hub.get(*id).unwrap();
                if who == "u-ghost" {
                    if ghost.is_empty() {
                        let kept: Vec<String> =
                            session.replay.since(0, session.seq).unwrap().map(|(s, f)| text(f, s)).collect();
                        assert_eq!(kept, want, "{name}: {who}");
                    } else {
                        assert_eq!(session.seq as usize, want.len(), "{name}: {who}");
                        assert_eq!(session.replay.len(), 0);
                    }
                } else {
                    assert_eq!(wire.0.borrow().0, want, "{name}: {who}");
                }
                let code = case["closed"].get(who).and_then(|c| c[0].as_str());
                assert_eq!(closed.get(id).copied(), code, "{name}: {who}");
                let after = &case["after"][who];
                let mut guilds: Vec<i64> = session.snapshot.guilds.keys().copied().collect();
                let mut dms: Vec<i64> = session.snapshot.dms.iter().copied().collect();
                let mut seen: Vec<i64> = session.snapshot.guilds.values().flat_map(|s| s.view.to_vec()).collect();
                for v in [&mut guilds, &mut dms, &mut seen] {
                    v.sort_unstable();
                }
                assert_eq!(
                    (guilds, dms, seen),
                    (sorted(&after["guilds"]), sorted(&after["dms"]), sorted(&after["viewable"])),
                    "{name}: {who}"
                );
            }
        }
    }

    fn person(hub: &mut Hub<Wire>, user: i64, guild: i64, view: &[i64]) -> (SessionId, Wire) {
        let wire = Wire::default();
        let snapshot =
            Snapshot { guilds: AHashMap::from_iter([(guild, seat(view.to_vec()))]), dms: AHashSet::new() };
        (hub.add(Session::new(user, 0, format!("s{user}").into(), wire.clone(), DEVICE, snapshot)), wire)
    }
    fn event(name: &str, audience: Audience) -> Event {
        Event::new(name, audience, "{}".into())
    }
    fn to_guild(guild: i64) -> Audience {
        Audience::Guild { guild_id: Id(guild) }
    }

    #[test]
    fn a_dead_socket_makes_a_ghost_and_stops_nobody_else() {
        let mut hub = Hub::default();
        let (a, wa) = person(&mut hub, 1, 10, &[100]);
        let (b, wb) = person(&mut hub, 2, 10, &[100]);
        wa.0.borrow_mut().1 = true;
        hub.deliver(&event("X", to_guild(10)), 1);
        let lost = hub.take_lost();
        assert!(lost.len() == 1 && lost[0].0 == a && Rc::ptr_eq(&lost[0].1.0, &wa.0));
        hub.deliver(&event("Y", to_guild(10)), 1);
        assert!(hub.take_lost().is_empty());
        assert_eq!(wb.0.borrow().0.len(), 2);
        // The ghost missed nothing.
        let ghost = hub.get(a).unwrap();
        assert!(ghost.link.is_none());
        assert_eq!(ghost.replay.since(0, ghost.seq).unwrap().count(), 2);
        assert_eq!(hub.get(b).unwrap().seq, 2);
    }

    #[test]
    fn another_socket_takes_over_with_what_was_missed() {
        let mut hub = Hub::default();
        let (id, old) = person(&mut hub, 1, 10, &[100]);
        hub.tell(id, &Shared::dispatch("READY", "{}", 0), Keep::Restart, 0);
        for name in ["A", "B", "C"] {
            hub.deliver(&event(name, to_guild(10)), 0);
        }
        let new = Wire::default();
        assert!(hub.take_over(id, new.clone(), 0).is_none()); // never got READY
        assert!(hub.take_over(id, new.clone(), 5).is_none()); // from the future
        assert!(hub.get(id).unwrap().link.as_ref().is_some_and(|l| Rc::ptr_eq(&l.0, &old.0)));
        let (missed, before) = hub.take_over(id, new.clone(), 2).unwrap();
        assert!(missed == 2 && Rc::ptr_eq(&before.unwrap().0, &old.0));
        assert_eq!(new.0.borrow().0, old.0.borrow().0[2..]);
        hub.tell(id, &Shared::dispatch("RESUMED", "{}", 0), Keep::No, 0);
        assert!(new.0.borrow().0[2].ends_with(r#""t":"RESUMED","d":{},"s":5}"#));
        // A client that dies while it is caught up is a ghost again, and the
        // next one gets the same.
        let dead = Wire::default();
        dead.0.borrow_mut().1 = true;
        hub.take_over(id, dead, 2).unwrap();
        assert_eq!(hub.take_lost().len(), 1);
        assert_eq!(hub.take_over(id, Wire::default(), 2).unwrap().0, 2);
        hub.get_mut(id).unwrap().has_seen(3, 0);
        assert!(hub.take_over(id, Wire::default(), 2).is_none());
    }

    #[test]
    fn knows_whose_view_has_to_catch_up() {
        let mut hub = Hub::default();
        let (a, _) = person(&mut hub, 1, 10, &[100]);
        let (b, _) = person(&mut hub, 1, 10, &[100]);
        person(&mut hub, 2, 10, &[100, 101]);
        hub.mark(10, None, 5);
        assert_eq!(hub.behind(10), [1, 2]);
        // Read too early to show message 5: still behind.
        assert!(hub.see(1, 10, Some(&View::new(vec![100])), 4).is_empty());
        assert_eq!(hub.behind(10), [1, 2]);
        let changed = hub.see(1, 10, Some(&View::new(vec![101])), 6);
        assert_eq!(changed.iter().map(|(id, old)| (*id, old.to_vec())).collect::<Vec<_>>(), [(a, vec![100]), (b, vec![100])]);
        assert!(hub.see(2, 10, Some(&View::new(vec![100, 101])), 6).is_empty()); // no news
        assert!(hub.behind(10).is_empty());
        // An older answer that comes late changes nothing.
        assert!(hub.see(1, 10, Some(&View::new(vec![100])), 5).is_empty());
        hub.mark(10, Some(2), 7);
        assert_eq!(hub.behind(10), [2]);
        hub.guild_remove(2, 10);
        assert!(hub.behind(10).is_empty() && hub.see(2, 10, Some(&View::new(vec![1])), 9).is_empty());
        hub.guild_add(2, 10, &Seat { view: View::new(vec![102]), read_at: 7, needs: 8 });
        assert_eq!(hub.behind(10), [2]);
        // The list of a second join is older than what is held.
        hub.guild_add(1, 10, &Seat { view: View::new(vec![102]), read_at: 7, needs: 0 });
        assert_eq!(*hub.get(a).unwrap().snapshot.guilds[&10].view, [101]);
        check(&hub);
    }

    /// The API reads the list for a new member a moment before it sends it.
    /// Someone who left right away was a member again for good.
    #[test]
    fn who_is_no_member_loses_the_seat() {
        let mut hub = Hub::default();
        let (_, wire) = person(&mut hub, 1, 10, &[]);
        hub.guild_remove(1, 10);
        hub.guild_add(1, 10, &Seat { view: View::new(vec![100]), read_at: 7, needs: 8 });
        // Read before they joined: that says nothing.
        assert!(hub.see(1, 10, None, 7).is_empty());
        assert_eq!(hub.behind(10), [1]);
        assert_eq!(hub.see(1, 10, None, 8)[0].1.to_vec(), [100]);
        hub.deliver(&event("GUILD_UPDATE", to_guild(10)), 0);
        assert!(hub.behind(10).is_empty() && wire.0.borrow().0.is_empty());
        check(&hub);
    }

    #[test]
    fn nobody_carries_on_across_a_hole() {
        let mut hub = Hub::default();
        let (away, _) = person(&mut hub, 1, 10, &[100]);
        let (live, _) = person(&mut hub, 2, 10, &[100]);
        hub.get_mut(away).unwrap().link = None;
        assert_eq!([hub.find(1, "s1"), hub.find(2, "s2"), hub.find(1, "s2")], [Some(away), Some(live), None]);
        hub.missed();
        assert!(hub.get(away).is_none());
        // Its connection fails while it waits to be loaded again.
        hub.get_mut(live).unwrap().link = None;
        assert_eq!(hub.find(2, "s2"), None);
        hub.replace_snapshot(live, Snapshot::default());
        assert_eq!(hub.find(2, "s2"), Some(live));
        check(&hub);
    }

    #[test]
    fn who_sees_the_other_channel_too_can_be_left_out() {
        let mut hub = Hub::default();
        let seen = [&[100][..], &[101], &[100, 101], &[]];
        let wires: Vec<_> = (0..).zip(seen).map(|(user, view)| person(&mut hub, user, 10, view).1).collect();
        let moved = |but_not| Audience::Channel { channel_id: Id(100), guild_id: Some(Id(10)), but_not };
        hub.deliver(&event("LEFT", moved(Some(Id(101)))), 0);
        hub.deliver(&event("SEEN", moved(None)), 0);
        assert_eq!(wires.iter().map(|w| w.0.borrow().0.len()).collect::<Vec<_>>(), [2, 0, 1, 0]);
    }

    #[test]
    fn a_phone_is_told_of_a_status_once() {
        let mut hub = Hub::default();
        let mut one = |phone, user| {
            let wire = Wire::default();
            let guilds = [10, 11].into_iter().map(|g| (g, seat(vec![]))).collect();
            let snapshot = Snapshot { guilds, dms: AHashSet::from_iter([7]) };
            let device = Device { phone, ..DEVICE };
            hub.add(Session::new(user, 0, "s".into(), wire.clone(), device, snapshot));
            wire
        };
        let (phone, web, own) = (one(true, 1), one(false, 1), one(true, 2));
        let status = Event::new(
            "PRESENCE_UPDATE",
            Audience::Presence {
                guild_ids: vec![Id(10), Id(11)],
                dm_channel_ids: vec![Id(7)],
                user_ids: vec![Id(1), Id(2)],
                own: Some(OwnStatus { user_id: Id(2), chosen_status: "invisible".into() }),
            },
            r#"{"user_id":"2","status":"offline"}"#.into(),
        );
        hub.deliver(&status, 0);
        assert_eq!(phone.0.borrow().0.len(), 1);
        assert_eq!(web.0.borrow().0.len(), 3);
        // Their own phone needs the one with what they picked as well.
        assert_eq!(own.0.borrow().0.len(), 2);
        assert!(own.0.borrow().0[1].contains(r#""guild_id":null,"chosen_status":"invisible"}"#));
        assert!(!format!("{:?}{:?}", phone.0, web.0).contains("invisible"));
        hub.deliver(&status, 0);
        assert_eq!(phone.0.borrow().0.len(), 2);
        // To one of them alone, after it was away.
        let web_id = hub.of_user(1)[1];
        hub.tell_status(web_id, &status, 0);
        assert_eq!((phone.0.borrow().0.len(), web.0.borrow().0.len(), own.0.borrow().0.len()), (2, 9, 4));
    }

    #[test]
    fn counts_devices_as_the_status_rules_need_them() {
        let mut hub = Hub::default();
        let mut one = |device| hub.add(Session::new(1, 0, "s".into(), Wire::default(), device, Snapshot::default()));
        let new = one(DEVICE);
        let old = one(Device { reports: false, may_set_away: true, ..DEVICE });
        one(Device { said: Said::new(Activity::Away), ..DEVICE });
        one(Device { said: Said::new(Activity::Absent), ..DEVICE });
        let all = Tally { live: 4, in_use: 2, away: 1, reported: 1, legacy: 1, held: 0 };
        assert_eq!(hub.devices(1), all);
        for id in [new, old] {
            hub.get_mut(id).unwrap().link = None;
        }
        // An old app may be back in a moment; a new one is just gone.
        assert_eq!(hub.devices(1), Tally { live: 2, in_use: 0, reported: 0, ..all });
        assert_eq!(hub.devices(2), Tally::default());
    }

    #[test]
    fn places_are_used_again_and_indexes_stay_true() {
        let mut hub = Hub::default();
        let ids: Vec<_> = (0..50).map(|u| person(&mut hub, u % 20, 10 + u % 3, &[100 + u % 4]).0).collect();
        check(&hub);
        for id in ids.iter().step_by(2) {
            assert!(hub.remove(*id).is_some() && hub.remove(*id).is_none());
        }
        check(&hub);
        for u in 0..25 {
            person(&mut hub, u, 10, &[100]);
        }
        assert_eq!(hub.sessions.len(), 50);
        let snapshot = Snapshot { guilds: AHashMap::from_iter([(12, seat(vec![5]))]), dms: AHashSet::from_iter([3]) };
        hub.replace_snapshot(ids[1], snapshot);
        check(&hub);
        hub.guild_drop(10);
        check(&hub);
        assert!(hub.members(10).is_empty());
        let all: Vec<_> = hub.all().map(|(id, _)| id).collect();
        for id in all {
            hub.remove(id);
        }
        assert!(hub.by_user.is_empty() && hub.by_guild.is_empty() && hub.by_dm.is_empty());
    }
}
