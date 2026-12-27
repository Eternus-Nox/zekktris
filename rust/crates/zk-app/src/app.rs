//! What the routes share.

use crate::about::About;
use crate::automod::AutoMod;
use crate::badges::Looks;
use crate::config::AppConfig;
use crate::cookies::Cookies;
use crate::declines::Declines;
use crate::family::Handles;
use crate::files::{Unused, Uploads};
use crate::form;
use crate::house_rules::HouseRules;
use crate::ids::Ids;
use crate::livekit::{LiveKit, Passes};
use crate::mail::Mails;
use crate::media::Media;
use crate::old_passes::OldPasses;
use crate::outside::Outside;
use crate::pictures::{Elsewhere, Pictures};
use crate::previews::Previews;
use crate::push::Push;
use crate::request;
use crate::routes::{Names, Place, Route, Table};
use crate::sealed;
use crate::speaking::Looked;
use crate::tokens::Tokens;
use crate::turns::Turns;
use crate::upload::Upload;
use hyper::body::Body as _;
use hyper::header;
use hyper::http::request::Parts;
use serde::Serialize;
use std::sync::Arc;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use zk_core::bus::{Audience, Publisher};
use zk_core::db::{Db, changing};
use zk_core::random;
use zk_core::redis::Redis;
use zk_core::token::Verifier;

/// Queries of many requests share a connection, so this is plenty.
const DATABASE_CONNECTIONS: usize = 4;
/// Each of these has a connection to itself, and some wait on it for what
/// others hold.
const TRANSACTIONS: usize = 8;
/// Changes that are one statement share these.
const FOR_CHANGES: usize = 2;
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
    pub tokens: Tokens,
    pub cookies: Cookies,
    /// For secrets in the database.
    pub sealed: sealed::Keys,
    pub outside: Arc<Outside>,
    pub pictures: Pictures,
    pub elsewhere: Elsewhere,
    pub previews: Previews,
    pub handles: Handles,
    pub about: About,
    /// The address of whoever is to be the first admin.
    pub first_admin: Option<String>,
    pub push: Push,
    /// `None` where voice isn't set up.
    pub livekit: Option<LiveKit>,
    pub passes: Option<Passes>,
    pub declines: Declines,
    /// `None` where no mail server is set up.
    pub mails: Option<Mails>,
    pub looked: Looked,
    /// Of a person's statuses, in the order in which they picked them.
    pub picks: Turns,
    pub old_passes: OldPasses,
    pub uploads: Uploads,
    pub changes: Turns,
    pub forms: Turns,
    pub unused: Unused,
    pub media: Media,
    pub badges: Looks,
    pub house_rules: HouseRules,
    pub automod: AutoMod,
    pub tasks: Tasks,
    routes: Table,
    development: bool,
}

impl App {
    /// Connects to everything from here on, on the current runtime.
    pub fn start(config: AppConfig, routes: Vec<&'static Route>) -> App {
        let redis = Redis::start(config.redis);
        let outside = Arc::new(Outside::new(config.trusted.as_deref()));
        App {
            db: Db::start(&config.database, DATABASE_CONNECTIONS).with_changes(&config.database, TRANSACTIONS, FOR_CHANGES),
            searches: Db::start(&config.database, FOR_SEARCHES),
            bus: Publisher::start(redis.clone(), random::uuid()),
            ids: Ids::start(redis.clone(), config.nodes_number),
            previews: Previews::new(outside.clone(), redis.clone()),
            redis,
            verifier: Verifier::new(&config.jwt_secret),
            tokens: config.tokens,
            cookies: config.cookies,
            sealed: config.sealed,
            outside: outside.clone(),
            pictures: Pictures::new(&config.jwt_secret, &config.public_url),
            elsewhere: Elsewhere::new(outside.clone()),
            handles: Handles::new(&config.jwt_secret),
            about: About::new(config.public_url, config.registration, config.source_code),
            first_admin: config.first_admin,
            push: Push::new(config.push, outside.clone()),
            livekit: config.livekit.and_then(|settings| LiveKit::new(settings, outside.clone())),
            passes: config.passes,
            declines: Declines::new(&config.jwt_secret),
            mails: config.mail.map(|settings| Mails::new(settings, outside)),
            looked: Looked::default(),
            picks: Turns::new(1),
            old_passes: OldPasses::default(),
            uploads: config.uploads,
            changes: Turns::new(request::MOST_CHANGES),
            forms: Turns::new(form::MOST_AT_ONCE),
            unused: Unused::default(),
            media: Media::new(config.media),
            badges: Looks::new(),
            house_rules: HouseRules::default(),
            automod: AutoMod::default(),
            tasks: Tasks::default(),
            routes: Table::new(routes, config.watched),
            development: config.development,
        }
    }

