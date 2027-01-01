//! Passes for a room of LiveKit that say more than somebody may by now
//! (apps/api/src/services/oldPasses.ts).
//!
//! No pass can be taken back, and LiveKit itself gives another one to whoever
//! comes into a room. Somebody who has left, was put out or may not speak any more
//! could go in again with it, in a changed app, and listen or speak, and nobody
//! would see them there. So it is looked who is in there until it has run out.

use crate::app::App;
use crate::calls::Seat;
use crate::livekit::{LiveKit, PATIENCE, Sources, room};
use crate::rights::place;
use crate::speaking::{left_to_one, may_send};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tokio::time::{Instant, sleep};
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;
use zk_core::row;

/// LiveKit's are good for ten minutes, and it takes them for another one. Each
/// time somebody comes in they get a new one.
const GOOD_FOR: Duration = Duration::from_secs(12 * 60);

/// Whose, and for which channel.
type Whose = (Id, Id);

#[derive(Clone, Copy, PartialEq)]
struct Old {
    guild: Option<Id>,
    until: Instant,
    /// What they were found to send, and may.
    right: Sources,
}

pub struct OldPasses {
    all: Mutex<HashMap<Whose, Old>>,
    every: Duration,
}

impl Default for OldPasses {
    fn default() -> OldPasses {
        OldPasses { all: Mutex::default(), every: Duration::from_secs(5) }
    }
}

impl OldPasses {
    fn at(&self) -> MutexGuard<'_, HashMap<Whose, Old>> {
        self.all.lock().expect("never poisoned")
    }

    #[cfg(any(test, feature = "for-tests"))]
    pub fn has(&self, who: Id, channel: Id) -> bool {
        self.at().contains_key(&(who, channel))
    }
}

/// For whoever has left these, or may do less there than before.
pub fn look_after(app: &Arc<App>, seats: &[Seat]) {
    if app.livekit.is_none() || seats.is_empty() {
        return;
    }
    let mut all = app.old_passes.at();
    if all.is_empty() {
        // Whoever stops the program doesn't wait for it.
        tokio::spawn(keep_looking(app.clone()));
    }
    let until = Instant::now() + GOOD_FOR;
    all.extend(seats.iter().map(|seat| ((seat.user_id, seat.channel_id), Old { guild: seat.guild_id, until, right: Sources::NONE })));
}

/// For all of them together, until there is none left.
async fn keep_looking(app: Arc<App>) {
    loop {
        sleep(app.old_passes.every).await;
        let before = app.old_passes.at().clone();
        let seen = look(&app, &before).await;
        let mut all = app.old_passes.at();
        for (whose, old) in seen {
            // Unless they have left again meanwhile, or lost something.
            if all.get(&whose) == before.get(&whose) {
                match old {
                    Some(old) => all.insert(whose, old),
                    None => all.remove(&whose),
                };
            }
        }
        let now = Instant::now();
        all.retain(|_, old| old.until > now);
        if all.is_empty() {
            return;
        }
    }
}

/// What there is to know now about those who are in a room: nothing any more if
/// they may send everything, so that no pass can say more.
type Seen = Vec<(Whose, Option<Old>)>;

async fn look(app: &App, all: &HashMap<Whose, Old>) -> Seen {
    let Some(livekit) = &app.livekit else { return Vec::new() };
    let watched: HashMap<String, Id> = all.iter().map(|((_, channel), old)| (room(old.guild, *channel), *channel)).collect();
    let mut seen = Vec::new();
    for room in livekit.rooms(PATIENCE).await.unwrap_or_default() {
        if let Some(&channel) = watched.get(&room.name) {
            // LiveKit or the database is away: next time.
            seen.extend(look_into(app, livekit, &room.name, channel, all).await.unwrap_or_default());
        }
    }
    seen
}

