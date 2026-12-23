//! iPhones (APNs, apps/api/src/services/apns.ts).

use super::keys::Key;
use super::{Notification, Outcome};
use crate::outside::{Many, Outside, Why};
use bytes::Bytes;
use http_body_util::{BodyExt as _, Full, Limited};
use hyper::{Request, StatusCode, header};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tokio::time::{Instant, timeout};
use url::Url;
use zk_core::time::unix_ms;

const PATIENCE: Duration = Duration::from_secs(10);
/// Apple takes a token for an hour, and doesn't like new ones all the time.
const TOKEN_USED_FOR: Duration = Duration::from_secs(45 * 60);
/// A connection that was quiet for so long may be dead without our knowing.
const QUIET: Duration = Duration::from_secs(5 * 60);
/// Where there was no way through, nobody else has to try for a moment.
const PAUSE: Duration = Duration::from_secs(5);

pub struct Settings {
    key: Option<String>,
    /// A file, or a folder with one in it.
    file: Option<PathBuf>,
    key_id: Option<String>,
    team: Option<String>,
    /// The app.
    topic: Option<String>,
    host: &'static str,
}

impl Settings {
    pub fn read(s: &zk_core::settings::Settings<impl Fn(&str) -> Option<String>>) -> Settings {
        // Only an app that Xcode has just built isn't one from the store.
        let sandbox = s.text("APNS_PRODUCTION").is_some_and(|v| ["false", "0", "no", "off"].contains(&v.trim().to_lowercase().as_str()));
        Settings {
            key: s.text("APNS_KEY_P8"),
            file: s.text("APNS_KEY_P8_FILE").map(PathBuf::from),
            key_id: s.text("APNS_KEY_ID"),
            team: s.text("APNS_TEAM_ID"),
            topic: s.text("APNS_BUNDLE_ID"),
            host: if sandbox { "https://api.sandbox.push.apple.com" } else { "https://api.push.apple.com" },
        }
    }
}

pub struct Apple {
    settings: Settings,
    signer: OnceLock<Signer>,
    line: tokio::sync::Mutex<Line>,
}

struct Signer {
    key: Key,
    key_id: String,
    team: String,
    topic: String,
    token: Mutex<Option<(Instant, String)>>,
}

/// The one connection for all.
#[derive(Default)]
enum Line {
    #[default]
    None,
    Open(Many, Instant),
    Closed(Why, Instant),
}

impl Apple {
    pub fn new(settings: Settings) -> Apple {
        Apple { settings, signer: OnceLock::new(), line: tokio::sync::Mutex::default() }
    }

    /// Whether there is a key. It is looked for until there is one: the file
    /// can be put there at any time.
    pub fn is_ready(&self) -> bool {
        if self.signer.get().is_none() {
            match Signer::find(&self.settings) {
                Ok(Some(signer)) => {
                    self.signer.set(signer).ok();
                }
                Ok(None) => {}
                Err(why) => log!(Warn, "push: cannot read the key for Apple", err = why),
            }
        }
        self.signer.get().is_some()
    }

    pub(super) async fn send(&self, outside: &Outside, device: &str, what: &Notification) -> Outcome {
        let Some(signer) = self.signer.get() else { return Outcome::Lost };
        let answer = timeout(PATIENCE, self.post(outside, signer, device, what)).await.unwrap_or(Err(Why::TooSlow));
        let (status, reason) = match answer {
            Ok((StatusCode::OK, _)) => return Outcome::Arrived,
            Ok((status, reason)) => (status.as_u16(), reason),
            Err(why) => {
                if why == Why::TooSlow {
                    // Perhaps nobody hears us on this one.
                    *self.line.lock().await = Line::None;
                }
                (0, why.as_str().to_owned())
            }
        };
        // A wrong APNS_PRODUCTION or APNS_BUNDLE_ID shows nowhere else.
        log!(Warn, "push: Apple didn't take one", status = status, reason = reason);
        let gone = status == 410 || ["BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic"].contains(&reason.as_str());
        if gone { Outcome::Gone } else { Outcome::Lost }
    }

    /// The status, and the reason if there is one.
    async fn post(&self, outside: &Outside, signer: &Signer, device: &str, what: &Notification) -> Result<(StatusCode, String), Why> {
        #[derive(Deserialize)]
        struct Refused {
            reason: String,
        }
        let mut request = Request::post(format!("{}/3/device/{device}", self.settings.host))
            .header(header::AUTHORIZATION, format!("bearer {}", signer.token()))
            .header(header::CONTENT_TYPE, "application/json")
            .header("apns-topic", &signer.topic)
            .header("apns-push-type", "alert")
            .header("apns-priority", "10");
        // With a longer one Apple turns all of it away.
        if let Some(id) = what.collapse_id.as_ref().filter(|id| id.len() <= 64) {
            request = request.header("apns-collapse-id", id);
        }
        let request = request.body(Full::new(Bytes::from(payload(what)))).map_err(|_| Why::NotAllowed)?;
        let mut line = self.line(outside).await?;
        let answer = line.send_request(request).await.map_err(|_| Why::Broken)?;
        let status = answer.status();
        let body = Limited::new(answer.into_body(), 4096).collect().await.map(|b| b.to_bytes()).unwrap_or_default();
        Ok((status, serde_json::from_slice(&body).map_or(String::new(), |r: Refused| r.reason)))
    }

