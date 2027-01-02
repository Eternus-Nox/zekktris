//! Phones with Android (FCM, apps/api/src/services/fcm.ts).

use super::service::Service;
use super::{Notification, Outcome, that_fits};
use crate::keys::Key;
use crate::outside::Outside;
use hyper::StatusCode;
use hyper::header::{AUTHORIZATION, CONTENT_TYPE};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::ops::Range;
use tokio::sync::Mutex;
use zk_core::time::unix_ms;

/// Where there was no token, nobody else has to ask for a moment.
const PAUSE_MS: u64 = 5000;

pub struct Settings {
    project: String,
    email: String,
    key: String,
}

impl Settings {
    pub fn read(s: &zk_core::settings::Settings<impl Fn(&str) -> Option<String>>) -> Option<Settings> {
        Some(Settings { project: s.text("FCM_PROJECT_ID")?, email: s.text("FCM_CLIENT_EMAIL")?, key: s.text("FCM_PRIVATE_KEY")? })
    }

    pub fn signer(&self) -> Result<Key, String> {
        Key::rs256(&self.key)
    }
}

pub struct Google {
    email: String,
    key: Key,
    messages: Service,
    path: String,
    tokens: Service,
    /// What Google knows us by, or why there is nothing, and from when to when.
    /// By the clock on the wall: an `Instant` stands still while the computer
    /// sleeps.
    access: Mutex<Option<(Result<String, String>, Range<u64>)>>,
}

impl Google {
    pub fn new(settings: Settings) -> Option<Google> {
        let key = settings.signer();
        let Settings { project, email, .. } = settings;
        match key {
            Ok(key) => Some(Google {
                email,
                key,
                messages: Service::new("https://fcm.googleapis.com"),
                path: format!("/v1/projects/{project}/messages:send"),
                tokens: Service::new("https://oauth2.googleapis.com"),
                access: Mutex::default(),
            }),
            Err(why) => {
                log!(Warn, "push: cannot read the key for Google", err = why);
                None
            }
        }
    }

    pub(super) async fn send(&self, outside: &Outside, device: &str, what: &Notification) -> Outcome {
        let authorization = match self.access(outside).await {
            Ok(token) => format!("Bearer {token}"),
            Err(why) => {
                log!(Warn, "push: Google gave no token", err = why);
                return Outcome::Lost;
            }
        };
        let headers = [(AUTHORIZATION, authorization.as_str()), (CONTENT_TYPE, "application/json")];
        let (status, why, gone) = match self.messages.post(outside, &self.path, &headers, message(what, device)).await {
            Ok(answer) if answer.status.is_success() => return Outcome::Arrived,
            Ok(answer) => {
                let refused = serde_json::from_slice::<Refused>(&answer.body.unwrap_or_default()).unwrap_or_default().error;
                (answer.status.as_u16(), refused.status.clone(), refused.is_about_the_device(answer.status))
            }
            Err(why) => (0, why.as_str().to_owned(), false),
        };
        log!(Warn, "push: Google didn't take one", status = status, reason = why);
        if gone { Outcome::Gone } else { Outcome::Lost }
    }

    async fn access(&self, outside: &Outside) -> Result<String, String> {
        let mut access = self.access.lock().await;
        if let Some((access, _)) = access.as_ref().filter(|(_, good)| good.contains(&unix_ms())) {
            return access.clone();
        }
        let new = self.ask_for_access(outside).await;
        let (now, good_for) = (unix_ms(), new.as_ref().map_or(PAUSE_MS, |(_, ms)| *ms));
        let new = new.map(|(token, _)| token);
        *access = Some((new.clone(), now..now.saturating_add(good_for)));
        new
    }

    /// And for how many milliseconds it is good.
    async fn ask_for_access(&self, outside: &Outside) -> Result<(String, u64), String> {
        #[derive(Deserialize)]
        struct Access {
            access_token: String,
            #[serde(default = "an_hour")]
            expires_in: u64,
        }
        fn an_hour() -> u64 {
            3600
        }
        let now = unix_ms() / 1000;
        let claims = json!({
            "scope": "https://www.googleapis.com/auth/firebase.messaging", "iss": self.email, "aud": "https://oauth2.googleapis.com/token", "iat": now, "exp": now + 3600,
        });
        let form = format!("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion={}", self.key.sign(json!({ "typ": "JWT" }), &claims));
        let headers = [(CONTENT_TYPE, "application/x-www-form-urlencoded")];
        let answer = self.tokens.post(outside, "/token", &headers, form).await.map_err(|why| why.as_str())?;
        if !answer.status.is_success() {
            return Err(format!("status {}", answer.status.as_u16()));
        }
        let access: Access = serde_json::from_slice(&answer.body.unwrap_or_default()).map_err(|_| "no token in the answer")?;
        // A minute less: it has to be good when it gets there.
        Ok((access.access_token, access.expires_in.saturating_sub(60).saturating_mul(1000)))
    }
}

