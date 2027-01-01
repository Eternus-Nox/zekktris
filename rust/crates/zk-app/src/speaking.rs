//! Who may speak in the calls of a server, and show themselves or their screen
//! (apps/api/src/services/voice.ts).
//!
//! LiveKit goes by the pass that someone came in with. Whoever has lost the
//! right to speak since, or got it back, has to be told to it.

use crate::app::App;
use crate::calls;
use crate::family::{Limits, limits};
use crate::lists::grouped;
use crate::livekit::{self, Sources, room, some_at_once};
use crate::mutes::muted_among;
use crate::old_passes::look_after;
use crate::rights::{Rights, SPEAK, STREAM, place};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use tokio::sync::mpsc::{self, Receiver, Sender, error::TrySendError};
use tokio::try_join;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;
use zk_core::row;

/// The servers whose calls are being looked at: has it look once more.
#[derive(Default)]
pub struct Looked(Mutex<HashMap<Id, Sender<()>>>);

impl Looked {
    fn at(&self) -> MutexGuard<'_, HashMap<Id, Sender<()>>> {
        self.0.lock().expect("never poisoned")
    }
}

/// After a change of who may do what in a server. Nobody waits for it, and one
/// look at a server follows the other, so that the last one goes by what is so
/// in the end.
pub fn go_by_rights(app: &Arc<App>, guild: Id) {
    if app.livekit.is_none() {
        return;
    }
    let mut looked = app.looked.at();
    match looked.get(&guild).map(|again| again.try_send(())) {
        // Full: it will look once more anyway.
        Some(Ok(()) | Err(TrySendError::Full(()))) => {}
        None | Some(Err(TrySendError::Closed(()))) => {
            let (again, asked) = mpsc::channel(1);
            looked.insert(guild, again);
            tokio::spawn(keep_looking(app.clone(), guild, asked));
        }
    }
}

async fn keep_looking(app: Arc<App>, guild: Id, mut asked: Receiver<()>) {
    loop {
        let look = {
            let app = app.clone();
            async move { tell_who_may_speak(&app, guild).await }
        };
        // Whoever stops the program waits for it.
        if let Ok(Err(why)) = app.tasks.run(look).await {
            log!(Warn, "telling LiveKit who may speak failed", guildId = guild, err = why.to_string());
        }
        let mut looked = app.looked.at();
        if asked.try_recv().is_err() {
            looked.remove(&guild);
            return;
        }
    }
}

row! {
    /// `quiet`: nobody speaks in that channel. It was switched off there, or
    /// people are put there while they are away.
    struct Seat { channel_id: Id, user_id: Id, quiet: bool }
}

const SEATS: Query = Query {
    name: "seats in the calls of a server",
    sql: "
SELECT v.channel_id, v.user_id, c.voice_disabled OR c.id IS NOT DISTINCT FROM g.afk_channel_id AS quiet
FROM voice_states v JOIN guilds g ON g.id = v.guild_id JOIN channels c ON c.id = v.channel_id WHERE v.guild_id = $1",
};

/// `quiet`: nobody does in that channel.
pub fn may_send(rights: Rights, quiet: bool) -> Sources {
    match (rights.may(SPEAK) && !quiet, rights.may(STREAM)) {
        (false, _) => Sources::NONE,
        (true, false) => Sources::MICROPHONE,
        (true, true) => Sources::ALL,
    }
}

/// Of these, what is left to someone by whoever runs this (someone muted may
/// still listen) and by their guardian.
fn left_to(sources: Sources, muted: bool, limits: Option<&Limits>) -> Sources {
    if muted {
        return Sources::NONE;
    }
    let kept_off = |allowed: bool, sources: Sources| if allowed { Sources::NONE } else { sources };
    limits.map_or(sources, |l| sources - kept_off(l.allow_video, Sources::CAMERA) - kept_off(l.allow_stream, Sources::SCREEN))
}

