//! What time does to families (apps/api/src/services/supervisionAgeSweep.ts).

use super::{link_ran_out, request_ran_out};
use crate::app::App;
use crate::guardians::tell_child;
use crate::refusal::Refusal;
use std::collections::BTreeSet;
use std::sync::Arc;
use zk_app::grown_up;
use zk_core::db::Query;
use zk_core::id::Id;

/// Nobody has a guardian from 18 on, whatever stands here (guardians.rs).
const GROWN_UP: Query = Query {
    name: "links of children who have grown up end",
    sql: concat!(
        "UPDATE parent_child_links l SET status = 'revoked', revoked_at = now() FROM users u WHERE u.id = l.child_id AND l.status = 'active' AND ",
        grown_up!("u"),
        " RETURNING child_id AS id"
    ),
};

pub async fn let_grown_up_go(app: &Arc<App>) -> Result<(), Refusal> {
    end(app, &GROWN_UP).await
}

/// From before a bot could be nobody's guardian: a child could ask itself with
/// one of its own, and lift all its limits with it.
const OF_BOTS: Query = Query {
    name: "links in which a bot is the guardian end",
    sql: "
UPDATE parent_child_links l SET status = 'revoked', revoked_at = now() FROM users u
WHERE u.id = l.parent_id AND u.is_bot AND l.status IN ('pending', 'active') RETURNING child_id AS id",
};

pub async fn let_go_of_bots(app: &Arc<App>) -> Result<(), Refusal> {
    end(app, &OF_BOTS).await
}

/// Their apps go by what they heard last.
async fn end(app: &Arc<App>, which: &Query) -> Result<(), Refusal> {
    let children: Vec<Id> = app.db.all(which, []).await?;
    if !children.is_empty() {
        log!(Info, which.name, count = children.len());
    }
    for child in children.into_iter().collect::<BTreeSet<_>>() {
        tell_child(app, child).await;
    }
    Ok(())
}

const AT_ONCE: usize = 500;
/// What is left after so many steps waits for the next day.
const STEPS: usize = 100;

/// Asked anew at this moment, it isn't over any more: then its row is locked, or
/// no longer what it was.
macro_rules! forget {
    ($table:literal, $key:literal, $over:expr) => {
        concat!("DELETE FROM ", $table, " it WHERE (", $key, ") IN (SELECT ", $key, " FROM ", $table, " it WHERE ", $over, " LIMIT 500 FOR UPDATE SKIP LOCKED) AND ", $over, " RETURNING child_id AS id")
    };
}

const UNANSWERED: [Query; 2] = [
    Query { name: "requests that nobody has answered are forgotten", sql: forget!("child_requests", "id", request_ran_out!("it")) },
    Query { name: "links that nobody has answered are forgotten", sql: forget!("parent_child_links", "parent_id, child_id", link_ran_out!("it")) },
];

/// They have been no different from none since they ran out, so nobody has to
/// hear of it.
pub async fn forget_unanswered(app: &Arc<App>) -> Result<(), Refusal> {
    for which in &UNANSWERED {
        let mut count = 0;
        for _ in 0..STEPS {
            let gone: Vec<Id> = app.db.all(which, []).await?;
            count += gone.len();
            if gone.len() < AT_ONCE {
                break;
            }
        }
        if count > 0 {
            log!(Info, which.name, count = count);
        }
    }
    Ok(())
}
