//! Who watches over whom (apps/api/src/routes/family.ts).

use crate::family::{Limits, limits};
use crate::request::{Answer, Cx, ok};
use crate::routes::{Route, routes};
use crate::signin::person;
use serde::Serialize;
use tokio::try_join;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

pub const ROUTES: &[Route] = routes![
    GET "/api/v1/family/me" => person(summary),
];

row! {
    struct Age { minor: bool, created_at: Millis }
}

const AGE: Query = Query {
    name: "age",
    sql: "
SELECT coalesce(date_of_birth <= today - interval '13 years' AND date_of_birth > today - interval '18 years', false) AS minor, created_at
FROM users, (SELECT (now() AT TIME ZONE 'UTC')::date AS today) x WHERE id = $1",
};

row! {
    struct Link { of_guardian: bool, active: bool, initiated_by: String, since: Millis, email: Option<String> }
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Relative {
        id: Id,
        username: String,
        display_name: String,
        avatar_url: Option<String>,
        status: String,
        custom_status: Option<String>,
    }
}

/// `of_guardian`: whoever asks is the guardian, and the relative the child.
/// `email`: only for the child, of a guardian whom they have asked.
const LINKS: Query = Query {
    name: "family",
    sql: "
SELECT l.parent_id = $1 AS of_guardian, l.status = 'active' AS active, l.initiated_by, l.created_at AS since,
  CASE WHEN l.child_id = $1 AND l.status = 'pending' AND l.initiated_by = 'child' THEN u.email END AS email,
  u.id, u.username, u.display_name, u.avatar_url,
  CASE WHEN u.status = 'invisible' THEN 'offline' ELSE u.status::text END AS status,
  CASE WHEN u.status NOT IN ('offline', 'invisible') THEN u.custom_status END AS custom_status
FROM parent_child_links l JOIN users u ON u.id = CASE WHEN l.parent_id = $1 THEN l.child_id ELSE l.parent_id END
WHERE (l.parent_id = $1 OR l.child_id = $1) AND l.status IN ('pending', 'active')
ORDER BY l.created_at, u.id",
};

#[derive(Serialize)]
struct Watched {
    #[serde(flatten)]
    relative: Relative,
    since: Millis,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    restrictions: Option<Limits>,
    is_minor: bool,
    /// Always false: without a guardian the limits are there from the start.
    grace_active: bool,
    grace_days_remaining: Option<i64>,
    restricted_heavily: bool,
    children: Vec<Watched>,
    outgoing_requests: Vec<Relative>,
    incoming_child_requests: Vec<Relative>,
    supervised_by: Vec<Watched>,
    incoming_requests: Vec<Relative>,
    outgoing_parent_requests: Vec<Relative>,
}

const DAY: i64 = 24 * 60 * 60 * 1000;
/// How long a new account may go without a guardian. It is only shown.
const GRACE: i64 = 30 * DAY;

async fn summary(cx: &Cx, me: Id) -> Answer {
    let db = cx.db.connection().await?;
    let alone = [me];
    let (mut limits, age, links) = try_join!(limits(&db, &alone), db.one(&AGE, [(&me, Type::INT8)]), db.all(&LINKS, [(&me, Type::INT8)]))?;
    let (age, links): (Option<Age>, Vec<(Link, Relative)>) = (age, links);

    let mut all = Summary { restrictions: limits.remove(&me), ..Summary::default() };
    for (link, relative) in links {
        let watched = |relative| Watched { relative, since: link.since };
        match (link.active, link.of_guardian, link.initiated_by.as_str()) {
            (true, true, _) => all.children.push(watched(relative)),
            (true, false, _) => all.supervised_by.push(watched(relative)),
            (false, true, "parent") => all.outgoing_requests.push(relative),
            (false, true, "child") => all.incoming_child_requests.push(relative),
            (false, false, "parent") => all.incoming_requests.push(relative),
            (false, false, "child") => {
                // The address they typed, and nothing of whose it is.
                let email = link.email.unwrap_or_default();
                all.outgoing_parent_requests.push(Relative {
                    id: cx.handles.of(me, relative.id),
                    username: email.clone(),
                    display_name: email,
                    avatar_url: None,
                    status: "offline".into(),
                    custom_status: None,
                });
            }
            _ => {}
        }
    }
    if let Some(age) = age.filter(|a| a.minor) {
        all.is_minor = true;
        if all.supervised_by.is_empty() {
            all.restricted_heavily = true;
            let left = GRACE - (Millis::now().0 - age.created_at.0);
            all.grace_days_remaining = Some((left + DAY - 1).div_euclid(DAY).max(0));
        }
    }
    ok(&all)
}
