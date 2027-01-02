//! Who watches over whom (apps/api/src/routes/family.ts).

mod blocks;
pub mod in_time;
mod invite;
mod limits;
mod links;
#[cfg(test)]
mod meanwhile;
pub mod requests;
mod view;
mod words;

use crate::family::{Limits, limits};
use crate::request::{Answer, Cx, ok};
use crate::routes::{Route, routes};
use crate::signin::person;
use serde::Serialize;
use tokio::try_join;
use zk_app::{guarded, minor};
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

pub static ROUTES: &[Route] = routes![
    GET "/api/v1/family/me" => person(summary),
    POST "/api/v1/family/links" => person(links::ask),
    POST "/api/v1/family/links/:parentId/accept" => person(links::accept),
    DELETE "/api/v1/family/links/:otherId" => person(links::end),
    POST "/api/v1/family/children/:childId/guardians/:userId/accept" => person(links::accept_other),
    DELETE "/api/v1/family/children/:childId/guardians/:userId" => person(links::refuse_other),
    POST "/api/v1/family/request-parent" => person(invite::invite),
    POST "/api/v1/family/child-requests/:childId/accept" => person(links::accept_child),
    GET "/api/v1/family/children/:childId/restrictions" => person(limits::show),
    PATCH "/api/v1/family/children/:childId/restrictions" => person(limits::change),
    GET "/api/v1/family/children/:childId/watch-words" => person(words::list),
    POST "/api/v1/family/children/:childId/watch-words" => person(words::add),
    DELETE "/api/v1/family/children/:childId/watch-words" => person(words::remove),
    GET "/api/v1/family/children/:childId/channels" => person(view::chats),
    GET "/api/v1/family/children/:childId/channels/:channelId/messages" => person(view::messages),
    GET "/api/v1/family/children/:childId/friends" => person(view::ties),
    GET "/api/v1/family/children/:childId/guilds" => person(view::servers),
    GET "/api/v1/family/children/:childId/flags" => person(view::flags),
    POST "/api/v1/family/flags/:id/reviewed" => person(view::seen),
    POST "/api/v1/family/children/:childId/blocked-users" => person(blocks::block),
    DELETE "/api/v1/family/children/:childId/blocked-users/:userId" => person(blocks::unblock),
    POST "/api/v1/family/children/:childId/blocked-guilds" => person(blocks::keep_out),
    DELETE "/api/v1/family/children/:childId/blocked-guilds/:guildId" => person(blocks::let_in),
    GET "/api/v1/family/requests" => person(requests::list),
    POST "/api/v1/family/requests/friend" => person(requests::for_a_friend),
    POST "/api/v1/family/requests/guild" => person(requests::for_a_server),
    POST "/api/v1/family/requests/:id/approve" => person(requests::approve),
    POST "/api/v1/family/requests/:id/deny" => person(requests::deny),
];

row! {
    struct Age { minor: bool, created_at: Millis }
}

const AGE: Query = Query {
    name: "age",
    sql: concat!("SELECT ", minor!("u"), " AS minor, created_at FROM users u WHERE id = $1"),
};

/// Nobody has answered for 30 days. From then on it is no different from none,
/// and once a day it is deleted (in_time.rs).
macro_rules! ran_out {
    ($it:literal, $since:expr) => {
        concat!("(", $it, ".status = 'pending' AND coalesce(", $since, " <= now() - interval '30 days', false))")
    };
}

macro_rules! request_ran_out {
    ($request:literal) => {
        $crate::areas::family::ran_out!($request, concat!($request, ".created_at"))
    };
}

/// One that a child has asked for, or that waits for a guardian. What an adult
/// has asked for stays until somebody answers.
macro_rules! link_ran_out {
    ($link:literal) => {
        $crate::areas::family::ran_out!($link, concat!("coalesce(", $link, ".agreed_at, CASE WHEN ", $link, ".initiated_by = 'child' THEN ", $link, ".created_at END)"))
    };
}
use {link_ran_out, ran_out, request_ran_out};

