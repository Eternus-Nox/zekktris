//! Who is in a call at this moment (apps/api/src/services/livekitLive.ts): those that
//! LiveKit sees, next to those that we think are there. Where the two don't agree
//! something is wrong. A ghost has left, and we don't know. An orphan is there, and we
//! don't know either: nobody can put them out.
//!
//! It only looks. Whoever put somebody out of LiveKit alone would make a ghost of them.

use super::diagnosis::{rooms, what_is_wrong};
use crate::request::{Answer, Cx, ok_with};
use crate::staff::Staff;
use serde::Serialize;
use std::cmp::Reverse;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use tokio::sync::{self, Semaphore};
use tokio::time::{Instant, timeout};
use zk_app::app::App;
use zk_app::livekit::{self, ForUs, PATIENCE, Person, Room, Track};
use zk_core::db::{Failed, Json, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;
use zk_core::time::unix_ms;

/// The page asks every ten seconds, several people may have it open, and LiveKit may be
/// slow. So they all get the same: what is being found out, or what was a moment ago.
const GOOD_FOR: Duration = Duration::from_secs(2);
/// For all of it, also when the database hangs.
const LONGEST: Duration = Duration::from_secs(15);
/// For LiveKit. It isn't asked any more what it may not answer in time.
const FOR_LIVEKIT: Duration = Duration::from_secs(7);
const AT_ONCE: usize = 6;
/// Who is there is only looked up for the fullest rooms. Some more are shown, and of the
/// rest only how many there are.
const LOOKED_INTO: usize = 40;
const MOST_ROOMS: usize = 120;
/// Of those that LiveKit knows nothing about.
const MOST_GHOST_ROOMS: usize = 40;
/// For more of them there are only numbers.
const MOST_NAMES: usize = 500;

pub async fn live(cx: &Cx, me: Staff) -> Answer {
    static LAST: sync::Mutex<Option<(Instant, Arc<Json>)>> = sync::Mutex::const_new(None);
    // It may take long, and leaves a line behind.
    cx.stays_ours();
    let mut last = LAST.lock().await;
    let found = match &*last {
        Some((since, found)) if since.elapsed() < GOOD_FOR => found.clone(),
        _ => {
            let found = Arc::new(look(&cx.app()).await?);
            *last = Some((Instant::now(), found.clone()));
            found
        }
    };
    drop(last);
    if is_worth_a_line(me.who) {
        me.note_of_server(cx, "staff_observe", "Viewed the live voice monitor").await;
    }
    ok_with("live", &*found)
}

/// Once in ten minutes, or there would be nothing else in the log.
fn is_worth_a_line(who: Id) -> bool {
    static WRITTEN: Mutex<BTreeMap<Id, Instant>> = Mutex::new(BTreeMap::new());
    let mut written = WRITTEN.lock().unwrap_or_else(PoisonError::into_inner);
    written.retain(|_, at| at.elapsed() < Duration::from_secs(10 * 60));
    let is_new = !written.contains_key(&who);
    if is_new {
        written.insert(who, Instant::now());
    }
    is_new
}

// ── What is shown ───────────────────────────────────────────────────────────

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct Live<'a> {
    status: &'static str,
    error: Option<String>,
    http_url: Option<&'a str>,
    rooms: Vec<Seen<'a>>,
    rooms_truncated: usize,
    app_only_rooms_truncated: usize,
    totals: Totals,
    took_ms: u128,
    generated_at: Option<Millis>,
}

