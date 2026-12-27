//! LiveKit, which carries voice and video: passes that let the apps into a room,
//! telling it who has to leave a call, and who may send what in one
//! (apps/api/src/lib/livekit.ts). Its API is
//! Twirp: one POST for each call, JSON both ways
//! (https://twitchtv.github.io/twirp/docs/spec_v7.html). The messages are those
//! of livekit_room.proto and livekit_models.proto in
//! github.com/livekit/protocol, by the rules of
//! protobuf.dev/programming-guides/json.

use crate::keys::Key;
use crate::outside::{LONGEST_ANSWER, Outside};
use hyper::header::{AUTHORIZATION, CONTENT_TYPE};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use std::ops::Sub;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;
use url::{Position, Url};
use zk_core::db::Millis;
use zk_core::id::Id;
use zk_core::time::unix_ms;

/// For one call. A healthy one answers in milliseconds, and people wait for it.
const PATIENCE: Duration = Duration::from_secs(3);
/// In seconds.
const TOKEN_GOOD_FOR: u64 = 10 * 60;
/// 4,000 people in a room, with everything switched on.
const LONGEST_LIST: usize = 16 * 1024 * 1024;
/// It hears of so many things at once.
const AT_ONCE: usize = 8;

/// How long a pass lets someone into a room, whoever took it back since. Whoever
/// is in stays in.
const PASS: Duration = Duration::from_secs(5 * 60);

/// How we reach it.
pub struct Settings {
    /// Where the apps connect to will do as well: `wss://…`
    address: String,
    key: String,
    secret: String,
}

impl Settings {
    /// `None` where voice isn't set up.
    pub fn read(s: &zk_core::settings::Settings<impl Fn(&str) -> Option<String>>) -> Option<Settings> {
        let address = s.text("LIVEKIT_HTTP_URL").or_else(|| s.text("LIVEKIT_WS_URL"))?;
        Some(Settings { address, key: s.text("LIVEKIT_API_KEY")?, secret: s.text("LIVEKIT_API_SECRET")? })
    }
}

/// What lets the apps into its rooms.
pub struct Passes {
    /// Where they connect to.
    pub address: String,
    issuer: String,
    key: Key,
}

impl Passes {
    /// `None` where voice isn't set up: then one is seen in a call, and nothing
    /// is heard. Without an address of its own LiveKit is behind ours.
    pub fn read(s: &zk_core::settings::Settings<impl Fn(&str) -> Option<String>>, public_url: &str) -> Option<Passes> {
        let behind_ours = || {
            let ours = Url::parse(public_url).ok()?;
            let scheme = if ours.scheme() == "https" { "wss" } else { "ws" };
            Some(format!("{scheme}://{}/livekit", &ours[Position::BeforeHost..Position::AfterPort]))
        };
        let address = s.text("LIVEKIT_WS_URL").or_else(behind_ours)?;
        Some(Passes { address, issuer: s.text("LIVEKIT_API_KEY")?, key: Key::hs256(&s.text("LIVEKIT_API_SECRET")?) })
    }

    /// For whoever is to come in. Good for [`PASS`], and nobody can take it back.
    pub fn for_room(&self, room: &str, who: Id, sources: Sources, now: Millis) -> String {
        let now = now.0 as u64 / 1000;
        let mut grant = sources.as_permission(|name| name.to_lowercase());
        grant["roomJoin"] = true.into();
        grant["room"] = room.into();
        let claims = json!({ "video": grant, "iss": self.issuer, "sub": who, "nbf": now, "exp": now + PASS.as_secs() });
        self.key.sign(json!({ "typ": "JWT" }), &claims)
    }
}

pub struct LiveKit {
    calls: Url,
    /// What its key is called, and the key itself.
    issuer: String,
    key: Key,
    outside: Arc<Outside>,
}

/// What someone sends in a room: from the camera, the microphone, the screen,
/// and what is heard there.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Sources(u8);

const NAMES: [&str; 4] = ["CAMERA", "MICROPHONE", "SCREEN_SHARE", "SCREEN_SHARE_AUDIO"];

