//! For tests of what happens at the same moment: in the stories of the twin
//! there is one thing after the other.

use crate::app::App;
use crate::request::{Answer, Cx};
use crate::routes::Route;
use crate::upload::Upload;
use hyper::header::{AUTHORIZATION, CONTENT_TYPE};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;
use tokio::join;
use tokio::sync::{Mutex, MutexGuard};
use tokio::time::sleep;
use zk_core::db::{Connection, Db, Query, for_tests};
use zk_core::id::Id;

/// Some rows in the database for tests.
pub struct Scene {
    pub app: Arc<App>,
    /// Somebody else, on another server.
    pub other: Connection,
    gone: &'static [&'static str],
    _alone: MutexGuard<'static, ()>,
}

const WAITED_FOR: Query = Query {
    name: "does somebody wait for us",
    sql: "SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY (pg_blocking_pids(pid))",
};

impl Scene {
    /// `None` without that database. `gone` removes what `there` puts there, also
    /// what a test before left behind that broke down.
    pub async fn with(gone: &'static [&'static str], there: &[&'static str]) -> Option<Scene> {
        static ONE_AT_A_TIME: Mutex<()> = Mutex::const_new(());
        let app = App::for_tests()?;
        app.ids.take(1022);
        let other = Db::start(&for_tests()?, 1).connection().await.unwrap();
        let scene = Scene { app, other, gone, _alone: ONE_AT_A_TIME.lock().await };
        scene.run(gone).await;
        scene.run(there).await;
        Some(scene)
    }

    pub async fn run(&self, all: &[&'static str]) {
        for sql in all {
            self.other.rows(&Query { name: "test", sql }, &[]).await.unwrap_or_else(|why| panic!("{why}: {sql}"));
        }
    }

    pub async fn ends(self) {
        self.run(self.gone).await;
    }

    /// A request, with what its path names.
    pub fn asked(&self, names: &[(&'static str, Id)], body: &Value) -> Cx {
        let head = hyper::Request::post("/").header(CONTENT_TYPE, "application/json").body(()).unwrap().into_parts().0;
        let names = names.iter().map(|(name, id)| (*name, id.to_string())).collect();
        Cx::new(self.app.clone(), head, names, Upload::read(body.to_string().into()))
    }

    /// What the apps of somebody who is signed in send along.
    pub fn token_of(&self, who: Id) -> String {
        let access = json!(self.app.tokens.access(who, who));
        format!("Bearer {}", access["accessToken"].as_str().expect("a token"))
    }

    /// Somebody asks a route, or nobody does, with `named` for each name in its
    /// path.
    pub async fn ask(&self, route: &Route, who: Option<Id>, named: &str) -> Answer {
        let parts = || route.path.split('/').map(|part| part.strip_prefix(':').ok_or(part));
        let path: Vec<&str> = parts().map(|part| part.map_or_else(|word| word, |_| named)).collect();
        let mut request = hyper::Request::builder().method(route.method.clone()).uri(path.join("/"));
        if let Some(who) = who {
            request = request.header(AUTHORIZATION, self.token_of(who));
        }
        let head = request.body(()).expect("nothing odd in it").into_parts().0;
        let cx = Cx::new(self.app.clone(), head, parts().flatten().map(|name| (name, named.to_owned())).collect(), Upload::none());
        route.run.expect("not left to node")(&cx).await
    }

    /// `them`, while somebody else has already done `first`, and saves it only
    /// when they wait for it.
    pub async fn meanwhile<T>(&self, first: &[&'static str], them: impl Future<Output = T>) -> T {
        self.run(&["BEGIN"]).await;
        self.run(first).await;
        let save = async {
            self.waited_for().await;
            // There can be more of them. After 200 ms they let go and ask again.
            sleep(Duration::from_millis(100)).await;
            self.run(&["COMMIT"]).await;
        };
        join!(them, save).0
    }

    /// Until somebody waits for `other`. They may have to connect first.
    pub async fn waited_for(&self) {
        for _ in 0..200 {
            if self.other.any(&WAITED_FOR, []).await.unwrap() {
                break;
            }
            sleep(Duration::from_millis(10)).await;
        }
    }
}