/// Of everything, also of what isn't shown.
#[derive(Serialize, Default)]
struct Totals {
    rooms: usize,
    participants: u64,
    publishers: u64,
    ghosts: usize,
    orphans: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Seen<'a> {
    name: &'a str,
    scope: &'static str,
    channel_id: Option<Id>,
    guild_id: Option<Id>,
    /// None for a DM, and if the channel is gone: then something is wrong.
    channel_name: Option<&'a str>,
    guild_name: Option<&'a str>,
    created_at: Option<Millis>,
    participant_count: u32,
    publisher_count: u32,
    app_count: usize,
    recording: bool,
    participants_state: &'static str,
    participants_error: Option<&'a str>,
    participants: Vec<Participant<'a>>,
    ghosts: Vec<Ghost<'a>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Participant<'a> {
    identity: &'a str,
    /// `None`: whoever that is, it is none of our people.
    user: Option<&'a User>,
    state: &'static str,
    kind: &'static str,
    publishing: bool,
    connected_at: Option<Millis>,
    tracks: Vec<Sent>,
    sync: &'static str,
}

/// What somebody sends. Not the name of their camera, which LiveKit knows as well.
#[derive(Serialize)]
struct Sent {
    source: &'static str,
    kind: &'static str,
    muted: bool,
    encrypted: bool,
    width: Option<u32>,
    height: Option<u32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Ghost<'a> {
    user: Option<&'a User>,
    identity: String,
    app_joined_at: Millis,
    self_mute: bool,
    self_deaf: bool,
}

// ── What we think ───────────────────────────────────────────────────────────

row! {
    struct Seat { user_id: Id, channel_id: Id, guild_id: Option<Id>, self_mute: bool, self_deaf: bool, joined_at: Millis }
}
row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct User { id: Id, username: String, display_name: Option<String>, avatar_url: Option<String>, deleted: bool }
}
row! {
    struct Place { id: Id, name: Option<String>, guild_name: Option<String> }
}

/// As many as there are people in calls.
const SEATS: Query = Query {
    name: "who is in a call",
    sql: "SELECT user_id, channel_id, guild_id, self_mute, self_deaf, joined_at FROM voice_states",
};
const USERS: Query = Query {
    name: "people in calls",
    sql: "SELECT id, username, display_name, avatar_url, deleted_at IS NOT NULL AS deleted FROM users WHERE id = ANY($1)",
};
const PLACES: Query = Query {
    name: "channels with a call",
    sql: "SELECT channels.id, channels.name, guilds.name AS guild_name FROM channels LEFT JOIN guilds ON guilds.id = guild_id WHERE channels.id = ANY($1)",
};

// ── Finding out ─────────────────────────────────────────────────────────────

async fn look(app: &Arc<App>) -> Result<Json, Failed> {
    let (began, us) = (Instant::now(), app.calls.for_us.as_ref().filter(|_| app.calls.has_key));
    let shown = |live: Live| {
        let http_url = app.calls.for_us.as_ref().and_then(|us| us.address.as_deref());
        Json::of(&Live { http_url, took_ms: began.elapsed().as_millis(), generated_at: Some(Millis(unix_ms() as i64)), ..live })
    };
    let Some(us) = us else { return Ok(shown(Live { status: "unconfigured", ..Live::default() })) };
    let compared = async {
        match rooms(app, us, PATIENCE).await {
            Ok(rooms) => compared(app, us, rooms, began, shown).await,
            Err(why) => Ok(shown(Live { status: "error", error: Some(why), ..Live::default() })),
        }
    };
    match timeout(LONGEST, compared).await {
        Ok(Err(why)) if !why.passes() => Err(why),
        Ok(Ok(found)) => Ok(found),
        _ => {
            let why = format!(
                "Gave up on this reading after {}s. Every media-server call is individually time-boxed, so a stall this long points at the database read behind them rather than at the SFU. Refresh to try again.",
                LONGEST.as_secs()
            );
            Ok(shown(Live { status: "error", error: Some(why), ..Live::default() }))
        }
    }
}

