//! LiveKit, which carries voice and video: telling it who has to leave a call
//! (apps/api/src/lib/livekit.ts). Its API is Twirp: one POST for each call,
//! JSON both ways (https://twitchtv.github.io/twirp/docs/spec_v7.html).

use crate::keys::Key;
use crate::outside::Outside;
use hyper::header::{AUTHORIZATION, CONTENT_TYPE};
use serde_json::{Map, Value, json};
use std::sync::Arc;
use std::time::Duration;
use url::Url;
use zk_core::id::Id;
use zk_core::time::unix_ms;

/// For one call. A healthy one answers in milliseconds, and people wait for it.
const PATIENCE: Duration = Duration::from_secs(3);
/// In seconds.
const TOKEN_GOOD_FOR: u64 = 10 * 60;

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

pub struct LiveKit {
    calls: Url,
    /// What its key is called, and the key itself.
    issuer: String,
    key: Key,
    outside: Arc<Outside>,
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
        self.call("RemoveParticipant", room, &json!({ "room": room, "identity": who })).await
    }

    async fn call(&self, method: &str, room: &str, request: &Value) -> Result<(), String> {
        let to = self.calls.join(method).map_err(|e| e.to_string())?;
        let now = unix_ms() / 1000;
        let grant = json!({ "roomAdmin": true, "room": room });
        let claims = json!({ "video": grant, "iss": self.issuer, "nbf": now, "exp": now + TOKEN_GOOD_FOR });
        let token = self.key.sign(json!({ "typ": "JWT" }), &claims);
        let headers = [(AUTHORIZATION, &*format!("Bearer {token}")), (CONTENT_TYPE, "application/json")];
        let answer = self.outside.post_to_ours(&to, &headers, request.to_string().into(), PATIENCE).await.map_err(|why| why.as_str())?;
        let said: Option<Map<String, Value>> = serde_json::from_slice(&answer.body).ok();
        if answer.status.is_success() {
            return said.map(|_| ()).ok_or_else(|| "what answered there isn't LiveKit's API".into());
        }
        // Plain text comes from LiveKit when it refuses a token, which it
        // quotes, and from a proxy that can't reach it.
        let why = match &said {
            Some(said) => said.get("msg").and_then(Value::as_str).unwrap_or_default().to_owned(),
            None => String::from_utf8_lossy(&answer.body).into_owned(),
        };
        let why: String = why.replace(&token, "<token>").trim().chars().take(200).collect();
        Err(if why.is_empty() { format!("HTTP {}", answer.status.as_u16()) } else { why })
    }
}

fn calls_at(address: &str) -> Option<Url> {
    let http = match address.get(..2) {
        Some(ws) if ws.eq_ignore_ascii_case("ws") => format!("http{}", &address[2..]),
        _ => address.to_owned(),
    };
    let calls = Url::parse(&http).ok()?.join("/twirp/livekit.RoomService/").ok()?;
    ["http", "https"].contains(&calls.scheme()).then_some(calls)
}

/// What LiveKit knows a voice channel by, or a call in a DM.
pub fn room(guild: Option<Id>, channel: Id) -> String {
    guild.map_or_else(|| format!("dm-c{channel}"), |guild| format!("g{guild}-c{channel}"))
}

#[cfg(test)]
mod tests {
    use super::*;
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

    /// What someone says who is asked, and what we make of it.
    async fn told(says: &str) -> (String, Result<(), String>) {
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
        let became = livekit.remove("g1-c2", Id(7)).await;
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
