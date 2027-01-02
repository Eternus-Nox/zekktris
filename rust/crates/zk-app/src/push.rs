//! Notifications on phones and in browsers (apps/api/src/services/push.ts).
//!
//! They are a courtesy: nobody waits for them, and what goes wrong is logged.

mod apple;
mod browsers;
mod google;
mod service;

use crate::app::App;
use crate::lists::grouped;
use crate::outside::Outside;
use apple::Apple;
use browsers::Browsers;
pub use browsers::{decoded, new_keys};
use google::Google;
use serde::{Serialize, Serializer};
use serde_json::{Map, Value};
use std::sync::Arc;
use tokio::join;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

/// What someone gets to see, on whatever they have. The web app takes it as it
/// is (apps/web/public/sw.js).
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Notification {
    pub title: String,
    pub body: String,
    /// Where a tap on it leads.
    pub url: String,
    /// The next one with the same tag takes its place.
    pub tag: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<&'static str>,
    /// `call`, for one that rings.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<&'static str>,
    /// How a browser on a phone has it shake, in milliseconds: on, off, on.
    #[serde(skip_serializing_if = "<[_]>::is_empty")]
    pub vibrate: &'static [u16],
    /// In a browser it stays until somebody does something with it.
    #[serde(skip_serializing_if = "crate::people::is_false")]
    pub require_interaction: bool,
    /// And has these buttons.
    #[serde(skip_serializing_if = "<[_]>::is_empty")]
    pub actions: &'static [Button],
    /// Which buttons an iPhone shows with it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<&'static str>,
    /// For an iPhone the same as the tag, if it is one that arrived twice.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collapse_id: Option<String>,
    /// The app on an iPhone may change it before it is shown.
    #[serde(skip_serializing_if = "crate::people::is_false")]
    pub mutable_content: bool,
    /// The number on the app's icon.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub badge: Option<i64>,
    /// For the app.
    #[serde(skip_serializing_if = "Map::is_empty", serialize_with = "without_what_is_sealed")]
    pub data: Map<String, Value>,
}

/// A browser has no key while the web app is closed.
fn without_what_is_sealed<S: Serializer>(data: &Map<String, Value>, to: S) -> Result<S::Ok, S::Error> {
    to.collect_map(data.iter().filter(|(name, _)| !["e2ee", "e2eeImageUrl"].contains(&name.as_str())))
}

/// What Apple and Google get of it.
#[cfg(test)]
pub fn written(what: &Notification) -> [String; 2] {
    [apple::payload(what), google::message(what, "a phone")]
}

/// Apple and Google turn away what is longer, in bytes.
const MOST: usize = 4096;
/// What of the data an app can do without, the least important first.
const EXTRAS: [&[&str]; 4] = [&["imageUrl", "e2eeImageUrl", "imageCount"], &["senderAvatar"], &["groupName"], &["e2ee"]];

/// `written` with all of the data, or without as many extras as it takes to
/// fit.
fn that_fits(data: &Map<String, Value>, written: impl Fn(&Map<String, Value>) -> String) -> String {
    let mut text = written(data);
    let mut data = data.clone();
    for extras in EXTRAS {
        if text.len() <= MOST {
            break;
        }
        data.retain(|name, _| !extras.contains(&name.as_str()));
        text = written(&data);
    }
    text
}

#[derive(Debug, Serialize)]
pub struct Button {
    /// What it is called when somebody taps on it.
    pub action: &'static str,
    pub title: &'static str,
}

row! {
    #[derive(Debug, Clone)]
    struct Device {
        id: Id,
        whose: Id,
        /// `browser`, or the platform of a phone.
        kind: String,
        /// The address that a browser gave us, or the token of a phone. It is
        /// all it takes to write to it, so it is never in a log.
        address: String,
        p256dh: Option<String>,
        auth: Option<String>,
    }
}

/// What became of one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Outcome {
    Arrived,
    Lost,
    /// There is no such device any more.
    Gone,
}

/// Those in one don't have to wait for those in another.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum Lane {
    Apple,
    Google,
    Browsers,
    /// A browser's service that none of the known browsers has: anyone can run
    /// one, and take their time to answer.
    Others,
}

/// So many at once in each.
const AT_ONCE: usize = 32;

pub struct Settings {
    browsers: Option<browsers::Settings>,
    apple: apple::Settings,
    google: Option<google::Settings>,
}

impl Settings {
    pub fn read(s: &zk_core::settings::Settings<impl Fn(&str) -> Option<String>>) -> Settings {
        Settings {
            browsers: browsers::Settings::read(s),
            apple: apple::Settings::read(s),
            google: google::Settings::read(s),
        }
    }
}