async fn compared(app: &Arc<App>, us: &ForUs, mut rooms: Vec<Room>, began: Instant, shown: impl Fn(Live) -> Json) -> Result<Json, Failed> {
    rooms.sort_by_key(|room| Reverse(room.people));
    let rosters = rosters(app, us, &rooms, began).await;
    let seats = by_room(app.db.all(&SEATS, []).await?);
    // LiveKit gives up a room when the last one leaves. So most ghosts are in one that it
    // doesn't know any more.
    let known: HashSet<&str> = rooms.iter().map(|room| &*room.name).collect();
    let mut ghostly: Vec<&(String, Vec<Seat>)> = seats.iter().filter(|(name, _)| !known.contains(name.as_str())).collect();
    ghostly.sort_by_key(|(_, seats)| Reverse(seats.len()));
    let (ghostly, more) = ghostly.split_at(ghostly.len().min(MOST_GHOST_ROOMS));

    let names = rooms.iter().take(MOST_ROOMS).map(|room| &*room.name).chain(ghostly.iter().map(|(name, _)| &**name));
    let channels: Vec<Id> = names.filter_map(|name| about(name).2).collect();
    let there = rosters.iter().filter_map(Roster::people).flatten().filter_map(|person| Id::parse(&person.identity));
    let mut wanted = HashSet::new();
    let people = there.chain(seats.iter().flat_map(|(_, seats)| seats).map(|seat| seat.user_id)).filter(|id| wanted.insert(*id));
    let people: Vec<Id> = people.take(MOST_NAMES).collect();
    let db = app.db.connection().await?;
    let people: Vec<User> = db.all(&USERS, [(&people, Type::INT8_ARRAY)]).await?;
    let places: Vec<Place> = db.all(&PLACES, [(&channels, Type::INT8_ARRAY)]).await?;
    drop(db);

    let ours = Ours {
        seats: seats.iter().map(|(name, seats)| (&**name, &**seats)).collect(),
        people: people.into_iter().map(|user| (user.id.to_string(), user)).collect(),
        places: places.into_iter().map(|place| (place.id, place)).collect(),
    };
    let nobody = Roster::Read(Vec::new());
    let mut seen: Vec<Seen> = rooms.iter().zip(&rosters).map(|(room, roster)| ours.seen(&room.name, Some(room), roster)).collect();
    seen.extend(ghostly.iter().map(|(name, _)| ours.seen(name, None, &nobody)));
    let totals = Totals {
        rooms: rooms.len(),
        participants: rooms.iter().map(|room| u64::from(room.people)).sum(),
        publishers: rooms.iter().map(|room| u64::from(room.publishers)).sum(),
        ghosts: seen.iter().map(|room| room.ghosts.len()).chain(more.iter().map(|(_, seats)| seats.len())).sum(),
        orphans: seen.iter().flat_map(|room| &room.participants).filter(|person| person.sync == ORPHAN).count(),
    };
    Ok(shown(Live {
        status: "ok",
        rooms: seen,
        rooms_truncated: rooms.len().saturating_sub(MOST_ROOMS),
        app_only_rooms_truncated: more.len(),
        totals,
        ..Live::default()
    }))
}

/// Each room with a seat in it, in the order of the rows.
fn by_room(seats: Vec<Seat>) -> Vec<(String, Vec<Seat>)> {
    let (mut rooms, mut places) = (Vec::<(String, Vec<Seat>)>::new(), HashMap::new());
    for seat in seats {
        let name = livekit::room(seat.guild_id, seat.channel_id);
        let at = *places.entry(name.clone()).or_insert(rooms.len());
        if at == rooms.len() {
            rooms.push((name, Vec::new()));
        }
        rooms[at].1.push(seat);
    }
    rooms
}

/// Who is in a room, or why we don't know.
enum Roster {
    Read(Vec<Person>),
    Wrong(String),
    TooLate,
    LeftOut,
}

impl Roster {
    fn people(&self) -> Option<&Vec<Person>> {
        match self {
            Roster::Read(people) => Some(people),
            _ => None,
        }
    }

    fn state(&self) -> &'static str {
        match self {
            Roster::Read(_) => "ok",
            Roster::Wrong(_) => "error",
            Roster::TooLate => "deadline",
            Roster::LeftOut => "skipped",
        }
    }
}

/// One for each room that is shown.
async fn rosters(app: &Arc<App>, us: &ForUs, rooms: &[Room], began: Instant) -> Vec<Roster> {
    let (places, mut asked) = (Arc::new(Semaphore::new(AT_ONCE)), Vec::new());
    for room in rooms.iter().take(LOOKED_INTO) {
        let place = places.clone().acquire_owned().await;
        if began.elapsed() + PATIENCE > FOR_LIVEKIT {
            break;
        }
        let (app, name) = (app.clone(), room.name.clone());
        asked.push(tokio::spawn(async move {
            let _place = place;
            match &app.livekit {
                Some(livekit) => livekit.people(&name).await,
                None => Ok(Vec::new()),
            }
        }));
    }
    let mut rosters = Vec::new();
    for one in asked {
        rosters.push(match one.await {
            Ok(Ok(people)) => Roster::Read(people),
            Ok(Err(why)) => Roster::Wrong(what_is_wrong(&why, us)),
            Err(_) => Roster::TooLate,
        });
    }
    rosters.resize_with(rooms.len().min(LOOKED_INTO), || Roster::TooLate);
    rosters.resize_with(rooms.len().min(MOST_ROOMS), || Roster::LeftOut);
    rosters
}

// ── Putting it side by side ─────────────────────────────────────────────────

const ORPHAN: &str = "orphan";

