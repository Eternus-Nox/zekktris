//! Messages on the event bus (Redis channel `zekktris:gateway`).
//!
//! The API publishes every event as one JSON text naming its audience. A
//! payload is never decoded here: its bytes go into the frame as they came,
//! which keeps half emoji, number formats and key order exactly as the apps
//! have always received them.

pub use zk_core::bus::{Audience, CHANNEL, OwnStatus};
use zk_core::id::Id;
use zk_core::json;
use serde::Deserialize;
use serde::de::Error as _;
use serde_json::value::RawValue;
use std::borrow::Cow;
use std::ops::Range;

/// Events for gateways, never for a client.
const SIGNAL_PREFIX: &str = "_zk.internal.";

#[derive(Deserialize)]
struct Envelope<'a> {
    #[serde(borrow)]
    i: Cow<'a, str>,
    #[serde(borrow)]
    t: Cow<'a, str>,
    #[serde(borrow, default)]
    d: Option<&'a RawValue>,
    #[serde(borrow, default)]
    a: Option<&'a RawValue>,
    #[serde(default)]
    n: Option<u64>,
}

/// One message, taken apart.
#[derive(Debug)]
pub struct Message {
    /// The process that published it.
    pub from: String,
    /// Its count of messages so far, this one included (absent from older
    /// API versions).
    pub count: Option<u64>,
    pub body: Body,
}

#[derive(Debug)]
pub enum Body {
    Event(Event),
    Signal(Signal),
    /// From a version after this one: another signal, or an event for people
    /// this one doesn't know how to find.
    Unknown,
}

/// Something for clients.
pub struct Event {
    pub name: Box<str>,
    pub audience: Audience,
    /// The payload is this part of `text`; none was sent if it is absent.
    text: String,
    data: Option<Range<usize>>,
}

impl Event {
    pub fn new(name: &str, audience: Audience, data: String) -> Event {
        Event { name: name.into(), audience, data: Some(0..data.len()), text: data }
    }

    pub fn data(&self) -> Option<&str> {
        self.data.clone().map(|r| &self.text[r])
    }

    /// Whose status it is about, if it is about one.
    pub fn subject(&self) -> Option<i64> {
        if let Audience::Presence { own: Some(own), .. } = &self.audience {
            return Some(own.user_id.0);
        }
        // From an API older than that part.
        let [user] = json::fields(self.data()?, ["user_id"])?;
        json::string(user?)?.parse().ok()
    }
}

/// Without what it says.
impl std::fmt::Debug for Event {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} for {:?}", self.name, self.audience)
    }
}

/// What changed for connections that are open.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Signal {
    GuildAdd { user: i64, guild: i64, channels: Vec<i64> },
    GuildRemove { user: i64, guild: i64 },
    GuildDrop { guild: i64 },
    DmAdd { users: Vec<i64>, channel: i64 },
    DmRemove { user: i64, channel: i64 },
    /// Who can see what has changed, for one member or for all.
    Viewability { guild: i64, user: Option<i64> },
    ForceDisconnect { user: i64 },
    /// A browser tab was closed.
    SessionDisconnect { user: i64, session: i64 },
    /// A DM was sent: note its delivery if its recipient is connected.
    DmDelivery { message: i64, channel: i64, author: i64, recipient: i64 },
    /// Nothing happened, and the count of messages says so. After the last one
    /// nothing will.
    Tick { last: bool },
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", rename_all_fields = "camelCase")]
enum Membership {
    GuildAdd {
        user_id: Id,
        guild_id: Id,
        #[serde(default)]
        viewable_channel_ids: Vec<Id>,
    },
    GuildRemove { user_id: Id, guild_id: Id },
    GuildDrop { guild_id: Id },
    DmAdd { user_ids: Vec<Id>, channel_id: Id },
    DmRemove { user_id: Id, channel_id: Id },
}

