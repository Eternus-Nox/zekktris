//! Keeping what a connection may see up to date.
//!
//! When a channel, a role or an override changes, the API says so on the bus,
//! and what every connected member sees is read again. Events go on arriving
//! meanwhile, and the very next one may be the first message of the channel
//! that was just created, or one that somebody who just lost the channel must
//! not get. So the loop that delivers waits for the refresh. That is a few
//! milliseconds; if the database takes longer than half a second, delivery
//! goes on with what is known and the refresh catches up behind it.
//!
//! Two changes in a row must not be answered by two reads that race each
//! other, the older one finishing last. Every message has a number, every view
//! knows up to which one it is current and which one it has to reach
//! ([`Seat`]), and one refresh per server repeats itself until nobody is
//! behind.
//!
//! [`Seat`]: crate::hub::Seat

use zk_core::id::Id;
use crate::common::Comes;
use zk_core::db::{Db, Failed, Params, Query};
use crate::hub::{Keep, SessionId};
use crate::person::with_roles;
use zk_core::json::Object;
use crate::shard::Shard;
use zk_core::time::{iso, ticks_ms};
use zk_core::token::Claims;
use crate::views::{Kind, View};
use ahash::{AHashMap, AHashSet};
use std::cell::Cell;
use std::rc::Rc;
use std::time::Duration;
use tokio::sync::Notify;
use tokio::time::{sleep, timeout};
use tokio_postgres::Row;
use tokio_postgres::types::Type;

/// Delivery waits this long for a refresh and not longer.
const PATIENCE: Duration = Duration::from_millis(500);

/// The members among these people, with their roles.
const MEMBERS: Query = Query {
    name: "members",
    sql: "SELECT gm.user_id, COALESCE(array_agg(mr.role_id) FILTER (WHERE mr.role_id IS NOT NULL), '{}') \
          FROM guild_members gm LEFT JOIN member_roles mr ON mr.guild_id = gm.guild_id AND mr.user_id = gm.user_id \
          WHERE gm.guild_id = $1 AND gm.user_id = ANY($2) GROUP BY gm.user_id",
};
const CHANNELS: Query = Query {
    name: "new channels",
    sql: "SELECT id, type::text, guild_id, parent_id, name, topic, position, nsfw, rate_limit_per_user, voice_disabled, \
          last_message_id, parent_message_id, thread_archived_at, thread_last_activity_at, \
          thread_auto_archive_minutes, thread_resolved_at, link_url, created_at \
          FROM channels WHERE id = ANY($1) AND deleted_at IS NULL ORDER BY position, id",
};
/// Sign-ins that don't count any more: signed out, banned, deleted.
const ENDED: Query = Query {
    name: "ended sign-ins",
    sql: "SELECT x.id FROM unnest($1) AS x(id) LEFT JOIN sessions s ON s.id = x.id LEFT JOIN users u ON u.id = s.user_id \
          WHERE s.id IS NULL OR s.revoked_at IS NOT NULL OR u.deleted_at IS NOT NULL \
          OR (u.banned_at IS NOT NULL AND (u.banned_until IS NULL OR u.banned_until > now()))",
};

/// A refresh of one server under way.
#[derive(Default)]
pub struct Refresh {
    done: Cell<bool>,
    /// Delivery has waited for it once. It doesn't again.
    overdue: Cell<bool>,
    finished: Notify,
}

/// Run each statement on nobody.
pub async fn check(db: &Db) -> Result<(), Failed> {
    let none: &[i64] = &[0];
    db.rows(&MEMBERS, &[(&0i64, Type::INT8), (&none, Type::INT8_ARRAY)]).await?;
    db.rows(&CHANNELS, &[(&none, Type::INT8_ARRAY)]).await?;
    db.rows(&ENDED, &[(&none, Type::INT8_ARRAY)]).await.map(drop)
}

impl Shard {
    /// Before anything else is delivered: read again what members of `guild`
    /// see, if someone's view is behind.
    pub async fn catch_up(self: &Rc<Self>, guild: i64) {
        let Some(refresh) = self.start_refresh(guild) else { return };
        if refresh.overdue.get() {
            return;
        }
        self.flushing.now(); // what came before needn't wait
        let finished = async {
            while !refresh.done.get() {
                refresh.finished.notified().await;
            }
        };
        if timeout(PATIENCE, finished).await.is_err() {
            refresh.overdue.set(true);
            log!(Warn, "gateway: reading permissions takes long; delivering meanwhile", guildId = Id(guild));
        }
    }

    /// The same without anyone waiting.
    pub async fn catch_up_later(self: Rc<Self>, guild: i64) {
        self.start_refresh(guild);
    }

