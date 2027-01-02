//! Whoever has lost their last connection and doesn't come back is taken out of
//! their call, and off every stage.
//!
//! The gateway knows when they have gone, and leaves a list in Redis
//! (zk-gateway/src/leavers.rs, also for how both sides were tried together).
//! They have lost their connection, not necessarily their call: that runs over
//! LiveKit and usually goes on. So LiveKit is asked first, and again every 45
//! seconds for as long as it still sees them, for half an hour at most.

use crate::app::App;
use crate::areas::voice::leaving::{has_hung_up, leave_any};
use crate::calls::{Seat, off_all_stages, put_out};
use crate::livekit::{room, some_at_once};
use crate::presence::entries;
use crate::refusal::Refusal;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use zk_core::db::{Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::json;
use zk_core::status::{STALE_MS, Tally};

/// Who, and when their last connection closed, in ms. After a start of the
/// gateway that lies ahead: they are given more time to come back.
const LIST: &str = "zekktris:gateway:gone";
const PATIENCE: Duration = Duration::from_secs(2);
/// So long nothing is concluded, and so often LiveKit is asked.
const GRACE: i64 = 45_000;
/// Then it is over, even if it still sees them.
const LONGEST: i64 = 41 * GRACE;

/// When it was asked last about each of them.
static ASKED: Mutex<BTreeMap<Id, i64>> = Mutex::new(BTreeMap::new());

pub async fn take_them_out(app: &Arc<App>) -> Result<(), Refusal> {
    // Without Redis nobody is on a list.
    let Ok(list) = app.redis.hash(LIST, PATIENCE).await else { return Ok(()) };
    let they: BTreeSet<Id> = list.iter().filter_map(|(who, _)| Id::parse(who)).collect();
    ASKED.lock().expect("never poisoned").retain(|who, _| they.contains(who));
    some_at_once(list, |(who, since)| {
        let app = app.clone();
        async move {
            // What nobody can read goes, too.
            let is_settled = match Away::read(&who, &since) {
                Some(away) => settle(&app, away).await,
                None => true,
            };
            if is_settled {
                app.redis.ask(&["HDEL", LIST, &who], PATIENCE).await.ok();
            }
        }
    })
    .await;
    Ok(())
}

// ── What follows from it ────────────────────────────────────────────────────

/// Somebody on the list.
#[derive(Clone, Copy)]
struct Away {
    who: Id,
    since: i64,
}

/// What the programs that hold connections say of somebody's.
#[derive(Default, Debug, PartialEq)]
struct Seen {
    /// They are connected.
    is_back: bool,
    /// Node held their connections itself, and sees to it itself.
    is_nodes: bool,
    /// When the last one closed. That can be after they were put on the list.
    closed_at: i64,
}

#[derive(Debug, PartialEq)]
enum Next {
    Forget,
    Wait,
    AskLiveKit,
}

impl Away {
    fn read(who: &str, since: &str) -> Option<Away> {
        let is_a_time = (12..=15).contains(&since.len()) && since.bytes().all(|b| b.is_ascii_digit());
        Some(Away { who: Id::parse(who)?, since: since.parse().ok().filter(|_| is_a_time)? })
    }

    /// For so long by now.
    fn gone_for(&self, seen: &Seen, now: i64) -> i64 {
        now - self.since.max(seen.closed_at)
    }

    fn next(&self, seen: &Seen, asked: Option<i64>, now: i64) -> Next {
        if seen.is_back {
            return Next::Forget;
        }
        let is_early = self.gone_for(seen, now) < GRACE || asked.is_some_and(|asked| now - asked < GRACE);
        if seen.is_nodes || is_early { Next::Wait } else { Next::AskLiveKit }
    }
}

impl Seen {
    fn read<'a>(entries: impl Iterator<Item = &'a str>, now: i64) -> Seen {
        let mut seen = Seen::default();
        for entry in entries {
            let Some((tally, _)) = Tally::read(entry).filter(|(_, at)| now - at <= STALE_MS) else { continue };
            let closed_at = json::fields(entry, ["c"]).and_then(|[at]| json::number(at?));
            match closed_at {
                _ if tally.live > tally.held => seen.is_back = true,
                _ if tally.held == 0 => {}
                Some(at) => seen.closed_at = seen.closed_at.max(at as i64),
                None => seen.is_nodes = true,
            }
        }
        seen
    }
}

