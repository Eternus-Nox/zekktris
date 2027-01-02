//! What LiveKit says: rooms, and who is in them. By the rules of
//! protobuf.dev/programming-guides/json: what is zero or empty may be missing, large
//! numbers are texts, and one of several things is a name.

use super::{Failed, NAMES, Sources};
use serde::Deserialize;
use serde_json::Value;
use serde_json::value::RawValue;
use std::collections::HashMap;
use zk_core::db::Millis;

/// A room with people in it. An empty one stays for a moment.
#[derive(Debug)]
pub struct Room {
    pub name: String,
    pub people: u32,
    /// So many of them are heard or seen.
    pub publishers: u32,
    pub is_recorded: bool,
    pub since: Option<Millis>,
}

/// Somebody in a room, or something. Where they connect from is nobody's business.
#[derive(Debug)]
pub struct Person {
    pub identity: String,
    /// JOINING, JOINED, ACTIVE, DISCONNECTED. Here and below a newer LiveKit may
    /// know more.
    pub state: String,
    /// STANDARD, AGENT, EGRESS, …
    pub kind: String,
    pub is_publisher: bool,
    pub since: Option<Millis>,
    pub tracks: Vec<Track>,
    /// What they may send.
    pub sources: Sources,
}

#[derive(Debug)]
pub struct Track {
    /// AUDIO, VIDEO, DATA
    pub kind: String,
    /// One of `NAMES`, or UNKNOWN.
    pub source: String,
    pub is_muted: bool,
    /// NONE, GCM, CUSTOM
    pub encryption: String,
    /// 0 if whoever sends it didn't say.
    pub width: u32,
    pub height: u32,
}

/// What it says, by name. With thousands of people in a room that is a lot, so
/// it stays where it is.
pub type Message<'a> = HashMap<&'a str, &'a RawValue>;

pub fn message(answer: &[u8]) -> Result<Message<'_>, Failed> {
    serde_json::from_slice(answer).map_err(|_| Failed::NotLiveKit)
}

/// What is zero or empty may be missing. LiveKit writes the names of the .proto
/// files (joined_at). The JSON rules have others (joinedAt), and want a reader
/// to take both.
pub fn read<'a, T: Deserialize<'a>>(message: &Message<'a>, field: &'static str) -> Result<Option<T>, Failed> {
    let mut parts = field.split('_');
    let first = parts.next().unwrap_or_default().to_owned();
    let other = parts.fold(first, |name, part| name + &part[..1].to_uppercase() + &part[1..]);
    let said = [field, &other].into_iter().filter_map(|name| message.get(name)).find(|value| value.get() != "null");
    said.map(|value| serde_json::from_str(value.get()).map_err(|_| Failed::Unreadable(field))).transpose()
}

/// The name of one of several things, or its number where the server doesn't
/// know the name.
fn read_name(message: &Message, field: &'static str, zero: &str) -> Result<String, Failed> {
    let name: Option<Value> = read(message, field)?;
    match name {
        None => Ok(zero.to_owned()),
        Some(Value::String(name)) => Ok(name),
        Some(Value::Number(number)) if number.is_i64() => Ok(number.to_string()),
        _ => Err(Failed::Unreadable(field)),
    }
}

/// It says so in seconds and in milliseconds, and older ones only in seconds.
/// Large numbers are texts.
fn read_time(message: &Message, seconds: &'static str, milliseconds: &'static str) -> Result<Option<Millis>, Failed> {
    let number = |field| match read::<String>(message, field)? {
        Some(digits) => digits.parse::<i64>().map_err(|_| Failed::Unreadable(field)),
        None => Ok(0),
    };
    let (seconds, milliseconds) = (number(seconds)?, number(milliseconds)?);
    let at = if milliseconds > 0 { milliseconds } else { seconds.saturating_mul(1000) };
    Ok((1..=LAST_TIME).contains(&at).then_some(Millis(at)))
}

/// The end of the year 9999. What is later isn't meant as a time.
const LAST_TIME: i64 = 253_402_300_799_999;

pub fn read_all<'a, T>(message: &Message<'a>, field: &'static str, each: impl Fn(&Message<'a>) -> Result<T, Failed>) -> Result<Vec<T>, Failed> {
    read::<Vec<Message>>(message, field)?.unwrap_or_default().iter().map(each).collect()
}

impl Room {
    pub fn read(m: &Message) -> Result<Room, Failed> {
        Ok(Room {
            name: read(m, "name")?.unwrap_or_default(),
            people: read(m, "num_participants")?.unwrap_or_default(),
            publishers: read(m, "num_publishers")?.unwrap_or_default(),
            is_recorded: read(m, "active_recording")?.unwrap_or_default(),
            since: read_time(m, "creation_time", "creation_time_ms")?,
        })
    }
}