/// How far one kind of notification is set up. `Broken`: there are keys, and why
/// they are of no use.
#[derive(Debug, PartialEq, Eq)]
pub enum State {
    Ready,
    Missing,
    Broken(String),
}

impl State {
    fn of<T>(key: Result<Option<T>, String>) -> State {
        match key {
            Ok(Some(_)) => State::Ready,
            Ok(None) => State::Missing,
            Err(why) => State::Broken(why),
        }
    }
}

impl Settings {
    /// For browsers, for iPhones, and for phones with Android.
    pub fn states(&self) -> [State; 3] {
        [
            State::of(self.browsers.as_ref().map(browsers::Settings::signer).transpose()),
            State::of(apple::Signer::find(&self.apple)),
            State::of(self.google.as_ref().map(google::Settings::signer).transpose()),
        ]
    }
}

pub struct Push {
    pub browsers: Option<Browsers>,
    pub apple: Apple,
    pub google: Option<Google>,
    outside: Arc<Outside>,
    places: [Arc<Semaphore>; 4],
}

impl Push {
    pub fn new(settings: Settings, outside: Arc<Outside>) -> Push {
        Push {
            browsers: settings.browsers.and_then(Browsers::new),
            apple: Apple::new(settings.apple),
            google: settings.google.and_then(Google::new),
            outside,
            places: std::array::from_fn(|_| Arc::new(Semaphore::new(AT_ONCE))),
        }
    }

    /// `None`: there is no way to reach it.
    fn lane(&self, device: &Device) -> Option<Lane> {
        match device.kind.as_str() {
            "ios" => self.apple.is_ready().then_some(Lane::Apple),
            "android" => self.google.is_some().then_some(Lane::Google),
            _ => self.browsers.is_some().then(|| if browsers::is_known(&device.address) { Lane::Browsers } else { Lane::Others }),
        }
    }

    async fn send(&self, device: &Device, what: &Notification) -> Outcome {
        match device.kind.as_str() {
            "ios" => self.apple.send(&self.outside, &device.address, what).await,
            "android" => match &self.google {
                Some(google) => google.send(&self.outside, &device.address, what).await,
                None => Outcome::Lost,
            },
            _ => match &self.browsers {
                Some(browsers) => browsers.send(&self.outside, device, what).await,
                None => Outcome::Lost,
            },
        }
    }
}

const DEVICES: Query = Query {
    name: "devices to notify",
    sql: "
SELECT id, user_id AS whose, 'browser' AS kind, endpoint AS address, p256dh, auth FROM push_subscriptions WHERE user_id = ANY($1)
UNION ALL
SELECT id, user_id, platform, token, NULL, NULL FROM apns_device_tokens WHERE user_id = ANY($1) AND platform = ANY($2)",
};

/// All that these people have, with phones of these platforms.
async fn devices(app: &App, whose: &[Id], phones: &[&str]) -> Vec<Device> {
    app.db.all(&DEVICES, [(&whose, Type::INT8_ARRAY), (&phones, Type::TEXT_ARRAY)]).await.unwrap_or_else(|why| {
        log!(Warn, "push: cannot look up the devices", err = why.to_string());
        Vec::new()
    })
}

/// What each person is told.
type What = dyn Fn(Id) -> Notification + Send + Sync;

/// To every device of someone. Returns when each of them has it, or won't get
/// it.
pub async fn notify(app: Arc<App>, whom: Id, what: Notification) {
    notify_each(app, &[whom], Arc::new(move |_| what.clone())).await;
}

/// To every device of many.
pub async fn notify_each(app: Arc<App>, whom: &[Id], what: Arc<What>) {
    // An iPhone's other token, for calls, is no place for these.
    let devices = devices(&app, whom, &["ios", "android"]).await;
    send(app, devices, what).await;
}

/// A call. For those an iPhone has another token: it rings, and shows who it
/// is, even if the app was closed. If none of someone's iPhones took that, they
/// get the notification that everything else gets.
pub async fn ring(app: Arc<App>, whom: Id, call: &Value, what: Notification) {
    let what: Arc<What> = Arc::new(move |_| what.clone());
    let (iphones, others): (Vec<_>, Vec<_>) = devices(&app, &[whom], &["ios", "ios_voip", "android"]).await.into_iter().partition(|d| d.kind.starts_with("ios"));
    let (to_ring, to_notify) = iphones.into_iter().partition(|d| d.kind == "ios_voip");
    let on_iphones = async {
        if !have_rung(&app, to_ring, call).await {
            send(app.clone(), to_notify, what.clone()).await;
        }
    };
    join!(on_iphones, send(app.clone(), others, what.clone()));
}