/// Whoever was asked has said yes to a link.
macro_rules! agreed {
    ($link:literal) => {
        concat!("(", $link, ".status = 'pending' AND ", $link, ".agreed_at IS NOT NULL AND NOT ", $crate::areas::family::link_ran_out!($link), ")")
    };
}
use agreed;

/// Who has to say yes to another guardian of a child: whoever is one, also while
/// the child's age says that it needs none, for that may not be its real one.
/// But one who is banned for good never answers.
macro_rules! has_a_say {
    ($link:literal, $keeper:literal) => {
        concat!($link, ".status = 'active' AND NOT (", $keeper, ".banned_at IS NOT NULL AND ", $keeper, ".banned_until IS NULL)")
    };
}
use has_a_say;

/// And the child has a guardian, who hasn't said yes yet. As soon as it has
/// none, this is a link that nobody has answered: nobody becomes a guardian by
/// somebody else leaving.
macro_rules! waits_for_guardian {
    ($link:literal) => {
        concat!(
            agreed!($link),
            " AND EXISTS (SELECT 1 FROM parent_child_links h JOIN users keeper ON keeper.id = h.parent_id WHERE h.child_id = ",
            $link,
            ".child_id AND ",
            has_a_say!("h", "keeper"),
            ")"
        )
    };
}