#[derive(Deserialize)]
#[serde(tag = "scope", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Viewability {
    Guild { guild_id: Id },
    User { guild_id: Id, user_id: Id },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Named {
    user_id: Id,
    session_id: Option<Id>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Delivery {
    message_id: Id,
    channel_id: Id,
    author_id: Id,
    recipient_id: Id,
}

#[derive(Deserialize)]
struct Tick {
    #[serde(default)]
    last: bool,
}

fn ids(v: Vec<Id>) -> Vec<i64> {
    v.into_iter().map(|i| i.0).collect()
}

fn signal(name: &str, data: Option<&str>) -> Result<Option<Signal>, serde_json::Error> {
    let data = data.unwrap_or("null");
    Ok(Some(match name {
        "membership" => match serde_json::from_str(data)? {
            Membership::GuildAdd { user_id, guild_id, viewable_channel_ids } => {
                Signal::GuildAdd { user: user_id.0, guild: guild_id.0, channels: ids(viewable_channel_ids) }
            }
            Membership::GuildRemove { user_id, guild_id } => {
                Signal::GuildRemove { user: user_id.0, guild: guild_id.0 }
            }
            Membership::GuildDrop { guild_id } => Signal::GuildDrop { guild: guild_id.0 },
            Membership::DmAdd { user_ids, channel_id } => {
                Signal::DmAdd { users: ids(user_ids), channel: channel_id.0 }
            }
            Membership::DmRemove { user_id, channel_id } => {
                Signal::DmRemove { user: user_id.0, channel: channel_id.0 }
            }
        },
        "viewability_invalidate" => match serde_json::from_str(data)? {
            Viewability::Guild { guild_id } => Signal::Viewability { guild: guild_id.0, user: None },
            Viewability::User { guild_id, user_id } => {
                Signal::Viewability { guild: guild_id.0, user: Some(user_id.0) }
            }
        },
        "force_disconnect" => {
            Signal::ForceDisconnect { user: serde_json::from_str::<Named>(data)?.user_id.0 }
        }
        "session_disconnect" => {
            let n: Named = serde_json::from_str(data)?;
            let Some(session) = n.session_id else {
                return Err(serde_json::Error::custom("no session"));
            };
            Signal::SessionDisconnect { user: n.user_id.0, session: session.0 }
        }
        "dm_delivery" => {
            let d: Delivery = serde_json::from_str(data)?;
            Signal::DmDelivery {
                message: d.message_id.0,
                channel: d.channel_id.0,
                author: d.author_id.0,
                recipient: d.recipient_id.0,
            }
        }
        "tick" => Signal::Tick { last: serde_json::from_str::<Tick>(data)?.last },
        _ => return Ok(None),
    }))
}

/// Take a message apart. An error is one bad message, to be logged and passed
/// over: it must never stop the reader.
pub fn parse(text: String) -> Result<Message, serde_json::Error> {
    let e: Envelope<'_> = serde_json::from_str(&text)?;
    let (from, count) = (e.i.into_owned(), e.n);
    let data = e.d.map(RawValue::get);
    let audience = serde_json::from_str(e.a.map_or("null", RawValue::get));
    let body = match e.t.strip_prefix(SIGNAL_PREFIX) {
        Some(name) => {
            audience?;
            signal(name, data)?.map_or(Body::Unknown, Body::Signal)
        }
        None => match audience {
            Ok(audience) => {
                // Where in `text` the payload is.
                let start = data.map(|d| d.as_ptr() as usize - text.as_ptr() as usize);
                let data = start.zip(data).map(|(at, d)| at..at + d.len());
                let name = e.t.into();
                Body::Event(Event { name, audience, text, data })
            }
            // Not an error: that isn't counted, and what seems to be missing
            // makes everyone load everything again.
            Err(e) => {
                log!(Error, "gateway: an event's audience can't be read", err = e.to_string());
                Body::Unknown
            }
        },
    };
    Ok(Message { from, count, body })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_every_signal_the_api_sends() {
        let read = |t: &str, d: &str| {
            let raw = format!(r#"{{"i":"x","t":"_zk.internal.{t}","d":{d},"a":{{"kind":"user","userId":"1"}}}}"#);
            match parse(raw).unwrap().body {
                Body::Signal(s) => s,
                other => panic!("{other:?}"),
            }
        };
        assert_eq!(
            read("viewability_invalidate", r#"{"scope":"user","guildId":"201","userId":"101"}"#),
            Signal::Viewability { guild: 201, user: Some(101) }
        );
        assert_eq!(
            read("viewability_invalidate", r#"{"scope":"guild","guildId":"201"}"#),
            Signal::Viewability { guild: 201, user: None }
        );
        assert_eq!(
            read("membership", r#"{"op":"dm_remove","userId":"9223372036854775807","channelId":"4"}"#),
            Signal::DmRemove { user: i64::MAX, channel: 4 }
        );
        assert_eq!(
            read("session_disconnect", r#"{"userId":"1","sessionId":"2"}"#),
            Signal::SessionDisconnect { user: 1, session: 2 }
        );
        assert_eq!(
            read("dm_delivery", r#"{"messageId":"5","channelId":"4","authorId":"1","recipientId":"2"}"#),
            Signal::DmDelivery { message: 5, channel: 4, author: 1, recipient: 2 }
        );
        assert_eq!(read("tick", "{}"), Signal::Tick { last: false });
        assert_eq!(read("tick", r#"{"last":true}"#), Signal::Tick { last: true });
    }

    #[test]
    fn one_bad_message_is_an_error_and_nothing_more() {
        for raw in [
            "",
            "not json",
            "null",
            r#"{"i":"X","t":"_zk.internal.session_disconnect","d":{"userId":"1"},"a":{"kind":"user","userId":"1"}}"#,
            r#"{"i":"X","t":"_zk.internal.membership","d":{"op":"guild_add"},"a":{"kind":"user","userId":"1"}}"#,
            r#"{"i":"X","t":"_zk.internal.force_disconnect","d":{"userId":"1"}}"#,
        ] {
            assert!(parse(raw.into()).is_err(), "{raw}");
        }
        for audience in ["null", r#"{"kind":"room"}"#, r#"{"kind":"user","userId":101}"#] {
            let m = parse(format!(r#"{{"i":"X","t":"A","d":{{}},"a":{audience},"n":7}}"#)).unwrap();
            assert!(matches!(m, Message { count: Some(7), body: Body::Unknown, .. }), "{m:?}");
        }
    }

    #[test]
    fn never_shows_a_picked_status_when_printed() {
        let raw = r#"{"i":"A","t":"PRESENCE_UPDATE","d":{},"a":{"kind":"presence","guildIds":[],"dmChannelIds":[],"userIds":[],"self":{"userId":"1","chosenStatus":"invisible"}}}"#;
        assert!(!format!("{:?}", parse(raw.into()).unwrap()).contains("invisible"));
    }

    /// Down to the last byte, half emoji and all.
    #[test]
    fn a_payload_stays_as_it_came() {
        for data in [r#"{"content":"\ud800 é","n":1e+21}"#, "[]", "2"] {
            let raw = format!(r#"{{"i":"A","t":"X","d":{data},"a":{{"kind":"guild","guildId":"2"}},"n":7}}"#);
            let Body::Event(e) = parse(raw).unwrap().body else { panic!() };
            assert_eq!(e.data(), Some(data));
        }
        let own = Event::new("X", Audience::User { user_id: Id(1) }, "{}".into());
        assert_eq!(own.data(), Some("{}"));
    }
}