/// Tells LiveKit about those who shouldn't be there, or send what they may not.
async fn look_into(app: &App, livekit: &LiveKit, room: &str, channel: Id, all: &HashMap<Whose, Old>) -> Option<Seen> {
    let there = livekit.who_is_in(room).await.ok()?;
    let there: Vec<(Id, Sources, Old)> = there.into_iter().filter_map(|(who, sends)| Some((who, sends, *all.get(&(who, channel))?))).collect();
    if there.is_empty() {
        return None;
    }
    let db = app.db.connection().await.ok()?;
    let people: Vec<Id> = there.iter().map(|(who, ..)| *who).collect();
    let seats: Vec<Taken> = db.all(&TAKEN, [(&channel, Type::INT8), (&people, Type::INT8_ARRAY)]).await.ok()?;
    let (mut seen, mut told) = (Vec::new(), Vec::new());
    for (who, sends, old) in there {
        let may = match seats.iter().find(|seat| seat.user_id == who) {
            None => None,
            Some(_) if sends.within(old.right) => continue,
            Some(seat) => Some(seat.may_send(&db, channel).await.ok()?),
        };
        let now = match may {
            Some(Sources::ALL) => None,
            Some(may) if sends.within(may) => Some(Old { right: may, ..old }),
            _ => {
                told.push((who, may));
                Some(Old { until: Instant::now() + GOOD_FOR, right: may.unwrap_or(Sources::NONE), ..old })
            }
        };
        seen.push(((who, channel), now));
    }
    drop(db);
    for (who, may) in told {
        log!(Info, "somebody in a call with an old pass", userId = who, channelId = channel, hasSeat = may.is_some());
        // An error if they have just left.
        match may {
            Some(may) => livekit.may_send(room, who, may).await.ok(),
            None => livekit.remove(room, who).await.ok(),
        };
    }
    Some(seen)
}

row! {
    /// `speaks`: on a stage. `quiet`: see speaking.rs.
    struct Taken { user_id: Id, guild_id: Option<Id>, speaks: Option<bool>, quiet: bool }
}

const TAKEN: Query = Query {
    name: "who has a seat here",
    sql: "
SELECT v.user_id, v.guild_id, NULL::boolean AS speaks, c.voice_disabled OR c.id IS NOT DISTINCT FROM g.afk_channel_id AS quiet
FROM voice_states v JOIN channels c ON c.id = v.channel_id LEFT JOIN guilds g ON g.id = v.guild_id WHERE v.channel_id = $1 AND v.user_id = ANY($2)
UNION ALL SELECT user_id, NULL, is_speaker, false FROM stage_participants WHERE channel_id = $1 AND user_id = ANY($2)",
};