    async fn line(&self, outside: &Outside) -> Result<Many, Why> {
        let mut line = self.line.lock().await;
        match &mut *line {
            Line::Open(many, used) if !many.is_closed() && used.elapsed() < QUIET => {
                *used = Instant::now();
                return Ok(many.clone());
            }
            Line::Closed(why, since) if since.elapsed() < PAUSE => return Err(*why),
            _ => {}
        }
        let opened = outside.open(&Url::parse(self.settings.host).expect("an address")).await;
        *line = match &opened {
            Ok(many) => Line::Open(many.clone(), Instant::now()),
            Err(why) => Line::Closed(*why, Instant::now()),
        };
        opened
    }
}

impl Signer {
    /// `None`: Apple isn't set up.
    fn find(settings: &Settings) -> Result<Option<Signer>, String> {
        let mut in_the_name = None;
        let key = match (&settings.key, &settings.file) {
            (Some(key), _) => key.clone(),
            (None, Some(place)) => {
                let Some(file) = key_file(place).map_err(|e| e.to_string())? else { return Ok(None) };
                in_the_name = key_id(&file);
                std::fs::read_to_string(file).map_err(|e| e.to_string())?
            }
            (None, None) => return Ok(None),
        };
        let (Some(key_id), Some(team), Some(topic)) = (settings.key_id.clone().or(in_the_name), settings.team.clone(), settings.topic.clone()) else {
            return Ok(None);
        };
        Ok(Some(Signer { key: Key::es256(key.trim())?, key_id, team, topic, token: Mutex::default() }))
    }

    fn token(&self) -> String {
        let mut token = self.token.lock().expect("never poisoned");
        if let Some((_, token)) = token.as_ref().filter(|(since, _)| since.elapsed() < TOKEN_USED_FOR) {
            return token.clone();
        }
        let new = self.key.sign(json!({ "kid": self.key_id }), &json!({ "iss": self.team, "iat": unix_ms() / 1000 }));
        *token = Some((Instant::now(), new.clone()));
        new
    }
}

/// In a folder, the first that looks like one.
fn key_file(place: &Path) -> std::io::Result<Option<PathBuf>> {
    if !std::fs::metadata(place)?.is_dir() {
        return Ok(Some(place.to_owned()));
    }
    let files = std::fs::read_dir(place)?.collect::<Result<Vec<_>, _>>()?;
    let is_key = |file: &PathBuf| file.extension().is_some_and(|e| e.eq_ignore_ascii_case("p8"));
    Ok(files.into_iter().map(|f| f.path()).filter(is_key).min())
}

/// Apple calls the file `AuthKey_<id>.p8`.
fn key_id(file: &Path) -> Option<String> {
    let name = file.file_name()?.to_str()?.to_uppercase();
    let id = name.strip_prefix("AUTHKEY_")?.strip_suffix(".P8")?;
    (id.len() == 10 && id.bytes().all(|b| b.is_ascii_alphanumeric())).then(|| id.to_owned())
}

fn payload(what: &Notification) -> String {
    let mut aps = json!({ "alert": { "title": what.title, "body": what.body }, "sound": "default", "thread-id": what.tag });
    if what.mutable_content {
        aps["mutable-content"] = 1.into();
    }
    if let Some(category) = what.category {
        aps["category"] = category.into();
    }
    let mut all = what.data.clone();
    all.insert("url".into(), what.url.clone().into());
    all.insert("aps".into(), aps);
    Value::Object(all).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_key_in_a_folder() {
        let folder = std::env::temp_dir().join(format!("zk-keys-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        assert_eq!(key_file(&folder).unwrap(), None);
        for name in ["note.txt", "AuthKey_ZZZZZZZZZZ.p8", "AuthKey_abc123DEF4.P8"] {
            std::fs::write(folder.join(name), "x").unwrap();
        }
        let found = key_file(&folder).unwrap().unwrap();
        assert_eq!((found.file_name().unwrap(), key_id(&found).as_deref()), ("AuthKey_ZZZZZZZZZZ.p8".as_ref(), Some("ZZZZZZZZZZ")));
        assert_eq!(key_file(&found).unwrap().as_deref(), Some(found.as_path()));
        assert_eq!(key_id(&folder.join("AuthKey_abc123DEF4.P8")).as_deref(), Some("ABC123DEF4"));
        for name in ["AuthKey_short.p8", "AuthKey_ABC123DEF45.p8", "Key_ABC123DEF4.p8", "AuthKey_ABC-23DEF4.p8"] {
            assert_eq!(key_id(name.as_ref()), None, "{name}");
        }
        std::fs::remove_dir_all(&folder).unwrap();
        assert!(key_file(&folder).is_err());
    }

    #[test]
    fn is_ready_once_there_is_a_key() {
        let set = |names: &[&str]| {
            let get = |name: &str| names.contains(&name).then(|| "x".to_owned());
            Apple::new(Settings::read(&zk_core::settings::Settings::new(get)))
        };
        assert!(!set(&[]).is_ready());
        // One that is no key, and one without the rest.
        assert!(!set(&["APNS_KEY_P8", "APNS_KEY_ID", "APNS_TEAM_ID", "APNS_BUNDLE_ID"]).is_ready());
        assert!(!set(&["APNS_KEY_P8_FILE"]).is_ready());
        let production = |value: &str| Settings::read(&zk_core::settings::Settings::new(|name| (name == "APNS_PRODUCTION").then(|| value.to_owned()))).host;
        assert_eq!(["", "true", " False ", "0", "off", "NO"].map(production).map(|host| host.contains("sandbox")), [false, false, true, true, true, true]);
    }
}