impl Sources {
    pub const NONE: Sources = Sources(0);
    pub const CAMERA: Sources = Sources(1);
    pub const MICROPHONE: Sources = Sources(1 << 1);
    pub const SCREEN: Sources = Sources(1 << 2 | 1 << 3);
    pub const ALL: Sources = Sources(0b1111);
    /// Something that we don't know.
    const OTHER: Sources = Sources(1 << 4);

    pub fn and(self, others: Sources) -> Sources {
        Sources(self.0 | others.0)
    }

    pub fn within(self, others: Sources) -> bool {
        self - others == Sources::NONE
    }

    /// For LiveKit no names would mean every one.
    fn as_permission(self, written: impl Fn(&str) -> String) -> Value {
        let names: Vec<String> = NAMES.iter().enumerate().filter(|(i, _)| self.0 >> i & 1 != 0).map(|(_, name)| written(name)).collect();
        let mut may = json!({ "canSubscribe": true, "canPublishData": false, "canPublish": !names.is_empty() });
        if (1..NAMES.len()).contains(&names.len()) {
            may["canPublishSources"] = json!(names);
        }
        may
    }
}

impl Sub for Sources {
    type Output = Sources;
    fn sub(self, others: Sources) -> Sources {
        Sources(self.0 & !others.0)
    }
}

/// What is zero or empty may be missing. LiveKit writes the names of the .proto
/// files; the JSON rules have others, and want a reader to take both.
#[derive(Deserialize)]
struct Rooms {
    #[serde(default)]
    rooms: Option<Vec<Named>>,
}

#[derive(Deserialize)]
struct Named {
    #[serde(default)]
    name: String,
}

#[derive(Deserialize)]
struct Room {
    #[serde(default)]
    participants: Option<Vec<Participant>>,
}

#[derive(Deserialize)]
struct Participant {
    #[serde(default)]
    identity: String,
    #[serde(default)]
    permission: Option<May>,
}

#[derive(Deserialize)]
struct May {
    #[serde(default, alias = "canPublish")]
    can_publish: Option<bool>,
    #[serde(default, alias = "canPublishSources")]
    can_publish_sources: Option<Vec<Value>>,
}

impl May {
    fn sources(&self) -> Sources {
        let named = self.can_publish_sources.as_deref().unwrap_or_default();
        match self.can_publish {
            Some(true) if named.is_empty() => Sources::ALL,
            Some(true) => named.iter().fold(Sources::NONE, |all, name| {
                let known = NAMES.iter().position(|n| name == n).map(|i| Sources(1 << i));
                all.and(known.unwrap_or(Sources::OTHER))
            }),
            _ => Sources::NONE,
        }
    }
}

impl LiveKit {
    pub fn new(settings: Settings, outside: Arc<Outside>) -> Option<LiveKit> {
        let Some(calls) = calls_at(&settings.address) else {
            log!(Warn, "LiveKit's address isn't one: nobody can be taken out of a call");
            return None;
        };
        Some(LiveKit { calls, key: Key::hs256(&settings.secret), issuer: settings.key, outside })
    }

    /// An error too if they weren't in it any more.
    pub async fn remove(&self, room: &str, who: Id) -> Result<(), String> {
        self.tell("RemoveParticipant", room, &json!({ "room": room, "identity": who })).await
    }

    /// Those with somebody in them. An empty one stays for a moment.
    pub async fn rooms(&self) -> Result<Vec<String>, String> {
        let there: Rooms = self.call("ListRooms", json!({ "roomList": true }), &json!({}), LONGEST_LIST).await?;
        Ok(there.rooms.unwrap_or_default().into_iter().map(|room| room.name).collect())
    }

    /// Who is in a room, and what they may send.
    pub async fn who_is_in(&self, room: &str) -> Result<Vec<(Id, Sources)>, String> {
        let there: Room = self.call("ListParticipants", running(room), &json!({ "room": room }), LONGEST_LIST).await?;
        let there = there.participants.unwrap_or_default();
        Ok(there.iter().filter_map(|p| Some((Id::parse(&p.identity)?, p.permission.as_ref().map_or(Sources::NONE, May::sources)))).collect())
    }