    /// `None` when nobody is behind.
    fn start_refresh(self: &Rc<Self>, guild: i64) -> Option<Rc<Refresh>> {
        if let Some(running) = self.refreshes.borrow().get(&guild) {
            return Some(running.clone());
        }
        if self.hub.borrow().behind(guild).is_empty() {
            return None;
        }
        let refresh = Rc::new(Refresh::default());
        self.refreshes.borrow_mut().insert(guild, refresh.clone());
        let (shard, running) = (self.clone(), refresh.clone());
        tokio::task::spawn_local(async move {
            shard.refresh(guild).await;
            shard.refreshes.borrow_mut().remove(&guild);
            running.done.set(true);
            running.finished.notify_waiters();
        });
        Some(refresh)
    }

    async fn refresh(self: &Rc<Self>, guild: i64) {
        let mut wait = Duration::from_millis(250);
        loop {
            let behind = self.hub.borrow().behind(guild);
            if behind.is_empty() {
                return;
            }
            match self.refresh_once(guild, &behind).await {
                Ok(()) => wait = Duration::from_millis(250),
                Err(e) => {
                    // Until it works: someone may see what was just hidden.
                    log!(Warn, "gateway: reading permissions failed", guildId = Id(guild), err = e.to_string());
                    sleep(wait).await;
                    wait = (wait * 2).min(Duration::from_secs(5));
                }
            }
        }
    }

    async fn refresh_once(self: &Rc<Self>, guild: i64, users: &[i64]) -> Result<(), Failed> {
        let members_read_at = self.all.position.now();
        let db = self.all.guilds.db();
        let whom: Params<'_> = &[(&guild, Type::INT8), (&users, Type::INT8_ARRAY)];
        let guilds = [guild];
        let (members, mut read) = tokio::try_join!(db.rows(&MEMBERS, whom), self.all.guilds.get(&guilds))?;
        let roles: AHashMap<i64, Vec<i64>> = with_roles(&members)?;
        let knows_all = |read: &crate::guilds::Read| {
            let mut held = roles.values();
            read.guild.as_ref().is_none_or(|g| {
                let g = g.lock().expect("never poisoned");
                held.all(|h| g.knows(h))
            })
        };
        if !knows_all(&read[&guild]) {
            // A role made after the server was read.
            self.all.guilds.forget(&guilds);
            read = self.all.guilds.get(&guilds).await?;
        }
        let read = &read[&guild];
        let read_at = read.as_of.min(members_read_at);
        let nothing = View::new(Vec::new());
        let views: Vec<(i64, Option<View>)> = {
            let mut g = read.guild.as_ref().map(|g| g.lock().expect("never poisoned"));
            let of = |user: &i64| match (&mut g, roles.get(user)) {
                (Some(g), Some(held)) => Some(g.view(*user, held)),
                (Some(_), None) => None, // not a member
                // No such server any more. They keep their seats for the
                // message that says so.
                (None, _) => Some(nothing.clone()),
            };
            users.iter().map(of).zip(users).map(|(v, u)| (*u, v)).collect()
        };
        // The new channels in full, before anything changes: from the first
        // change to the last there is no waiting.
        let mut new: AHashSet<i64> = AHashSet::new();
        {
            let hub = self.hub.borrow();
            let mut compared: AHashSet<(View, View)> = AHashSet::new();
            for (user, view) in &views {
                let Some(view) = view else { continue };
                for (_, s) in hub.sessions_of(*user) {
                    let Some(seat) = s.snapshot().guilds.get(&guild) else { continue };
                    if seat.view != *view && compared.insert((seat.view.clone(), view.clone())) {
                        new.extend(view.iter().filter(|c| !seat.view.holds(**c)));
                    }
                }
            }
        }
        let new: Vec<i64> = new.into_iter().collect();
        let rows = if new.is_empty() { Vec::new() } else { db.rows(&CHANNELS, &[(&new, Type::INT8_ARRAY)]).await? };
        let created = rows.iter().map(|r| Ok((r.try_get(0)?, channel(r)?)));
        let created: Vec<(i64, String)> = created.collect::<Result<_, Failed>>()?;
        let kind_of = |channel: i64| {
            let kind = read.guild.as_ref().and_then(|g| g.lock().expect("never poisoned").kind(channel));
            kind.unwrap_or(Kind::Text)
        };
        let now = ticks_ms();
        let mut frames = Frames::default();
        for (user, view) in &views {
            let changed = self.hub.borrow_mut().see(*user, guild, view.as_ref(), read_at);
            let view = view.as_ref().unwrap_or(&nothing);
            for (id, before) in changed {
                self.tell_difference(id, guild, &before, view, &created, &kind_of, &mut frames, now);
            }
        }
        self.end_lost();
        self.flushing.now();
        Ok(())
    }