/// By what LiveKit says. `None`: it can't be asked, and then the connection is
/// all there is to go by. A bot never has one that could end: it talks over
/// LiveKit alone, and is gone when that says so.
fn is_over(is_there: Option<bool>, is_bot: bool, gone_for: i64) -> bool {
    match is_there {
        Some(false) => true,
        _ if is_bot => false,
        Some(true) => gone_for >= LONGEST,
        None => true,
    }
}

/// Whether they needn't be on the list any more. Where Redis or the database
/// doesn't answer nothing is concluded: then once more, soon or in 45 seconds.
async fn settle(app: &Arc<App>, away: Away) -> bool {
    let (who, now) = (away.who, Millis::now().0);
    // First of all: for 45 seconds the entries of a gateway that was killed still
    // look like connections.
    if now - away.since < GRACE {
        return false;
    }
    let Some(seen) = look(app, who).await else { return false };
    let asked = ASKED.lock().expect("never poisoned").get(&who).copied();
    match away.next(&seen, asked, now) {
        Next::Forget => return true,
        Next::Wait => return false,
        Next::AskLiveKit => {}
    }
    ASKED.lock().expect("never poisoned").insert(who, now);
    let (is_there, is_bot) = match is_there(app, who).await {
        Ok(found) => found,
        Err(why) => {
            log!(Warn, "cannot tell whether somebody is still in a call", userId = who, err = why.to_string());
            return false;
        }
    };
    // That can take seconds, and they may be back.
    let Some(Seen { is_back, .. }) = look(app, who).await else { return false };
    let gone_for = away.gone_for(&seen, now);
    if is_back || !is_over(is_there, is_bot, gone_for) {
        return is_back;
    }
    take_out(app, who, is_there == Some(true)).await || gone_for >= LONGEST
}

/// `None`: Redis doesn't answer.
async fn look(app: &App, who: Id) -> Option<Seen> {
    let entries = entries(app, who).await?;
    Some(Seen::read(entries.iter().map(|(_, entry)| entry.as_str()), Millis::now().0))
}

// ── LiveKit ─────────────────────────────────────────────────────────────────

const SEATS: Query = Query {
    name: "where somebody is listed",
    sql: "
SELECT user_id, channel_id, guild_id FROM (
  SELECT 1 AS nth, user_id, channel_id, guild_id FROM voice_states WHERE user_id = $1
  UNION ALL
  SELECT 2, s.user_id, s.channel_id, c.guild_id FROM stage_participants s JOIN channels c ON c.id = s.channel_id WHERE s.user_id = $1
) seats ORDER BY nth, channel_id",
};
const IS_BOT: Query = Query { name: "is it a bot", sql: "SELECT 1 FROM users WHERE id = $1 AND is_bot" };

/// Whether LiveKit still sees them in one of the rooms where they are listed,
/// and whether they are a bot. `None`: it can't be asked.
async fn is_there(app: &App, who: Id) -> Result<(Option<bool>, bool), Failed> {
    let db = app.db.connection().await?;
    let seats: Vec<Seat> = db.all(&SEATS, [(&who, Type::INT8)]).await?;
    let is_bot = db.any(&IS_BOT, [(&who, Type::INT8)]).await?;
    drop(db);
    let mut is_sure = true;
    for seat in &seats {
        let Some(livekit) = &app.livekit else { return Ok((None, is_bot)) };
        match livekit.has(&room(seat.guild_id, seat.channel_id), who).await {
            Ok(true) => return Ok((Some(true), is_bot)),
            Ok(false) => {}
            Err(why) => {
                log!(Warn, "livekit presence check failed", userId = who, err = why.to_string());
                is_sure = false;
            }
        }
    }
    Ok((is_sure.then_some(false), is_bot))
}

// ── Out ─────────────────────────────────────────────────────────────────────