/// The same for one person. Whoever comes in is asked about once they have their
/// seat: if they are muted after that, they are taken out of it.
pub async fn left_to_one(db: &Connection, who: Id, sources: Sources) -> Result<Sources, Failed> {
    let them = [who];
    let (muted, limits) = try_join!(muted_among(db, &them), limits(db, &them))?;
    Ok(left_to(sources, muted.contains(&who), limits.get(&who)))
}

/// Someone who has to be told something else.
struct Other {
    channel: Id,
    who: Id,
    now: Sources,
    allowed: Sources,
}

async fn tell_who_may_speak(app: &Arc<App>, guild: Id) -> Result<(), Failed> {
    let db = app.db.connection().await?;
    let seats: Vec<Seat> = db.all(&SEATS, [(&guild, Type::INT8)]).await?;
    let mut allowed = Vec::new();
    for Seat { channel_id, user_id, quiet } in seats {
        let rights = place(&db, channel_id, user_id).await?.map(|p| p.rights).unwrap_or_default();
        allowed.push((channel_id, user_id, may_send(rights, quiet)));
    }
    drop(db);
    let rooms = some_at_once(grouped(allowed, |(channel, ..)| *channel), |(channel, seats)| {
        let app = app.clone();
        async move {
            let there = match &app.livekit {
                Some(livekit) => livekit.who_is_in(&room(Some(guild), channel)).await,
                None => Ok(Vec::new()),
            };
            (seats, there)
        }
    })
    .await;
    let seat = |channel_id, user_id| calls::Seat { user_id, channel_id, guild_id: Some(guild) };
    let (mut others, mut silenced) = (Vec::new(), Vec::new());
    for (seats, there) in rooms {
        let there: HashMap<Id, Sources> = match there {
            Ok(there) => there.into_iter().collect(),
            Err(why) => {
                not_told(guild, why);
                HashMap::new()
            }
        };
        for (channel, who, allowed) in seats {
            match there.get(&who) {
                Some(&now) if now != allowed => others.push(Other { channel, who, now, allowed }),
                Some(_) => {}
                // Perhaps they are just coming in, with a pass from before.
                None if allowed != Sources::ALL => silenced.push(seat(channel, who)),
                None => {}
            }
        }
    }
    if !others.is_empty() {
        let people: Vec<Id> = others.iter().map(|o| o.who).collect();
        let db = app.db.connection().await?;
        let (muted, limits) = try_join!(muted_among(&db, &people), limits(&db, &people))?;
        for other in &mut others {
            other.allowed = left_to(other.allowed, muted.contains(&other.who), limits.get(&other.who));
            if !other.now.within(other.allowed) {
                silenced.push(seat(other.channel, other.who));
            }
        }
        others.retain(|o| o.now != o.allowed);
    }
    look_after(app, &silenced);
    some_at_once(others, |Other { channel, who, allowed, .. }| {
        let app = app.clone();
        async move {
            let Some(livekit) = &app.livekit else { return };
            if let Err(why) = livekit.may_send(&room(Some(guild), channel), who, allowed).await {
                not_told(guild, why);
            }
        }
    })
    .await;
    Ok(())
}

fn not_told(guild: Id, why: livekit::Failed) {
    log!(Warn, "telling LiveKit who may speak failed", guildId = guild, err = why.to_string());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_guardian_and_the_staff_have_a_say() {
        let limits = |video, stream| Limits::for_calls(video, stream);
        assert_eq!(left_to(Sources::ALL, false, None), Sources::ALL);
        assert_eq!(left_to(Sources::ALL, true, None), Sources::NONE);
        assert_eq!(left_to(Sources::ALL, false, Some(&limits(true, true))), Sources::ALL);
        assert_eq!(left_to(Sources::ALL, false, Some(&limits(false, false))), Sources::MICROPHONE);
        assert_eq!(left_to(Sources::ALL, false, Some(&limits(true, false))), Sources::CAMERA.and(Sources::MICROPHONE));
        assert_eq!(left_to(Sources::NONE, false, Some(&limits(true, true))), Sources::NONE);
    }
}