/// Those of iPhones that are gone. If every one is, the newest stays: an app
/// that is closed can't bring another one, and would never ring again.
const DROP_IPHONES: Query = Query {
    name: "iphones to ring are gone",
    sql: "
DELETE FROM apns_device_tokens WHERE id = ANY($1)
  AND (NOT $2 OR id <> (SELECT id FROM apns_device_tokens WHERE id = ANY($1) ORDER BY created_at DESC, id DESC LIMIT 1))",
};

/// Whether at least one has.
async fn have_rung(app: &Arc<App>, iphones: Vec<Device>, call: &Value) -> bool {
    if iphones.is_empty() || !app.push.apple.is_ready() {
        return false;
    }
    let call: Arc<str> = call.to_string().into();
    let mut under_way = JoinSet::new();
    for Device { id, address, .. } in iphones {
        let (app, call) = (app.clone(), call.clone());
        under_way.spawn(async move {
            let _place = app.push.places[Lane::Apple as usize].acquire().await;
            (id, app.push.apple.ring(&app.push.outside, &address, &call).await)
        });
    }
    let became = under_way.join_all().await;
    let gone: Vec<Id> = became.iter().filter(|(_, became)| *became == Outcome::Gone).map(|(id, _)| *id).collect();
    if !gone.is_empty() {
        let all_are = gone.len() == became.len();
        if let Err(why) = app.db.run(&DROP_IPHONES, [(&gone, Type::INT8_ARRAY), (&all_are, Type::BOOL)]).await {
            log!(Warn, "push: cannot note what became of one", err = why.to_string());
        }
    }
    became.iter().any(|(_, became)| *became == Outcome::Arrived)
}

async fn send(app: Arc<App>, devices: Vec<Device>, what: Arc<What>) {
    let mut lanes = JoinSet::new();
    for (lane, devices) in grouped(devices, |d| app.push.lane(d)) {
        if let Some(lane) = lane {
            lanes.spawn(send_all(app.clone(), lane, devices, what.clone()));
        }
    }
    lanes.join_all().await;
}

async fn send_all(app: Arc<App>, lane: Lane, devices: Vec<Device>, what: Arc<What>) {
    let mut under_way = JoinSet::new();
    for device in devices {
        // One after the other they wait here for a place, so what goes to
        // thousands is never in front of everybody else's, nor in memory at once.
        let place = app.push.places[lane as usize].clone().acquire_owned().await;
        while under_way.try_join_next().is_some() {}
        let (app, what) = (app.clone(), what.clone());
        under_way.spawn(async move {
            let outcome = app.push.send(&device, &what(device.whose)).await;
            drop(place);
            let noted = async { note(&app.db.connection().await?, &device, outcome).await };
            if let Err(why) = noted.await {
                log!(Warn, "push: cannot note what became of one", err = why.to_string());
            }
        });
    }
    under_way.join_all().await;
}

const USED_BROWSER: Query = Query { name: "a browser was reached", sql: "UPDATE push_subscriptions SET last_used_at = $2 WHERE id = $1" };
const USED_PHONE: Query = Query { name: "a phone was reached", sql: "UPDATE apns_device_tokens SET last_used_at = $2 WHERE id = $1" };
const DROP_PHONE: Query = Query { name: "a phone is gone", sql: "DELETE FROM apns_device_tokens WHERE id = $1 AND platform = $2" };

async fn note(db: &Connection, device: &Device, outcome: Outcome) -> Result<(), Failed> {
    let id = (&device.id as _, Type::INT8);
    match (outcome, device.kind.as_str()) {
        (Outcome::Arrived, kind) => {
            let used = if kind == "browser" { &USED_BROWSER } else { &USED_PHONE };
            db.run(used, [id, (&Millis::now(), Type::TIMESTAMPTZ)]).await
        }
        (Outcome::Gone, "browser") => drop_browser(db, device.id, None).await.map(|_| ()),
        (Outcome::Gone, kind) => db.run(&DROP_PHONE, [id, (&kind, Type::TEXT)]).await,
        (Outcome::Lost, _) => Ok(()),
    }
}

/// A browser is not to come back by itself either: whoever signs in there
/// again would be asked to (see the table dropped_push_endpoints).
const DROP_BROWSER: Query = Query {
    name: "drop a browser",
    sql: "
WITH gone AS (DELETE FROM push_subscriptions WHERE id = $1 AND ($2::bigint IS NULL OR user_id = $2) RETURNING endpoint),
forgotten AS (
  DELETE FROM dropped_push_endpoints WHERE endpoint_hash IN (SELECT encode(sha256(convert_to(endpoint, 'UTF8')), 'hex') FROM gone)
)
SELECT 1 FROM gone",
};

/// Whether it was there, and `whose` if that matters.
pub async fn drop_browser(db: &Connection, id: Id, whose: Option<Id>) -> Result<bool, Failed> {
    db.any(&DROP_BROWSER, [(&id, Type::INT8), (&whose, Type::INT8)]).await
}