    /// Tells the apps. After the commit, if it is about something written.
    pub fn publish(&self, event: &str, to: &Audience, data: &impl Serialize) {
        changing();
        match serde_json::to_string(data) {
            Ok(data) => self.bus.publish(event, to, &data),
            Err(e) => log!(Error, "cannot write an event", event = event, err = e.to_string()),
        }
    }

    /// How it goes, for whoever runs this.
    pub fn report(&self) -> String {
        self.routes.report()
    }

    /// The route for a request, and what stands in its path for the names. In
    /// doubt there is none, and Node answers.
    pub fn route(&self, head: &Parts, body: &Upload) -> Option<(&Place, Names)> {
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
        self.routes.find(&head.method, head.uri.path()).filter(|(place, _)| {
            if place.route.only_reads() { body.is_end_stream() } else { self.ids.ready() && body.size_hint().lower() <= self.uploads.most_in(head) }
        })
    }
}

#[cfg(any(test, feature = "for-tests"))]
impl App {
    /// With the database for tests, when there is one. Nobody is at Redis.
    pub fn for_tests() -> Option<Arc<App>> {
        App::with_routes(&[])
    }

    pub fn with_routes(routes: &'static [Route]) -> Option<Arc<App>> {
        let config = AppConfig {
            database: zk_core::db::for_tests()?,
            redis: zk_core::redis::Address::parse("redis://127.0.0.1:1").unwrap(),
            jwt_secret: "x".into(),
            tokens: Tokens::read(&mut zk_core::settings::Settings::new(|name| (name == "JWT_REFRESH_SECRET").then(|| "y".into())), "x"),
            cookies: Cookies::new(3600, None, false),
            sealed: sealed::Keys::default(),
            public_url: String::new(),
            registration: String::new(),
            first_admin: None,
            source_code: String::new(),
            development: false,
            nodes_number: None,
            push: crate::push::Settings::read(&zk_core::settings::Settings::new(|_| None)),
            livekit: None,
            passes: None,
            mail: None,
            trusted: None,
            // Nobody has anything there.
            uploads: Uploads { folder: "/dev/null".into(), most: 100, most_of_a_film: 0, most_in_a_message: 10 },
            media: "/dev/null".into(),
            watched: true,
        };
        Some(Arc::new(App { ids: Ids::for_tests(), ..App::start(config, routes.iter().collect()) }))
    }
}

/// Work that goes on to its end, whatever becomes of who asked for it. The
/// program waits for it before it stops, though not for long.
pub struct Tasks(watch::Sender<bool>);

impl Default for Tasks {
    fn default() -> Tasks {
        Tasks(watch::Sender::new(false))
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

    /// The program is about to stop.
    pub fn wind_down(&self) {
        self.0.send_replace(true);
    }

    /// What takes minutes looks at this between its steps, and leaves the rest
    /// for later.
    pub fn are_to_end(&self) -> bool {
        *self.0.borrow()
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

    #[tokio::test]
    async fn long_ones_are_told_when_to_stop() {
        let tasks = Arc::new(Tasks::default());
        let (all, (started, at_work)) = (tasks.clone(), oneshot::channel());
        tasks.run(async move {
            started.send(()).unwrap();
            while !all.are_to_end() {
                tokio::task::yield_now().await;
            }
        });
        at_work.await.unwrap();
        assert!(!tasks.have_ended());
        tasks.wind_down();
        tasks.ended().await;
    }
}
