//! Whether we are there (apps/api/src/routes/health.ts). While Node stands
//! behind us it is asked that itself: without it we would be no good.

use crate::request::{Answer, Cx, not_now, ok};
use crate::routes::{Route, routes};
use serde_json::json;
use zk_app::signin::anyone;
use zk_core::db::Query;

pub static ROUTES: &[Route] = routes![
    GET "/health" => anyone(is_up),
    GET "/health/ready" => anyone(is_ready),
];

/// And which version, for whoever has just brought it up to date.
async fn is_up(cx: &Cx, (): ()) -> Answer {
    ok(&json!({ "status": "ok", "uptimeSeconds": cx.started.elapsed().as_secs(), "version": cx.version }))
}

const ANYTHING: Query = Query { name: "is it there", sql: "SELECT 1" };

/// Whether we are of any use.
async fn is_ready(cx: &Cx, (): ()) -> Answer {
    let Err(why) = cx.db.run(&ANYTHING, []).await else { return ok(&json!({ "status": "ready" })) };
    log!(Warn, "readiness check failed", err = why.to_string());
    not_now(&json!({ "status": "not-ready", "reason": "database-unreachable" }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use zk_app::app::App;
    use zk_core::db::{Db, address};

    fn said(answer: Answer) -> (u16, String) {
        answer.map(|reply| (reply.status.as_u16(), reply.body)).ok().unwrap()
    }

    #[tokio::test]
    async fn is_ready_with_a_database() {
        let Some(app) = App::for_tests() else { return };
        let cx = Cx::for_tests(&app, Vec::new(), "");
        assert_eq!(said(is_up(&cx, ()).await), (200, r#"{"status":"ok","uptimeSeconds":0,"version":"dev"}"#.into()));
        assert_eq!(said(is_ready(&cx, ()).await), (200, r#"{"status":"ready"}"#.into()));
    }

    #[tokio::test(start_paused = true)]
    async fn is_not_without_one() {
        let Some(app) = App::for_tests() else { return };
        let mut app = Arc::into_inner(app).unwrap();
        app.db = Db::start(&address("postgres://nobody:x@127.0.0.1:1/none", "test").unwrap(), 1);
        let cx = Cx::for_tests(&Arc::new(app), Vec::new(), "");
        assert_eq!(said(is_ready(&cx, ()).await), (503, r#"{"reason":"database-unreachable","status":"not-ready"}"#.into()));
    }
}