    /// What a session doesn't see any more, then what it sees now.
    #[allow(clippy::too_many_arguments)] // one call
    fn tell_difference(
        &self,
        id: SessionId,
        guild: i64,
        before: &View,
        after: &View,
        created: &[(i64, String)],
        kind_of: &impl Fn(i64) -> Kind,
        frames: &mut Frames,
        now: u64,
    ) {
        let mut hub = self.hub.borrow_mut();
        for gone in before.iter().filter(|c| !after.holds(**c)) {
            let frame = frames.gone.entry(*gone).or_insert_with(|| {
                let mut data = String::new();
                let mut o = Object::new(&mut data);
                // The Android app can't read this without the type, and left
                // the channel on screen.
                o.id("id", *gone).text("type", kind_of(*gone).name()).id("guildId", guild);
                o.end();
                crate::frame::Shared::dispatch("CHANNEL_DELETE", &data, now)
            });
            hub.tell(id, frame, Keep::Yes, now);
        }
        for (new, data) in created.iter().filter(|(c, _)| after.holds(*c) && !before.holds(*c)) {
            let make = || crate::frame::Shared::dispatch("CHANNEL_CREATE", data, now);
            let frame = frames.new.entry(*new).or_insert_with(make);
            hub.tell(id, frame, Keep::Yes, now);
        }
    }

    // ── After missed messages ───────────────────────────────────────────────

    /// Messages were missed, and nobody can say which: a ban, a kick, a
    /// thousand chat messages. Check everyone and load everything again. The
    /// apps take a second READY as "reload your lists".
    pub async fn repair(self: Rc<Self>, number: u64) {
        self.sign_ins_start_over();
        self.hub.borrow_mut().missed();
        self.check_sign_ins().await;
        let live: Vec<(SessionId, Claims)> = {
            let hub = self.hub.borrow();
            hub.all().map(|(id, s)| (id, Claims { user: s.user, sign_in: s.sign_in })).collect()
        };
        log!(Warn, "gateway: messages were missed, loading everyone again", number = number, sessions = live.len());
        for (id, who) in live {
            let turn = self.all.gate.turn(Comes::Back).await;
            if let Err(why) = self.load_again(id, who).await {
                log!(Warn, "gateway: loading a session again failed", userId = Id(who.user), err = why.to_string());
                // Starting over does the same, a little less smoothly.
                let conn = self.hub.borrow().get(id).filter(|s| s.sign_in == who.sign_in).and_then(|s| s.link.clone());
                if let Some(conn) = conn {
                    self.close(&conn, 4000, "internal error");
                    self.hub.borrow_mut().remove(id);
                }
            }
            drop(turn);
        }
        self.flushing.now();
    }

    /// Close the connections of sign-ins that ended without our hearing of it.
    pub async fn check_sign_ins(self: &Rc<Self>) {
        let mut all: Vec<i64> = self.hub.borrow().all().map(|(_, s)| s.sign_in).collect();
        all.sort_unstable();
        all.dedup();
        for block in all.chunks(1000) {
            let ended = match self.all.db.ids::<AHashSet<i64>>(&ENDED, &[(&block, Type::INT8_ARRAY)]).await {
                Ok(ended) => ended,
                Err(e) => return log!(Warn, "gateway: checking sign-ins failed", err = e.to_string()),
            };
            let theirs: Vec<SessionId> =
                self.hub.borrow().all().filter(|(_, s)| ended.contains(&s.sign_in)).map(|(id, _)| id).collect();
            for id in theirs {
                let conn = self.hub.borrow().get(id).and_then(|s| s.link.clone());
                if let Some(conn) = conn {
                    self.close(&conn, 4004, "account disabled");
                }
            }
        }
    }

}

/// One frame per channel, whoever gets it.
#[derive(Default)]
struct Frames {
    gone: AHashMap<i64, crate::frame::SharedFrame>,
    new: AHashMap<i64, crate::frame::SharedFrame>,
}

/// A channel as the apps get it (the API's `toChannel`, lib/dto.ts).
fn channel(r: &Row) -> Result<String, Failed> {
    let time = |i: usize| Ok::<_, Failed>(r.try_get::<_, Option<zk_core::db::Millis>>(i)?.map(|t| iso(t.0)));
    let mut out = String::with_capacity(500);
    let mut o = Object::new(&mut out);
    o.id("id", r.try_get(0)?)
        .text("type", r.try_get(1)?)
        .maybe_id("guildId", r.try_get(2)?)
        .maybe_id("parentId", r.try_get(3)?)
        .maybe_text("name", r.try_get(4)?)
        .maybe_text("topic", r.try_get(5)?)
        .raw("position", r.try_get::<_, i32>(6)?)
        .raw("nsfw", r.try_get::<_, bool>(7)?)
        .raw("rateLimitPerUser", r.try_get::<_, i32>(8)?)
        .raw("voiceDisabled", r.try_get::<_, bool>(9)?)
        .maybe_id("lastMessageId", r.try_get(10)?)
        .maybe_id("parentMessageId", r.try_get(11)?)
        .maybe_text("threadArchivedAt", time(12)?.as_deref())
        .maybe_text("threadLastActivityAt", time(13)?.as_deref())
        .maybe("threadAutoArchiveMinutes", r.try_get::<_, Option<i32>>(14)?, |o, m| _ = o.raw("threadAutoArchiveMinutes", m))
        .maybe_text("threadResolvedAt", time(15)?.as_deref())
        .maybe_text("linkUrl", r.try_get(16)?)
        .text("createdAt", &time(17)?.unwrap_or_default());
    o.end();
    Ok(out)
}