    /// From now on that is all they may send.
    pub async fn may_send(&self, room: &str, who: Id, sources: Sources) -> Result<(), String> {
        self.tell("UpdateParticipant", room, &json!({ "room": room, "identity": who, "permission": sources.as_permission(str::to_owned) })).await
    }

    async fn tell(&self, method: &str, room: &str, request: &Value) -> Result<(), String> {
        self.call::<Map<String, Value>>(method, running(room), request, LONGEST_ANSWER).await.map(|_| ())
    }

    async fn call<T: DeserializeOwned>(&self, method: &str, grant: Value, request: &Value, longest: usize) -> Result<T, String> {
        let to = self.calls.join(method).map_err(|e| e.to_string())?;
        let now = unix_ms() / 1000;
        let claims = json!({ "video": grant, "iss": self.issuer, "nbf": now, "exp": now + TOKEN_GOOD_FOR });
        let token = self.key.sign(json!({ "typ": "JWT" }), &claims);
        let headers = [(AUTHORIZATION, &*format!("Bearer {token}")), (CONTENT_TYPE, "application/json")];
        let answer = self.outside.post_to_ours(&to, &headers, request.to_string().into(), longest, PATIENCE).await.map_err(|why| why.as_str())?;
        if answer.status.is_success() {
            return serde_json::from_slice(&answer.body).map_err(|_| "what answered there isn't LiveKit's API".into());
        }
        // Plain text comes from LiveKit when it refuses a token, which it
        // quotes, and from a proxy that can't reach it.
        let said: Option<Map<String, Value>> = serde_json::from_slice(&answer.body).ok();
        let why = match &said {
            Some(said) => said.get("msg").and_then(Value::as_str).unwrap_or_default().to_owned(),
            None => String::from_utf8_lossy(&answer.body).into_owned(),
        };
        let why: String = why.replace(&token, "<token>").trim().chars().take(200).collect();
        Err(if why.is_empty() { format!("HTTP {}", answer.status.as_u16()) } else { why })
    }
}

fn running(room: &str) -> Value {
    json!({ "roomAdmin": true, "room": room })
}

fn calls_at(address: &str) -> Option<Url> {
    let http = match address.get(..2) {
        Some(ws) if ws.eq_ignore_ascii_case("ws") => format!("http{}", &address[2..]),
        _ => address.to_owned(),
    };
    let calls = Url::parse(&http).ok()?.join("/twirp/livekit.RoomService/").ok()?;
    ["http", "https"].contains(&calls.scheme()).then_some(calls)
}

/// The same with each of these, several at a time.
pub async fn some_at_once<T, F>(of: impl IntoIterator<Item = T>, what: impl Fn(T) -> F) -> Vec<F::Output>
where
    F: Future<Output: Send + 'static> + Send + 'static,
{
    let places = Arc::new(Semaphore::new(AT_ONCE));
    let mut work = JoinSet::new();
    for one in of {
        let (places, one) = (places.clone(), what(one));
        work.spawn(async move {
            let _place = places.acquire().await;
            one.await
        });
    }
    work.join_all().await
}