/// The app shows it itself, so that it can do more than show it: everything is
/// `data`, and that has only texts.
pub fn message(what: &Notification, device: &str) -> String {
    let text = |value: &Value| value.as_str().map_or_else(|| value.to_string(), ToOwned::to_owned);
    let badge = what.badge.map(|badge| badge.to_string());
    let says = [("url", &*what.url), ("title", &what.title), ("body", &what.body), ("tag", &what.tag)];
    let says = says.into_iter().chain(what.kind.map(|kind| ("kind", kind))).chain(badge.as_deref().map(|badge| ("badge", badge)));
    let data = that_fits(&what.data, |data| {
        let mut all: Map<String, Value> = data.iter().filter(|(_, v)| !v.is_null()).map(|(k, v)| (k.clone(), text(v).into())).collect();
        all.extend(says.clone().map(|(name, value)| (name.to_owned(), value.into())));
        Value::Object(all).to_string()
    });
    // A phone that sleeps wakes up for it.
    format!(r#"{{"message":{{"token":{},"android":{{"priority":"high"}},"data":{data}}}}}"#, json!(device))
}

#[derive(Default, Deserialize)]
struct Refused {
    #[serde(default)]
    error: Fault,
}

/// google.rpc.Status, what of it matters here.
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Fault {
    status: String,
    message: String,
    details: Vec<Detail>,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Detail {
    error_code: String,
    field_violations: Vec<Violation>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Violation {
    field: String,
    description: String,
}

impl Fault {
    /// Whether there is no such device any more. That an argument is wrong is
    /// also said about a message that is too long: then the phone is fine.
    fn is_about_the_device(&self, status: StatusCode) -> bool {
        let names_it = |text: &str| text.to_lowercase().contains("registration token");
        let violation = |v: &Violation| v.field == "message.token" || names_it(&v.description);
        status == StatusCode::NOT_FOUND
            || ["NOT_FOUND", "UNREGISTERED"].contains(&self.status.as_str())
            || self.details.iter().any(|d| d.error_code == "UNREGISTERED")
            || status == StatusCode::BAD_REQUEST
                && self.status == "INVALID_ARGUMENT"
                && (names_it(&self.message) || self.details.iter().any(|d| d.field_violations.iter().any(violation)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tells_a_lost_phone_from_a_message_too_long() {
        let gone = |status: u16, body: &str| {
            let refused: Refused = serde_json::from_str(body).unwrap_or_default();
            refused.error.is_about_the_device(StatusCode::from_u16(status).unwrap())
        };
        for (status, body) in [
            (404, ""),
            (400, r#"{"error":{"status":"UNREGISTERED"}}"#),
            (403, r#"{"error":{"details":[{"@type":"x"},{"errorCode":"UNREGISTERED"}]}}"#),
            (400, r#"{"error":{"status":"INVALID_ARGUMENT","message":"The registration token is not a valid FCM registration token"}}"#),
            (400, r#"{"error":{"status":"INVALID_ARGUMENT","details":[{"fieldViolations":[{"field":"message.token","description":"x"}]}]}}"#),
            (400, r#"{"error":{"status":"INVALID_ARGUMENT","details":[{"fieldViolations":[{"field":"x","description":"Invalid Registration Token"}]}]}}"#),
        ] {
            assert!(gone(status, body), "{status} {body}");
        }
        for (status, body) in [
            (400, r#"{"error":{"status":"INVALID_ARGUMENT","message":"Message too big"}}"#),
            (500, r#"{"error":{"status":"INVALID_ARGUMENT","message":"registration token"}}"#),
            (400, "<html>"),
            (429, r#"{"error":{"status":"RESOURCE_EXHAUSTED"}}"#),
        ] {
            assert!(!gone(status, body), "{status} {body}");
        }
    }

    #[test]
    fn a_message_has_only_texts() {
        let data = Map::from_iter([("n".into(), 7.into()), ("no".into(), Value::Null), ("url".into(), "x".into()), ("yes".into(), true.into())]);
        let what = Notification { title: "T".into(), body: "B".into(), url: "/u".into(), tag: "t".into(), data, ..Notification::default() };
        let sent: Value = serde_json::from_str(&message(&what, "a:b")).unwrap();
        assert_eq!(
            sent,
            json!({ "message": { "token": "a:b", "android": { "priority": "high" }, "data": {
                "n": "7", "yes": "true", "url": "/u", "title": "T", "body": "B", "tag": "t",
            } } })
        );
    }
}
