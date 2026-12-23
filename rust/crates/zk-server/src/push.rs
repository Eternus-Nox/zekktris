//! Notifications on phones and in browsers (apps/api/src/services/push.ts).
//!
//! They are a courtesy: nobody waits for them, and what goes wrong is logged.

mod apple;
mod browsers;
mod google;
mod keys;
mod service;

use crate::app::App;
use crate::lists::grouped;
use crate::outside::Outside;
use apple::Apple;
use browsers::Browsers;
use google::Google;
use serde::Serialize;
use serde_json::{Map, Value};
use std::sync::Arc;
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
    /// Which buttons an iPhone shows with it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<&'static str>,
    /// For an iPhone the same as the tag, if it is one that arrived twice.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collapse_id: Option<String>,
    /// The app on an iPhone may change it before it is shown.
    #[serde(skip_serializing_if = "crate::people::is_false")]
    pub mutable_content: bool,
    /// For the app.
    #[serde(skip_serializing_if = "Map::is_empty")]
    pub data: Map<String, Value>,
}

row! {
    #[derive(Debug, Clone)]
    struct Device {
        id: Id,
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
    trusted: Option<String>,
}

impl Settings {
    pub fn read(s: &zk_core::settings::Settings<impl Fn(&str) -> Option<String>>) -> Settings {
        Settings {
            browsers: browsers::Settings::read(s),
            apple: apple::Settings::read(s),
            google: google::Settings::read(s),
            trusted: s.text("NODE_EXTRA_CA_CERTS"),
        }
    }
}

pub struct Push {
    pub browsers: Option<Browsers>,
    pub apple: Apple,
    pub google: Option<Google>,
    outside: Outside,
    places: [Semaphore; 4],
}

impl Push {
    pub fn new(settings: Settings) -> Push {
        Push {
            browsers: settings.browsers.and_then(Browsers::new),
            apple: Apple::new(settings.apple),
            google: settings.google.and_then(Google::new),
            outside: Outside::new(settings.trusted.as_deref()),
            places: [const { Semaphore::const_new(AT_ONCE) }; 4],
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

/// An iPhone's other token, for calls, is no place for these.
const DEVICES: Query = Query {
    name: "devices to notify",
    sql: "
SELECT id, 'browser' AS kind, endpoint AS address, p256dh, auth FROM push_subscriptions WHERE user_id = $1
UNION ALL
SELECT id, platform, token, NULL, NULL FROM apns_device_tokens WHERE user_id = $1 AND platform IN ('ios', 'android')",
};

/// To every device of someone. Returns when each of them has it, or won't get
/// it.
pub async fn notify(app: Arc<App>, whom: Id, what: Notification) {
    let devices: Vec<Device> = match app.db.all(&DEVICES, [(&whom, Type::INT8)]).await {
        Ok(devices) => devices,
        Err(why) => return log!(Warn, "push: cannot look up the devices", err = why.to_string()),
    };
    let what = Arc::new(what);
    let mut lanes = JoinSet::new();
    for (lane, devices) in grouped(devices, |d| app.push.lane(d)) {
        if let Some(lane) = lane {
            lanes.spawn(send_all(app.clone(), lane, devices, what.clone()));
        }
    }
    lanes.join_all().await;
}

async fn send_all(app: Arc<App>, lane: Lane, devices: Vec<Device>, what: Arc<Notification>) {
    let mut under_way = JoinSet::new();
    for device in devices {
        let (app, what) = (app.clone(), what.clone());
        under_way.spawn(async move {
            let place = app.push.places[lane as usize].acquire().await;
            let outcome = app.push.send(&device, &what).await;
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