row! {
    struct Link { of_guardian: bool, active: bool, initiated_by: String, since: Millis, email: Option<String>, waits: bool }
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

/// The columns of a [`Relative`], of the person `u`.
macro_rules! relative {
    () => {
        "u.id, u.username, u.display_name, u.avatar_url, CASE WHEN u.status = 'invisible' THEN 'offline' ELSE u.status::text END AS status,
  CASE WHEN u.status NOT IN ('offline', 'invisible') THEN u.custom_status END AS custom_status"
    };
}
use relative;

/// `of_guardian`: whoever asks is the guardian, and the relative the child.
/// `email`: only for the child, of a guardian whom they have asked.
const LINKS: Query = Query {
    name: "family",
    sql: concat!(
        "
SELECT l.parent_id = $1 AS of_guardian, l.status = 'active' AS active, l.initiated_by, l.created_at AS since,
  CASE WHEN l.child_id = $1 AND l.status = 'pending' AND l.initiated_by = 'child' THEN u.email END AS email, ",
        waits_for_guardian!("l"),
        " AS waits, ",
        relative!(),
        "
FROM parent_child_links l JOIN users u ON u.id = CASE WHEN l.parent_id = $1 THEN l.child_id ELSE l.parent_id END
WHERE (l.parent_id = $1 OR l.child_id = $1) AND l.status IN ('pending', 'active') AND NOT ",
        link_ran_out!("l"),
        "
ORDER BY l.created_at, u.id"
    ),
};

row! {
    /// No status: they may not know each other.
    #[derive(Clone, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Brief { id: Id, username: String, display_name: String, avatar_url: Option<String> }
}

row! {
    struct Beside { child: Id, holds: bool }
}

/// For each child someone watches over: the other guardians, and those who wait
/// for a yes to become one.
const BESIDE: Query = Query {
    name: "the other guardians",
    sql: concat!(
        "
SELECT l.child_id AS child, l.status = 'active' AS holds, u.id, u.username, u.display_name, u.avatar_url
FROM parent_child_links mine JOIN users ward ON ward.id = mine.child_id
JOIN parent_child_links l ON l.child_id = mine.child_id AND l.parent_id <> $1 JOIN users u ON u.id = l.parent_id
WHERE mine.parent_id = $1 AND ",
        guarded!("mine", "ward"),
        " AND (l.status = 'active' OR ",
        agreed!("l"),
        " AND NOT ",
        minor!("u"),
        ") ORDER BY u.id"
    ),
};

#[derive(Serialize)]
struct Watched {
    #[serde(flatten)]
    relative: Relative,
    since: Millis,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Ward {
    #[serde(flatten)]
    watched: Watched,
    guardians: Vec<Brief>,
    asking_guardians: Vec<Brief>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Asked {
    #[serde(flatten)]
    relative: Relative,
    #[serde(skip_serializing_if = "is_false")]
    waits_for_guardian: bool,
}

fn is_false(it: &bool) -> bool {
    !it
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
    children: Vec<Ward>,
    outgoing_requests: Vec<Asked>,
    incoming_child_requests: Vec<Relative>,
    supervised_by: Vec<Watched>,
    incoming_requests: Vec<Relative>,
    outgoing_parent_requests: Vec<Asked>,
}

const DAY: i64 = 24 * 60 * 60 * 1000;
/// How long a new account may go without a guardian. It is only shown.
const GRACE: i64 = 30 * DAY;

async fn summary(cx: &Cx, me: Id) -> Answer {
    let db = cx.db.connection().await?;
    let alone = [me];
    let who = [(&me as _, Type::INT8)];
    let (mut limits, age, links, beside) = try_join!(limits(&db, &alone), db.one(&AGE, who.clone()), db.all(&LINKS, who.clone()), db.all(&BESIDE, who.clone()))?;
    let (age, links, beside): (Option<Age>, Vec<(Link, Relative)>, Vec<(Beside, Brief)>) = (age, links, beside);
    let others = |child, holds| beside.iter().filter(|(of, _)| of.child == child && of.holds == holds).map(|(_, who)| who.clone()).collect();

    let mut all = Summary { restrictions: limits.remove(&me), ..Summary::default() };
    for (link, relative) in links {
        let watched = |relative| Watched { relative, since: link.since };
        let asked = |relative| Asked { relative, waits_for_guardian: link.waits };
        let by_child = link.initiated_by == "child";
        match (link.active, link.of_guardian) {
            (true, true) => all.children.push(Ward { guardians: others(relative.id, true), asking_guardians: others(relative.id, false), watched: watched(relative) }),
            (true, false) => all.supervised_by.push(watched(relative)),
            // To whom they have said yes themselves, they are no different from
            // somebody who has asked.
            (false, true) if by_child && !link.waits => all.incoming_child_requests.push(relative),
            (false, true) => all.outgoing_requests.push(asked(relative)),
            (false, false) if by_child => {
                // The address they typed, and nothing of whose it is.
                let email = link.email.unwrap_or_default();
                all.outgoing_parent_requests.push(asked(Relative {
                    id: cx.handles.of(me, relative.id),
                    username: email.clone(),
                    display_name: email,
                    avatar_url: None,
                    status: "offline".into(),
                    custom_status: None,
                }));
            }
            (false, false) if link.waits => all.outgoing_parent_requests.push(asked(relative)),
            (false, false) => all.incoming_requests.push(relative),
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::App;

    #[tokio::test]
    async fn nobody_waits_longer_than_thirty_days() {
        const SQL: &str = concat!(
            "SELECT array_agg(n ORDER BY n) FILTER (WHERE ",
            link_ran_out!("l"),
            "), array_agg(n ORDER BY n) FILTER (WHERE ",
            request_ran_out!("l"),
            ") FROM (SELECT n, status, asked_by AS initiated_by, now() - asked AS created_at, now() - agreed AS agreed_at FROM (VALUES
  (1, 'pending', 'child', interval '30 days', NULL),
  (2, 'pending', 'child', interval '29 days 23:59:59', NULL),
  (3, 'pending', 'parent', interval '900 days', NULL),
  (4, 'pending', 'parent', interval '31 days', interval '30 days'),
  (5, 'pending', 'parent', interval '900 days', interval '29 days 23:59:59'),
  (6, 'pending', 'child', interval '59 days', interval '29 days 23:59:59'),
  (7, 'active', 'child', interval '900 days', interval '900 days'),
  (8, 'revoked', 'child', interval '900 days', NULL)
) links (n, status, asked_by, asked, agreed)) l"
        );
        let Some(app) = App::for_tests() else { return };
        let over = app.db.rows(&Query { name: "test", sql: SQL }, &[]).await.unwrap();
        assert_eq!([over[0].get::<_, Vec<i32>>(0), over[0].get(1)], [vec![1, 4], vec![1, 3, 4, 5, 6]]);
    }
}