/// What LiveKit knows a voice channel by, or a call in a DM.
pub fn room(guild: Option<Id>, channel: Id) -> String {
    guild.map_or_else(|| format!("dm-c{channel}"), |guild| format!("g{guild}-c{channel}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpListener;

    #[test]
    fn finds_the_calls_wherever_the_apps_connect_to() {
        for (address, calls) in [
            ("ws://livekit:7880", "http://livekit:7880/twirp/livekit.RoomService/"),
            ("WSS://a.example/some/path?x=1", "https://a.example/twirp/livekit.RoomService/"),
            ("http://127.0.0.1:7880/", "http://127.0.0.1:7880/twirp/livekit.RoomService/"),
            ("https://[::1]:7", "https://[::1]:7/twirp/livekit.RoomService/"),
        ] {
            assert_eq!(calls_at(address).unwrap().as_str(), calls, "{address}");
        }
        for address in ["livekit:7880", "livekit", "", "ws", "ftp://livekit", "é"] {
            assert!(calls_at(address).is_none(), "{address}");
        }
        assert_eq!((room(Some(Id(1)), Id(2)), room(None, Id(2))), ("g1-c2".into(), "dm-c2".into()));
    }

    /// As mintLivekitToken(7n, 2n, 1n, ['camera', 'microphone']) in
    /// apps/api/src/services/voice.ts makes it, and the others.
    #[test]
    fn makes_passes_like_node() {
        let read = |set: &[(&str, &str)], ours: &str| {
            let get = |name: &str| set.iter().find(|(n, _)| *n == name).map(|(_, v)| (*v).to_owned());
            Passes::read(&zk_core::settings::Settings::new(get), ours)
        };
        let key = [("LIVEKIT_API_KEY", "key"), ("LIVEKIT_API_SECRET", "secret")];
        let passes = read(&key, "https://chat.example:8443/x").unwrap();
        for (guild, sources, nodes) in [
            (Some(Id(1)), Sources::CAMERA.and(Sources::MICROPHONE), r#""room":"g1-c2","canPublish":true,"canPublishSources":["camera","microphone"]"#),
            (None, Sources::ALL, r#""room":"dm-c2","canPublish":true"#),
            (Some(Id(1)), Sources::NONE, r#""room":"g1-c2","canPublish":false"#),
        ] {
            let pass = passes.for_room(&room(guild, Id(2)), Id(7), sources, Millis(1_766_700_004_999));
            let parts: Vec<Value> = pass.split('.').take(2).map(|part| serde_json::from_slice(&URL_SAFE_NO_PAD.decode(part).unwrap()).unwrap()).collect();
            let nodes = format!(
                r#"[{{"alg":"HS256","typ":"JWT"}}, {{"video":{{"roomJoin":true,"canSubscribe":true,"canPublishData":false,{nodes}}},"iss":"key","sub":"7","nbf":1766700004,"exp":1766700304}}]"#
            );
            assert_eq!(json!(parts), serde_json::from_str::<Value>(&nodes).unwrap());
        }
        assert_eq!(passes.address, "wss://chat.example:8443/livekit");
        assert_eq!(read(&key, "http://[::1]:80/").unwrap().address, "ws://[::1]/livekit");
        assert_eq!(read(&[&key[..], &[("LIVEKIT_WS_URL", "wss://elsewhere")]].concat(), "https://x").unwrap().address, "wss://elsewhere");
        assert!(read(&key[..1], "https://x").is_none() && read(&key[1..], "https://x").is_none() && read(&key, "x").is_none());
    }

    /// What someone says who is asked, and what we make of it.
    async fn told(says: &str) -> (String, Result<(), String>) {
        asked(says, async |livekit| livekit.remove("g1-c2", Id(7)).await).await
    }

    async fn asked<T>(says: &str, ask: impl AsyncFnOnce(LiveKit) -> T) -> (String, T) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("ws://{}", listener.local_addr().unwrap());
        let says = says.to_owned();
        let asked = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = vec![0; 4096];
            let so_far = stream.read(&mut request).await.unwrap();
            let request = String::from_utf8(request[..so_far].to_vec()).unwrap();
            let token = request.split_once("Bearer ").unwrap().1.split_once("\r\n").unwrap().0;
            let says = says.replace("TOKEN", token);
            let (status, body) = says.split_once(' ').unwrap();
            let answer = format!("HTTP/1.1 {status} X\r\ncontent-length: {}\r\n\r\n{body}", body.len());
            stream.write_all(answer.as_bytes()).await.unwrap();
            request
        });
        let settings = Settings { address, key: "key".into(), secret: "secret".into() };
        let livekit = LiveKit::new(settings, Arc::new(Outside::new(None))).unwrap();
        let became = ask(livekit).await;
        (asked.await.unwrap(), became)
    }

    #[tokio::test]
    async fn tells_it_and_says_what_was_wrong() {
        let (request, became) = told("200 {}").await;
        assert_eq!(became, Ok(()));
        assert!(request.starts_with("POST /twirp/livekit.RoomService/RemoveParticipant HTTP/1.1\r\n"), "{request}");
        assert!(request.ends_with("\r\n\r\n{\"identity\":\"7\",\"room\":\"g1-c2\"}"), "{request}");
        let told = async |says| told(says).await.1.unwrap_err();
        assert_eq!(told("200 <html>").await, "what answered there isn't LiveKit's API");
        assert_eq!(told("404 {\"code\":\"not_found\",\"msg\":\"no such person\"}").await, "no such person");
        assert_eq!(told("401 invalid token: TOKEN, it says").await, "invalid token: <token>, it says");
        assert_eq!(told("502 {}").await, "HTTP 502");
        assert_eq!(told(&format!("500 {}", "é".repeat(300))).await, "é".repeat(200));
    }

    #[tokio::test]
    async fn asks_who_is_there() {
        let who = async |says: &str| asked(says, async |livekit| livekit.who_is_in("g1-c2").await).await;
        let (request, there) = who(r#"200 {"participants":[{"sid":"PA_x","identity":"7","state":"ACTIVE","joined_at":"17",
            "permission":{"can_publish":true,"can_publish_sources":["MICROPHONE"]}},{"identity":"8"},{"identity":"EG_recorder"}]}"#).await;
        assert_eq!(there, Ok(vec![(Id(7), Sources::MICROPHONE), (Id(8), Sources::NONE)]));
        assert!(request.starts_with("POST /twirp/livekit.RoomService/ListParticipants HTTP/1.1\r\n"), "{request}");
        assert!(request.ends_with("\r\n\r\n{\"room\":\"g1-c2\"}"), "{request}");
        assert_eq!(who("200 {}").await.1, Ok(vec![]));
        assert!(who("200 nonsense").await.1.is_err());
        let rooms = async |says: &str| asked(says, async |livekit| livekit.rooms().await).await;
        let (request, there) = rooms(r#"200 {"rooms":[{"sid":"RM_x","name":"g1-c2","num_participants":2},{"name":"dm-c3"}]}"#).await;
        assert_eq!(there, Ok(vec!["g1-c2".to_owned(), "dm-c3".to_owned()]));
        assert!(request.starts_with("POST /twirp/livekit.RoomService/ListRooms HTTP/1.1\r\n"), "{request}");
        let claims = request.split_once("Bearer ").unwrap().1.split('.').nth(1).unwrap();
        let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(claims).unwrap()).unwrap();
        assert_eq!(claims["video"], json!({ "roomList": true }));
        assert_eq!(rooms("200 {}").await.1, Ok(vec![]));
        // More people than fit in one of its short answers.
        let many: Vec<String> = (1..=2000).map(|id| format!(r#"{{"identity":"{id}"}}"#)).collect();
        let (_, there) = who(&format!(r#"200 {{"participants":[{}]}}"#, many.join(","))).await;
        assert_eq!(there.unwrap().len(), 2000);
    }

    /// LiveKit leaves out what is zero or empty, and one that is newer than we
    /// may know more sources.
    #[test]
    fn reads_who_may_send_what() {
        let sources = |json: &str| serde_json::from_str::<May>(json).unwrap().sources();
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
    fn never_sends_an_empty_list() {
        let said = |sources: Sources| sources.as_permission(str::to_owned).to_string();
        assert_eq!(said(Sources::NONE), r#"{"canPublish":false,"canPublishData":false,"canSubscribe":true}"#);
        assert_eq!(said(Sources::ALL), r#"{"canPublish":true,"canPublishData":false,"canSubscribe":true}"#);
        let some = r#"{"canPublish":true,"canPublishData":false,"canPublishSources":["CAMERA","MICROPHONE"],"canSubscribe":true}"#;
        assert_eq!(said(Sources::ALL - Sources::SCREEN), some);
    }

    #[tokio::test]
    async fn needs_no_livekit() {
        let settings = |address: &str| Settings { address: address.into(), key: "key".into(), secret: "secret".into() };
        let outside = Arc::new(Outside::new(None));
        assert!(LiveKit::new(settings("livekit:7880"), outside.clone()).is_none());
        let gone = LiveKit::new(settings("http://127.0.0.1:9"), outside.clone()).unwrap();
        assert_eq!(gone.remove("x", Id(1)).await, Err("not an address to ask".into()));
        let gone = LiveKit::new(settings("http://127.0.0.1:2"), outside).unwrap();
        assert_eq!(gone.remove("x", Id(1)).await, Err("unreachable".into()));
    }
}
