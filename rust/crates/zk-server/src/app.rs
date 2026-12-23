//! What the routes share.

use crate::about::About;
use crate::areas;
use crate::badges::Lately;
use crate::config::AppConfig;
use crate::family::Handles;
use crate::ids::Ids;
use crate::pictures::Pictures;
use crate::push::Push;
use crate::request::LARGEST_BODY;
use crate::routes::{Route, Table};
use crate::upload::Upload;
use hyper::body::Body as _;
use hyper::header;
use hyper::http::request::Parts;
use serde::Serialize;
use std::sync::Arc;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use zk_core::bus::{Audience, Publisher};
use zk_core::db::Db;
use zk_core::random;
use zk_core::redis::Redis;
use zk_core::token::Verifier;

/// Queries of many requests share a connection, so this is plenty.
const DATABASE_CONNECTIONS: usize = 4;
/// Each of these has a connection to itself.
const TRANSACTIONS: usize = 4;
/// A search can take a second or more, and what comes after it on its
/// connection waits. On these they hold up only each other, and the few other
/// lists that may read a lot.
const FOR_SEARCHES: usize = 2;

pub struct App {
    pub db: Db,
    pub searches: Db,
    pub redis: Redis,
    pub bus: Arc<Publisher>,
    pub ids: Arc<Ids>,
    pub verifier: Verifier,
    pub pictures: Pictures,
    pub handles: Handles,
    pub about: About,
    pub push: Push,
    pub badges: Lately,
    pub tasks: Tasks,
    routes: Table,
    development: bool,
}

impl App {
    /// Connects to everything from here on, on the current runtime.
    pub fn start(config: AppConfig, areas: &[String]) -> App {
        let redis = Redis::start(config.redis);
        App {
            db: Db::start(&config.database, DATABASE_CONNECTIONS).with_transactions(&config.database, TRANSACTIONS),
            searches: Db::start(&config.database, FOR_SEARCHES),
            bus: Publisher::start(redis.clone(), random::uuid()),
            ids: Ids::start(redis.clone(), config.nodes_number),
            redis,
            verifier: Verifier::new(&config.jwt_secret),
            pictures: Pictures::new(&config.jwt_secret, &config.public_url),
            handles: Handles::new(&config.jwt_secret),
            about: About::new(config.public_url, config.registration, config.source_code),
            push: Push::new(config.push),
            badges: Lately::default(),
            tasks: Tasks::default(),
            routes: Table::new(areas::named(areas)),
            development: config.development,
        }
    }

    /// Tells the apps. After the commit, if it is about something written.
    pub fn publish(&self, event: &str, to: &Audience, data: &impl Serialize) {
        match serde_json::to_string(data) {
            Ok(data) => self.bus.publish(event, to, &data),
            Err(e) => log!(Error, "cannot write an event", event = event, err = e.to_string()),
        }
    }

    /// The route for a request, and what stands in its path for the names. In
    /// doubt there is none, and Node answers.
    pub fn route(&self, head: &Parts, body: &Upload) -> Option<(&'static Route, Vec<(&'static str, String)>)> {
        let mut tokens = head.headers.get_all(header::AUTHORIZATION).iter();
        let token = tokens.next().map_or(Ok(""), |v| v.to_str()).ok()?;
        // Bots and widgets have tokens that Node alone knows. And while the
        // web app is worked on it comes from another address, which Node allows.
        let for_node = token.starts_with("Bot ")
            || token.starts_with("Intent ")
            || tokens.next().is_some()
            || self.development && head.headers.contains_key(header::ORIGIN);
        if for_node {
            return None;
        }
        self.routes.find(&head.method, head.uri.path()).filter(|(route, _)| {
            if route.only_reads() { body.is_end_stream() } else { self.ids.ready() && body.size_hint().lower() <= LARGEST_BODY }
        })
    }
}

#[cfg(test)]
impl App {
    /// With the database for tests, when there is one. Nobody is at Redis.
    pub fn for_tests() -> Option<Arc<App>> {
        let config = AppConfig {
            database: zk_core::db::for_tests()?,
            redis: zk_core::redis::Address::parse("redis://127.0.0.1:1").unwrap(),
            jwt_secret: "x".into(),
            public_url: String::new(),
            registration: String::new(),
            source_code: String::new(),
            development: false,
            nodes_number: None,
            push: crate::push::Settings::read(&zk_core::settings::Settings::new(|_| None)),
        };
        Some(Arc::new(App::start(config, &[])))
    }
}

/// Work that goes on to its end, whatever becomes of who asked for it. The
/// program waits for it before it stops.
pub struct Tasks(watch::Sender<()>);

impl Default for Tasks {
    fn default() -> Tasks {
        Tasks(watch::Sender::new(()))
    }
}

impl Tasks {
    pub fn run<T: Send + 'static>(&self, work: impl Future<Output = T> + Send + 'static) -> JoinHandle<T> {
        let running = self.0.subscribe();
        tokio::spawn(async move {
            let _running = running;
            work.await
        })
    }

    pub async fn ended(&self) {
        self.0.closed().await;
    }

    pub fn have_ended(&self) -> bool {
        self.0.is_closed()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::oneshot;

    #[tokio::test]
    async fn tasks_have_ended_when_the_last_one_has() {
        let tasks = Tasks::default();
        assert!(tasks.have_ended());
        let (go, wait) = oneshot::channel();
        let work = tasks.run(wait);
        assert!(!tasks.have_ended());
        go.send(()).unwrap();
        work.await.unwrap().unwrap();
        assert!(tasks.have_ended());
    }
}
