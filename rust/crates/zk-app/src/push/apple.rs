//! iPhones (APNs, apps/api/src/services/apns.ts).

use super::service::Service;
use super::{Notification, Outcome, that_fits};
use crate::keys::Key;
use crate::outside::Outside;
use hyper::StatusCode;
use hyper::header::{AUTHORIZATION, CONTENT_TYPE, HeaderName};
use serde::Deserialize;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use zk_core::time::unix_ms;

/// Apple takes a token for an hour, and doesn't like new ones all the time.
const TOKEN_USED_FOR_MS: u64 = 45 * 60_000;
/// In seconds.
const RINGS_FOR: u64 = 120;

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
    service: Service,
}

pub struct Signer {
    key: Key,
    key_id: String,
    team: String,
    topic: String,
    token: Mutex<Option<(u64, String)>>,
}

impl Apple {
    pub fn new(settings: Settings) -> Apple {
        Apple { service: Service::new(settings.host), signer: OnceLock::new(), settings }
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
        // With a longer one Apple turns all of it away.
        let id = what.collapse_id.as_deref().filter(|id| id.len() <= 64);
        self.post(outside, device, "", "alert", id.map(|id| (HeaderName::from_static("apns-collapse-id"), id)), payload(what)).await
    }

    /// The app has to show that somebody calls, or iOS won't wake it any more. To
    /// a phone that is asleep Apple hands it on for as long as it makes sense.
    pub(super) async fn ring(&self, outside: &Outside, device: &str, call: &str) -> Outcome {
        let until = (unix_ms() / 1000 + RINGS_FOR).to_string();
        self.post(outside, device, ".voip", "voip", Some((HeaderName::from_static("apns-expiration"), &until)), call.to_owned()).await
    }

    async fn post(&self, outside: &Outside, device: &str, of_the_app: &str, kind: &str, also: Option<(HeaderName, &str)>, body: String) -> Outcome {
        #[derive(Default, Deserialize)]
        struct Refused {
            reason: String,
        }
        let Some(signer) = self.signer.get() else { return Outcome::Lost };
        let (authorization, topic) = (format!("bearer {}", signer.token()), format!("{}{of_the_app}", signer.topic));
        let mut headers = vec![
            (AUTHORIZATION, authorization.as_str()),
            (CONTENT_TYPE, "application/json"),
            (HeaderName::from_static("apns-topic"), &topic),
            (HeaderName::from_static("apns-push-type"), kind),
            (HeaderName::from_static("apns-priority"), "10"),
        ];
        headers.extend(also);
        let (status, reason) = match self.service.post(outside, &format!("/3/device/{device}"), &headers, body).await {
            Ok(answer) if answer.status == StatusCode::OK => return Outcome::Arrived,
            Ok(answer) => (answer.status.as_u16(), serde_json::from_slice(&answer.body.unwrap_or_default()).map_or(String::new(), |r: Refused| r.reason)),
            Err(why) => (0, why.as_str().to_owned()),
        };
        // A wrong APNS_PRODUCTION or APNS_BUNDLE_ID shows nowhere else.
        log!(Warn, "push: Apple didn't take one", status = status, reason = reason);
        let gone = status == 410 || ["BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic"].contains(&reason.as_str());
        if gone { Outcome::Gone } else { Outcome::Lost }
    }
}

impl Signer {
    /// `None`: Apple isn't set up.
    pub fn find(settings: &Settings) -> Result<Option<Signer>, String> {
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
        let now = unix_ms();
        let mut token = self.token.lock().expect("never poisoned");
        // An `Instant` stands still while the computer sleeps. One from the
        // future: the clock was wrong then, and so is the token.
        if let Some((_, token)) = token.as_ref().filter(|(since, _)| (*since..since + TOKEN_USED_FOR_MS).contains(&now)) {
            return token.clone();
        }
        let new = self.key.sign(json!({ "kid": self.key_id }), &json!({ "iss": self.team, "iat": now / 1000 }));
        *token = Some((now, new.clone()));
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

pub fn payload(what: &Notification) -> String {
    let mut aps = json!({ "alert": { "title": what.title, "body": what.body }, "sound": "default", "thread-id": what.tag });
    if what.mutable_content {
        aps["mutable-content"] = 1.into();
    }
    if let Some(category) = what.category.or(what.kind) {
        aps["category"] = category.into();
    }
    if let Some(badge) = what.badge {
        aps["badge"] = badge.into();
    }
    that_fits(&what.data, |data| {
        let mut all = json!(data);
        all["url"] = json!(what.url);
        if let Some(kind) = what.kind {
            all["kind"] = kind.into();
        }
        all["aps"] = aps.clone();
        all.to_string()
    })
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