/// Whoever sees it is told, and the call of a DM may be over with that. If one
/// of the two goes wrong the other is done all the same. Whether both were.
async fn take_out(app: &Arc<App>, who: Id, livekit_has_them: bool) -> bool {
    let call = async {
        let left = leave_any(app, &app.db.connection().await?, who).await?;
        if let Some(seat) = left {
            if livekit_has_them {
                put_out(app, &[seat]).await;
            }
            has_hung_up(app, seat, None).await;
        }
        Ok::<_, Failed>(())
    };
    let call = call.await;
    let stages = async { off_all_stages(app, &app.db.connection().await?, who, livekit_has_them).await };
    let stages: Result<(), Failed> = stages.await;
    for why in [&call, &stages].into_iter().filter_map(|done| done.as_ref().err()) {
        log!(Warn, "somebody who has gone is still listed", userId = who, err = why.to_string());
    }
    call.is_ok() && stages.is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 2_000_000_000_000;
    const SINCE: i64 = NOW - 60_000;

    fn seen(entries: &[&str]) -> Seen {
        Seen::read(entries.iter().copied(), NOW)
    }

    #[test]
    fn reads_the_list() {
        let read = |who: &str, since: &str| Away::read(who, since).map(|away| (away.who.0, away.since));
        assert_eq!(read("7", "1999999940000"), Some((7, 1_999_999_940_000)));
        for (who, since) in [("x", "1999999940000"), ("", "1999999940000"), ("99999999999999999999", "1999999940000"), ("7", ""), ("7", "-1999999940000"), ("7", "99"), ("7", "1999999940000000")] {
            assert_eq!(read(who, since), None, "{who} {since}");
        }
    }

    #[test]
    fn reads_what_the_programs_say() {
        let fresh = NOW - 45_000;
        let is = |is_back, is_nodes, closed_at| Seen { is_back, is_nodes, closed_at };
        assert_eq!(seen(&[]), is(false, false, 0));
        assert_eq!(seen(&[&format!(r#"{{"l":1,"a":0,"t":{fresh}}}"#)]), is(true, false, 0));
        assert_eq!(seen(&[&format!(r#"{{"l":1,"a":0,"t":{}}}"#, fresh - 1)]), is(false, false, 0), "its program is gone");
        // Held for a moment: by a gateway, which says since when, and by Node.
        let (held, by_node) = (format!(r#"{{"l":1,"a":0,"h":1,"c":{SINCE},"t":{NOW}}}"#), format!(r#"{{"l":1,"a":0,"h":1,"t":{NOW}}}"#));
        assert_eq!(seen(&[&held, "nonsense", "{}"]), is(false, false, SINCE));
        assert_eq!(seen(&[&by_node, &held]), is(false, true, SINCE));
        assert_eq!(seen(&[&held, &format!(r#"{{"l":2,"a":0,"h":1,"c":{NOW},"t":{NOW}}}"#)]), is(true, false, SINCE));
        assert_eq!(seen(&[&format!(r#"{{"l":0,"a":0,"t":{NOW}}}"#)]), is(false, false, 0));
    }

    #[test]
    fn nobody_is_judged_too_early() {
        let away = Away { who: Id(7), since: NOW - GRACE };
        let gone = Seen::default();
        assert_eq!(away.next(&gone, None, NOW), Next::AskLiveKit);
        assert_eq!(away.next(&gone, None, NOW - 1), Next::Wait);
        assert_eq!(away.next(&gone, Some(NOW - GRACE + 1), NOW), Next::Wait, "it was asked a moment ago");
        assert_eq!(away.next(&gone, Some(NOW - GRACE), NOW), Next::AskLiveKit);
        assert_eq!(away.next(&Seen { closed_at: NOW - GRACE + 1, ..Seen::default() }, None, NOW), Next::Wait, "they were back in between");
        assert_eq!(away.next(&Seen { is_nodes: true, ..Seen::default() }, None, NOW), Next::Wait);
        assert_eq!(away.next(&Seen { is_back: true, is_nodes: true, closed_at: NOW }, Some(NOW), NOW), Next::Forget);
    }

    #[test]
    fn livekit_has_the_last_word_for_half_an_hour() {
        for (is_there, is_bot, gone_for, over) in [
            (Some(false), false, GRACE, true),
            (Some(false), true, GRACE, true),
            (Some(true), false, LONGEST - 1, false),
            (Some(true), false, LONGEST, true),
            (Some(true), true, LONGEST, false),
            (None, false, GRACE, true),
            (None, true, LONGEST, false),
        ] {
            assert_eq!(is_over(is_there, is_bot, gone_for), over, "{is_there:?} {is_bot} {gone_for}");
        }
    }
}