impl Person {
    pub fn read(m: &Message) -> Result<Person, Failed> {
        Ok(Person {
            identity: read(m, "identity")?.unwrap_or_default(),
            state: read_name(m, "state", "JOINING")?,
            kind: read_name(m, "kind", "STANDARD")?,
            is_publisher: read(m, "is_publisher")?.unwrap_or_default(),
            since: read_time(m, "joined_at", "joined_at_ms")?,
            tracks: read_all(m, "tracks", Track::read)?,
            sources: read::<Message>(m, "permission")?.map_or(Ok(Sources::NONE), |may| Sources::read(&may))?,
        })
    }
}

impl Track {
    fn read(m: &Message) -> Result<Track, Failed> {
        Ok(Track {
            kind: read_name(m, "type", "AUDIO")?,
            source: read_name(m, "source", "UNKNOWN")?,
            is_muted: read(m, "muted")?.unwrap_or_default(),
            encryption: read_name(m, "encryption", "NONE")?,
            width: read(m, "width")?.unwrap_or_default(),
            height: read(m, "height")?.unwrap_or_default(),
        })
    }
}

impl Sources {
    fn read(may: &Message) -> Result<Sources, Failed> {
        let may_send: bool = read(may, "can_publish")?.unwrap_or_default();
        let named: Vec<Value> = read(may, "can_publish_sources")?.unwrap_or_default();
        Ok(match may_send {
            false => Sources::NONE,
            true if named.is_empty() => Sources::ALL,
            true => named.iter().fold(Sources::NONE, |all, name| {
                let known = NAMES.iter().position(|n| name == n).map(|i| Sources(1 << i));
                all.and(known.unwrap_or(Sources::OTHER))
            }),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// LiveKit leaves out what is zero or empty, and one that is newer than we
    /// may know more sources.
    #[test]
    fn reads_who_may_send_what() {
        let sources = |json: &str| Sources::read(&message(json.as_bytes()).unwrap()).unwrap();
        assert_eq!(sources("{}"), Sources::NONE);
        assert_eq!(sources(r#"{"can_subscribe":true,"can_publish":true}"#), Sources::ALL);
        assert_eq!(sources(r#"{"canPublish":true,"canPublishSources":["MICROPHONE"]}"#), Sources::MICROPHONE);
        assert_eq!(sources(r#"{"can_publish":false,"can_publish_sources":["CAMERA"]}"#), Sources::NONE);
        assert_eq!(sources(r#"{"can_publish":true,"can_publish_sources":null}"#), Sources::ALL);
        let all = r#"{"can_publish":true,"can_publish_sources":["SCREEN_SHARE_AUDIO","CAMERA","SCREEN_SHARE","MICROPHONE"]}"#;
        assert_eq!(sources(all), Sources::ALL);
        let more = sources(r#"{"can_publish":true,"can_publish_sources":["MICROPHONE",7]}"#);
        assert!(Sources::MICROPHONE.within(more) && !more.within(Sources::ALL));
    }

    #[test]
    fn says_which_field_it_cannot_read() {
        let room = |json: &str| Room::read(&message(json.as_bytes()).unwrap());
        let person = |json: &str| Person::read(&message(json.as_bytes()).unwrap());
        for (json, field) in [
            (r#"{"name":5}"#, "name"), (r#"{"num_participants":"5"}"#, "num_participants"), (r#"{"num_publishers":-1}"#, "num_publishers"),
            (r#"{"activeRecording":1}"#, "active_recording"), (r#"{"creation_time":5}"#, "creation_time"), (r#"{"creation_time_ms":"soon"}"#, "creation_time_ms"),
        ] {
            assert_eq!(room(json).unwrap_err(), Failed::Unreadable(field), "{json}");
        }
        for (json, field) in [
            (r#"{"state":1.5}"#, "state"), (r#"{"tracks":{}}"#, "tracks"), (r#"{"tracks":[null]}"#, "tracks"), (r#"{"tracks":[{"source":true}]}"#, "source"),
            (r#"{"permission":"x"}"#, "permission"), (r#"{"permission":{"can_publish_sources":"CAMERA"}}"#, "can_publish_sources"),
        ] {
            assert_eq!(person(json).unwrap_err(), Failed::Unreadable(field), "{json}");
        }
        let both = room(r#"{"num_participants":null,"numParticipants":2,"creation_time":"5","creationTimeMs":"253402300800000"}"#).unwrap();
        assert_eq!((both.people, both.since), (2, None));
    }
}