struct Ours<'a> {
    /// By the name of the room.
    seats: HashMap<&'a str, &'a [Seat]>,
    /// By their id as LiveKit has it: that is a text, and may be anything.
    people: HashMap<String, User>,
    places: HashMap<Id, Place>,
}

impl Ours<'_> {
    /// `None`: LiveKit doesn't know that room.
    fn seen<'a>(&'a self, name: &'a str, room: Option<&Room>, roster: &'a Roster) -> Seen<'a> {
        let (scope, guild_id, channel_id) = about(name);
        let place = channel_id.and_then(|id| self.places.get(&id));
        let seats = self.seats.get(name).copied().unwrap_or_default();
        let seated: HashSet<String> = seats.iter().map(|seat| seat.user_id.to_string()).collect();
        let there: HashSet<&str> = roster.people().into_iter().flatten().map(|person| &*person.identity).collect();
        // Who doesn't know who is there can't say who isn't.
        let ghosts = seats.iter().filter(|_| roster.people().is_some()).map(|seat| (seat, seat.user_id.to_string())).filter(|(_, id)| !there.contains(&**id));
        Seen {
            name,
            scope,
            channel_id,
            guild_id,
            channel_name: place.and_then(|place| place.name.as_deref()),
            guild_name: place.and_then(|place| place.guild_name.as_deref()),
            created_at: room.and_then(|room| room.since),
            participant_count: room.map_or(0, |room| room.people),
            publisher_count: room.map_or(0, |room| room.publishers),
            app_count: seats.len(),
            recording: room.is_some_and(|room| room.is_recorded),
            participants_state: roster.state(),
            participants_error: if let Roster::Wrong(why) = roster { Some(why) } else { None },
            participants: roster.people().into_iter().flatten().map(|person| self.participant(person, seated.contains(&person.identity))).collect(),
            ghosts: ghosts
                .map(|(seat, identity)| Ghost {
                    user: self.people.get(&identity),
                    identity,
                    app_joined_at: seat.joined_at,
                    self_mute: seat.self_mute,
                    self_deaf: seat.self_deaf,
                })
                .collect(),
        }
    }

    fn participant<'a>(&'a self, person: &'a Person, has_seat: bool) -> Participant<'a> {
        let state = one_of(&person.state, &["joined", "active", "disconnected"], "joining");
        let kind = one_of(&person.kind, &["standard", "ingress", "egress", "sip", "agent"], "other");
        // What records a call, or answers in it, never has a seat. And whoever is leaving
        // gives theirs up first.
        let is_orphan = kind == "standard" && state != "disconnected" && !has_seat;
        Participant {
            identity: &person.identity,
            user: self.people.get(&person.identity),
            state,
            kind,
            publishing: person.is_publisher,
            connected_at: person.since,
            tracks: person.tracks.iter().map(sent).collect(),
            sync: if is_orphan { ORPHAN } else { "ok" },
        }
    }
}

fn sent(track: &Track) -> Sent {
    let kind = one_of(&track.kind, &["audio", "video"], "data");
    let declared = |size: u32| Some(size).filter(|size| kind == "video" && *size > 0);
    Sent {
        source: match &*track.source {
            "MICROPHONE" => "microphone",
            "CAMERA" => "camera",
            "SCREEN_SHARE" => "screen",
            "SCREEN_SHARE_AUDIO" => "screen_audio",
            _ => "unknown",
        },
        kind,
        muted: track.is_muted,
        encrypted: track.encryption != "NONE",
        width: declared(track.width),
        height: declared(track.height),
    }
}

/// LiveKit's word for something, in small letters. A newer one may know more.
fn one_of(word: &str, known: &[&'static str], other: &'static str) -> &'static str {
    known.iter().copied().find(|known| known.to_uppercase() == word).unwrap_or(other)
}

/// What a room is for, by its name: the kind, the server, the channel. Also shown is one
/// that isn't ours.
fn about(name: &str) -> (&'static str, Option<Id>, Option<Id>) {
    let of_server = || {
        let (guild, channel) = name.strip_prefix('g')?.split_once("-c")?;
        Some((Id::parse(guild)?, Id::parse(channel)?))
    };
    let of_dm = || name.strip_prefix("dm-c").and_then(Id::parse);
    match (of_server(), of_dm()) {
        (Some((guild, channel)), _) => ("guild", Some(guild), Some(channel)),
        (_, Some(channel)) => ("dm", None, Some(channel)),
        _ => ("unknown", None, None),
    }
}