impl Taken {
    async fn may_send(&self, db: &Connection, channel: Id) -> Result<Sources, Failed> {
        let who = self.user_id;
        let sources = match (self.speaks, self.guild_id) {
            (Some(false), _) => Sources::NONE,
            (None, Some(_)) => may_send(place(db, channel, who).await?.map(|p| p.rights).unwrap_or_default(), self.quiet),
            _ => Sources::ALL,
        };
        left_to_one(db, who, sources).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::calls::{leave_what_is_closed, take_out};
    use crate::livekit::Settings;
    use crate::outside::Outside;
    use crate::scene::Scene;
    use crate::speaking::go_by_rights;
    use http_body_util::{BodyExt as _, Full};
    use hyper::body::Incoming;
    use hyper::server::conn::http1;
    use hyper::service::service_fn;
    use hyper::{Request, Response};
    use hyper_util::rt::TokioIo;
    use serde_json::{Value, json};
    use std::collections::BTreeMap;
    use std::convert::Infallible;
    use tokio::net::TcpListener;
    use tokio::sync::Barrier;
    use tokio::time::timeout;

    const B: Id = Id(7902);
    const CALL: Id = Id(7911);
    const STAGE: Id = Id(7912);
    const DM: Id = Id(7910);

    /// A's server, and B in it.
    const THERE: [&str; 5] = [
        "INSERT INTO users (id, email, username, display_name, password_hash) SELECT n, n || '@x', 'u' || n, 'u', 'x' FROM unnest('{7901,7902}'::int8[]) n",
        "INSERT INTO guilds (id, name, owner_id) VALUES (7900, 'g', 7901)",
        "INSERT INTO guild_members (guild_id, user_id) VALUES (7900, 7901), (7900, 7902)",
        "INSERT INTO roles (id, guild_id, name, permissions) VALUES (7900, 7900, 'everyone', (1 << 1) + (1 << 23) + (1 << 24) + (1 << 30))",
        "INSERT INTO channels (id, guild_id, type) VALUES (7910, NULL, 'dm'), (7911, 7900, 'guild_voice'), (7912, 7900, 'guild_stage')",
    ];
    const GONE: [&str; 3] = ["DELETE FROM guilds WHERE id = 7900", "DELETE FROM channels WHERE id = 7910", "DELETE FROM users WHERE id IN (7901, 7902)"];
    const IN_THE_CALL: &str = "INSERT INTO voice_states (user_id, channel_id, guild_id, session_id) VALUES (7902, 7911, 7900, 'b')";

    const AT_THE_STAGE: &str = "INSERT INTO stage_participants (channel_id, user_id) VALUES (7912, 7902)";

    /// A LiveKit that only knows who is in which room, and what they may send.
    /// Whoever may do something else from now on, or has to go, counts.
    #[derive(Default)]
    struct StandIn {
        rooms: BTreeMap<String, BTreeMap<String, Value>>,
        /// It doesn't say who is in there.
        silent_about: String,
        /// When it is told to put somebody out: waits here twice.
        held: Option<Arc<Barrier>>,
        told: usize,
        looks: usize,
    }

    type Rooms = Arc<Mutex<StandIn>>;

    async fn answer(rooms: Rooms, request: Request<Incoming>) -> Result<Response<Full<bytes::Bytes>>, Infallible> {
        let method = request.uri().path().rsplit('/').next().unwrap().to_owned();
        let asked: Value = serde_json::from_slice(&request.into_body().collect().await.unwrap().to_bytes()).unwrap();
        let held = Some(()).filter(|()| method == "RemoveParticipant").and_then(|()| rooms.lock().unwrap().held.take());
        if let Some(held) = held {
            held.wait().await;
            held.wait().await;
        }
        let mut rooms = rooms.lock().unwrap();
        if method == "ListParticipants" && asked["room"] == *rooms.silent_about {
            return Ok(Response::builder().status(500).body("{}".into()).unwrap());
        }
        let there = rooms.rooms.entry(asked["room"].as_str().unwrap_or_default().to_owned()).or_default();
        let who = asked["identity"].as_str().unwrap_or_default();
        let says = match &*method {
            "ListParticipants" => json!({ "participants": there.iter().map(|(who, may)| json!({ "identity": who, "permission": may })).collect::<Vec<_>>() }),
            "ListRooms" => {
                rooms.looks += 1;
                json!({ "rooms": rooms.rooms.iter().filter(|(_, there)| !there.is_empty()).map(|(name, _)| json!({ "name": name })).collect::<Vec<_>>() })
            }
            _ if !there.contains_key(who) => return Ok(Response::builder().status(404).body("{}".into()).unwrap()),
            _ => {
                if method == "RemoveParticipant" { there.remove(who) } else { there.insert(who.to_owned(), asked["permission"].clone()) };
                rooms.told += 1;
                json!({})
            }
        };
        Ok(Response::new(says.to_string().into()))
    }

    /// Where it is looked every few milliseconds.
    async fn scene(more: &[&'static str]) -> Option<(Scene, Rooms)> {
        let mut scene = Scene::with(&GONE, &THERE).await?;
        scene.run(more).await;
        let (rooms, listener) = (Rooms::default(), TcpListener::bind("127.0.0.1:0").await.unwrap());
        let address = format!("ws://{}", listener.local_addr().unwrap());
        let theirs = rooms.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let rooms = theirs.clone();
                tokio::spawn(http1::Builder::new().serve_connection(TokioIo::new(stream), service_fn(move |request| answer(rooms.clone(), request))));
            }
        });
        let set_up = zk_core::settings::Settings::new(|name| match name {
            "LIVEKIT_WS_URL" => Some(address.clone()),
            _ => name.starts_with("LIVEKIT_API_").then(|| "x".to_owned()),
        });
        let app = Arc::get_mut(&mut scene.app).unwrap();
        app.livekit = LiveKit::new(Settings::read(&set_up).unwrap(), Arc::new(Outside::new(None)));
        app.old_passes.every = Duration::from_millis(10);
        Some((scene, rooms))
    }

    fn seat(channel: Id) -> Seat {
        Seat { user_id: B, channel_id: channel, guild_id: Some(Id(7900)).filter(|_| channel != DM) }
    }

    /// Until it was looked twice from now on, if anybody looks.
    async fn looked(scene: &Scene, rooms: &Rooms) {
        let before = rooms.lock().unwrap().looks;
        let twice = async {
            while !scene.app.old_passes.at().is_empty() && rooms.lock().unwrap().looks < before + 2 {
                sleep(Duration::from_millis(5)).await;
            }
        };
        timeout(Duration::from_secs(5), twice).await.expect("nobody looks");
    }

    /// B goes into a room with a pass that says `may`. What it is after a while,
    /// and whether LiveKit was told something.
    async fn goes_in(scene: &Scene, rooms: &Rooms, channel: Id, may: Sources) -> (Option<Sources>, bool) {
        let name = room(seat(channel).guild_id, channel);
        let said = json!({ "canPublish": may != Sources::NONE, "canPublishSources": if may == Sources::MICROPHONE { json!(["MICROPHONE"]) } else { json!([]) } });
        let before = {
            let mut rooms = rooms.lock().unwrap();
            rooms.rooms.insert(name.clone(), [(B.to_string(), said)].into());
            rooms.told
        };
        looked(scene, rooms).await;
        let rooms = rooms.lock().unwrap();
        let now = rooms.rooms[&name].get(&B.to_string()).map(|may| match (&may["canPublish"], &may["canPublishSources"]) {
            (Value::Bool(false), _) => Sources::NONE,
            (_, Value::Array(some)) if !some.is_empty() => Sources::MICROPHONE,
            _ => Sources::ALL,
        });
        (now, rooms.told > before)
    }

    /// Thrown out of the server, for example. Each time they come in they get a
    /// pass that is good for longer.
    #[tokio::test]
    async fn whoever_has_left_is_put_out_again_and_again() {
        let Some((scene, rooms)) = scene(&[IN_THE_CALL, AT_THE_STAGE]).await else { return };
        take_out(&scene.app, &scene.app.db.connection().await.unwrap(), Id(7900), B).await.unwrap();
        look_after(&scene.app, &[seat(DM)]);
        scene.app.tasks.ended().await;
        for channel in [CALL, STAGE, DM] {
            for _ in 0..3 {
                scene.app.old_passes.at().get_mut(&(B, channel)).unwrap().until = Instant::now() + Duration::from_secs(9);
                assert_eq!(goes_in(&scene, &rooms, channel, Sources::NONE).await, (None, true), "{channel}");
                assert!(scene.app.old_passes.at()[&(B, channel)].until > Instant::now() + GOOD_FOR - Duration::from_secs(1));
            }
        }
        // Let in again: nobody has to look any more.
        scene.run(&[IN_THE_CALL]).await;
        assert_eq!(goes_in(&scene, &rooms, CALL, Sources::ALL).await, (Some(Sources::ALL), false));
        assert!(!scene.app.old_passes.has(B, CALL) && scene.app.old_passes.has(B, STAGE));
        // Until the last one has run out.
        for old in scene.app.old_passes.at().values_mut() {
            old.until = Instant::now();
        }
        looked(&scene, &rooms).await;
        assert!(scene.app.old_passes.at().is_empty());
        assert_eq!(goes_in(&scene, &rooms, STAGE, Sources::NONE).await, (Some(Sources::NONE), false));
        // Then it begins anew. LiveKit doesn't say who is in one of the rooms.
        rooms.lock().unwrap().silent_about = room(Some(Id(7900)), CALL);
        look_after(&scene.app, &[seat(CALL), seat(STAGE)]);
        looked(&scene, &rooms).await;
        assert!(rooms.lock().unwrap().rooms[&room(Some(Id(7900)), STAGE)].is_empty() && scene.app.old_passes.has(B, CALL));
        rooms.lock().unwrap().silent_about.clear();
        looked(&scene, &rooms).await;
        assert!(!scene.app.old_passes.has(B, CALL));
        scene.ends().await;
    }

    /// They may listen, and with the pass from before they could speak.
    #[tokio::test]
    async fn whoever_is_muted_and_comes_in_again_stays_mute() {
        let Some((scene, rooms)) = scene(&["UPDATE users SET muted_at = now() WHERE id = 7902"]).await else { return };
        for (channel, sits_down, stands_up) in [
            (CALL, IN_THE_CALL, "DELETE FROM voice_states WHERE user_id = 7902"),
            (DM, "INSERT INTO voice_states (user_id, channel_id, session_id) VALUES (7902, 7910, 'b')", "DELETE FROM voice_states WHERE user_id = 7902"),
            (STAGE, AT_THE_STAGE, "DELETE FROM stage_participants WHERE user_id = 7902"),
        ] {
            look_after(&scene.app, &[seat(channel)]);
            scene.run(&[sits_down]).await;
            for _ in 0..2 {
                assert_eq!(goes_in(&scene, &rooms, channel, Sources::ALL).await, (Some(Sources::NONE), true), "{channel}");
                assert_eq!(goes_in(&scene, &rooms, channel, Sources::NONE).await, (Some(Sources::NONE), false), "{channel}");
            }
            scene.run(&[stands_up]).await;
            assert_eq!(goes_in(&scene, &rooms, channel, Sources::NONE).await, (None, true), "{channel}");
        }
        scene.ends().await;
    }

    /// In a server, where a right can be taken from somebody in the middle of a
    /// call, or in the moment in which they come in.
    #[tokio::test]
    async fn whoever_has_lost_a_right_stays_without_it() {
        let Some((scene, rooms)) = scene(&[IN_THE_CALL]).await else { return };
        let may = async |rights: &'static str| {
            scene.run(&[rights]).await;
            go_by_rights(&scene.app, Id(7900));
            sleep(Duration::from_millis(50)).await;
            scene.app.tasks.ended().await;
        };
        const ALL: &str = "UPDATE roles SET permissions = (1 << 1) + (1 << 23) + (1 << 24) + (1 << 30) WHERE id = 7900";
        const NO_STREAM: &str = "UPDATE roles SET permissions = (1 << 1) + (1 << 23) + (1 << 24) WHERE id = 7900";
        const NO_WORD: &str = "UPDATE roles SET permissions = (1 << 1) + (1 << 23) + (1 << 30) WHERE id = 7900";
        may(ALL).await;
        assert_eq!(goes_in(&scene, &rooms, CALL, Sources::ALL).await, (Some(Sources::ALL), false));
        assert!(!scene.app.old_passes.has(B, CALL));
        may(NO_STREAM).await;
        for _ in 0..2 {
            assert_eq!(goes_in(&scene, &rooms, CALL, Sources::ALL).await, (Some(Sources::MICROPHONE), true));
            assert_eq!(goes_in(&scene, &rooms, CALL, Sources::MICROPHONE).await, (Some(Sources::MICROPHONE), false));
        }
        may(NO_WORD).await;
        assert_eq!(goes_in(&scene, &rooms, CALL, Sources::MICROPHONE).await, (Some(Sources::NONE), true));
        may(ALL).await;
        assert_eq!(goes_in(&scene, &rooms, CALL, Sources::ALL).await, (Some(Sources::ALL), false));
        // Not in there yet.
        rooms.lock().unwrap().rooms.clear();
        may(NO_WORD).await;
        assert_eq!(goes_in(&scene, &rooms, CALL, Sources::ALL).await, (Some(Sources::NONE), true));
        may(ALL).await;
        scene.run(&["UPDATE channels SET voice_disabled = true WHERE id = 7911", AT_THE_STAGE]).await;
        for channel in [CALL, STAGE] {
            look_after(&scene.app, &[seat(channel)]);
            assert_eq!(goes_in(&scene, &rooms, channel, Sources::ALL).await, (Some(Sources::NONE), true), "{channel}");
        }
        scene.run(&["UPDATE stage_participants SET is_speaker = true WHERE user_id = 7902"]).await;
        assert_eq!(goes_in(&scene, &rooms, STAGE, Sources::ALL).await, (Some(Sources::ALL), false));
        // Nor may they come in any more.
        scene.run(&["UPDATE roles SET permissions = 2 WHERE id = 7900"]).await;
        leave_what_is_closed(&scene.app, Id(7900), None).await.unwrap();
        for channel in [CALL, STAGE] {
            assert_eq!(goes_in(&scene, &rooms, channel, Sources::NONE).await, (None, true), "{channel}");
        }
        scene.ends().await;
    }
    /// LiveKit is just putting somebody else out.
    #[tokio::test]
    async fn whoever_is_silenced_during_a_look_is_not_forgotten() {
        let Some((scene, rooms)) = scene(&[IN_THE_CALL]).await else { return };
        let (name, held) = (room(Some(Id(7900)), CALL), Arc::new(Barrier::new(2)));
        let there = ["7901", "7902"].map(|who| (who.to_owned(), json!({ "canPublish": true })));
        rooms.lock().unwrap().rooms.insert(name.clone(), there.into());
        rooms.lock().unwrap().held = Some(held.clone());
        look_after(&scene.app, &[Seat { user_id: Id(7901), ..seat(CALL) }, seat(CALL)]);
        held.wait().await;
        scene.run(&["UPDATE users SET muted_at = now() WHERE id = 7902"]).await;
        look_after(&scene.app, &[seat(CALL)]);
        held.wait().await;
        looked(&scene, &rooms).await;
        assert_eq!(rooms.lock().unwrap().rooms[&name].iter().map(|(who, may)| (&**who, &may["canPublish"])).collect::<Vec<_>>(), [("7902", &json!(false))]);
        scene.ends().await;
    }
}
