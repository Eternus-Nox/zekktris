//! A link between a guardian and a child: one of them asks, and it holds once
//! the other says yes.

use crate::guardians::{is_minor, tell_child, tell_family};
use crate::locks::{lock, lock_family};
use crate::people::must_still_be_there;
use crate::refusal::{Refusal, bad_request, conflict, email_not_verified, forbidden, too_often};
use crate::request::{Answer, Cx, With, created, just_ok};
use serde::Serialize;
use std::time::Duration;
use zk_app::guarded;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::{js, row};

/// Those who hold, not those who are asked.
const MOST_GUARDIANS: i64 = 2;
const MOST_CHILDREN: i64 = 6;

row! {
    struct Taken { guardians: i64, children: i64 }
}

const TAKEN: Query = Query {
    name: "places taken in a family",
    sql: concat!(
        "
SELECT (SELECT count(*) FROM parent_child_links l JOIN users u ON u.id = l.child_id WHERE l.child_id = $1 AND ",
        guarded!("l", "u"),
        ") AS guardians,
  (SELECT count(*) FROM parent_child_links l JOIN users u ON u.id = l.child_id WHERE l.parent_id = $2 AND ",
        guarded!("l", "u"),
        ") AS children"
    ),
};

async fn taken(db: &Connection, child: Id, guardian: Id) -> Result<Taken, Failed> {
    let taken: Option<Taken> = db.one(&TAKEN, [(&child, Type::INT8), (&guardian, Type::INT8)]).await?;
    Ok(taken.expect("a row without conditions"))
}

async fn must_be_of_age(db: &Connection, me: Id) -> Result<(), Refusal> {
    if is_minor(db, me).await? { Err(forbidden("Minors cannot supervise other accounts")) } else { Ok(()) }
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Child { id: Id, username: String, display_name: String, avatar_url: Option<String> }
}

const CHILD: Query = Query {
    name: "a child by name",
    sql: "SELECT id, username, display_name, avatar_url FROM users WHERE lower(username) = lower($1) AND NOT is_bot AND deleted_at IS NULL LIMIT 1",
};

/// Whichever of the two is the guardian.
const LINKED: Query = Query {
    name: "whether two are linked",
    sql: "SELECT 1 FROM parent_child_links WHERE (parent_id, child_id) IN (($1, $2), ($2, $1)) AND status <> 'revoked'",
};

/// One that is over begins anew, whoever had asked for it.
const ASK: Query = Query {
    name: "ask to watch over someone",
    sql: "
INSERT INTO parent_child_links (parent_id, child_id, status, initiated_by, created_at) VALUES ($1, $2, 'pending', 'parent', $3)
ON CONFLICT (parent_id, child_id) DO UPDATE SET status = 'pending', initiated_by = 'parent', created_at = $3, accepted_at = NULL, revoked_at = NULL",
};

pub const ASKING: Limit = Limit { name: "family-link", most: 20, within: Duration::from_secs(60) };

/// The guardian asks, by the child's name.
pub async fn ask(cx: &Cx, me: Id) -> Answer {
    let mut body = cx.body().await?;
    let name = body.text("username", 1..=64);
    body.done()?;
    ASKING.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    let db = cx.db.connection().await?;
    must_be_of_age(&db, me).await?;
    let child: Option<Child> = db.one(&CHILD, [(&js::trim(&name), Type::TEXT)]).await?;
    let child = child.ok_or_else(|| bad_request("No account with that username"))?;
    if child.id == me {
        return Err(bad_request("You can't supervise your own account"));
    }
    let tx = cx.db.begin().await?;
    // Two who ask each other at the same moment would both find nothing.
    lock(&tx, &format!("suplink:{}", me.min(child.id)), me.max(child.id)).await?;
    if tx.any(&LINKED, [(&me, Type::INT8), (&child.id, Type::INT8)]).await? {
        return Err(conflict("A supervision link with this account already exists"));
    }
    let taken = taken(&tx, child.id, me).await?;
    if taken.children >= MOST_CHILDREN {
        return Err(bad_request("You can supervise up to 6 accounts"));
    }
    if taken.guardians >= MOST_GUARDIANS {
        return Err(bad_request("That account already has the maximum of 2 guardians"));
    }
    tx.run(&ASK, [(&me as _, Type::INT8), (&child.id as _, Type::INT8), (&Millis::now() as _, Type::TIMESTAMPTZ)]).await?;
    must_still_be_there(&tx, &[me, child.id]).await?;
    tx.commit().await?;
    created(&With("child", &child))
}

/// The child says yes.
pub async fn accept(cx: &Cx, me: Id) -> Answer {
    let guardian = cx.path_id("parentId")?;
    begin(cx, guardian, me, "parent", "You already have the maximum of 2 guardians", "That guardian is already supervising the maximum of 6 accounts").await
}

const PROVEN: Query = Query { name: "whether an address is proven", sql: "SELECT 1 FROM users WHERE id = $1 AND email_proven_at IS NOT NULL" };

/// The guardian does. The child asked by the address, so it has to be theirs.
pub async fn accept_child(cx: &Cx, me: Id) -> Answer {
    let child = cx.path_id("childId")?;
    let db = cx.db.connection().await?;
    must_be_of_age(&db, me).await?;
    if cx.mails.is_none() {
        return Err(bad_request(
            "This server can't send email, so a request made by email can't be accepted. Send them a request from Supervise a child account instead.",
        ));
    }
    if !db.any(&PROVEN, [(&me, Type::INT8)]).await? {
        return Err(email_not_verified("Verify your email address first, then accept the request."));
    }
    begin(cx, me, child, "child", "That account already has the maximum of 2 guardians", "You can supervise up to 6 accounts").await
}

/// Only what the other one asked for.
const BEGIN: Query = Query {
    name: "begin to watch over someone",
    sql: "UPDATE parent_child_links SET status = 'active', accepted_at = $4 WHERE parent_id = $1 AND child_id = $2 AND status = 'pending' AND initiated_by = $3 RETURNING 1",
};

/// As they are without anything said, or as somebody left them once.
const LIMITS: Query = Query { name: "limits for a child", sql: "INSERT INTO child_restrictions (child_id) VALUES ($1) ON CONFLICT DO NOTHING" };

async fn begin(cx: &Cx, guardian: Id, child: Id, asked_by: &str, guardians: &str, children: &str) -> Answer {
    let tx = cx.db.begin().await?;
    lock_family(&tx, child, guardian).await?;
    let taken = taken(&tx, child, guardian).await?;
    let begun = [(&guardian as _, Type::INT8), (&child as _, Type::INT8), (&asked_by as _, Type::TEXT), (&Millis::now() as _, Type::TIMESTAMPTZ)];
    if !tx.any(&BEGIN, begun).await? {
        return Err(bad_request("No pending request from that account"));
    }
    // Not before that: only somebody who was asked may hear of these.
    if taken.guardians >= MOST_GUARDIANS {
        return Err(bad_request(guardians));
    }
    if taken.children >= MOST_CHILDREN {
        return Err(bad_request(children));
    }
    tx.commit().await?;
    // Not before: it waits for a child whose account is just being deleted, and
    // the deletion waits for the link.
    cx.db.run(&LIMITS, [(&child, Type::INT8)]).await?;
    tell_family(cx, child).await;
    just_ok()
}

row! {
    struct Link { guardian: Id, child: Id, status: String, initiated_by: String }
}

/// Nobody accepts it before we are done. One that is over can lie beside one
/// the other way round that isn't.
const LINK: Query = Query {
    name: "the link between two people",
    sql: "
SELECT parent_id AS guardian, child_id AS child, status::text AS status, initiated_by FROM parent_child_links
WHERE (parent_id, child_id) IN (($1, $2), ($2, $1)) ORDER BY parent_child_links.status = 'revoked', parent_id LIMIT 1 FOR UPDATE",
};

const END: Query = Query { name: "end a link", sql: "DELETE FROM parent_child_links WHERE parent_id = $1 AND child_id = $2" };

/// A guardian may always. A child may say no to one who asks, and has to keep
/// one that it has.
pub async fn end(cx: &Cx, me: Id) -> Answer {
    let other = cx.path_id("otherId")?;
    let tx = cx.db.begin().await?;
    let link: Option<Link> = tx.one(&LINK, [(&me, Type::INT8), (&other, Type::INT8)]).await?;
    let link = match link {
        Some(link) if link.child == me && link.status == "active" => return Err(forbidden("Only a guardian can remove parental supervision")),
        // A child doesn't know whom they have asked, only the address. That
        // there is one of that id isn't said, by nothing happening.
        Some(link) if link.child != me || link.status != "pending" || link.initiated_by != "child" => link,
        _ => {
            drop(tx);
            withdraw(cx, me, other).await?;
            return just_ok();
        }
    };
    tx.run(&END, [(&link.guardian, Type::INT8), (&link.child, Type::INT8)]).await?;
    tx.commit().await?;
    tell_child(cx, link.child).await;
    just_ok()
}

const INVITED: Query = Query {
    name: "guardians a child has asked",
    sql: "SELECT parent_id AS id FROM parent_child_links WHERE child_id = $1 AND status = 'pending' AND initiated_by = 'child'",
};

const WITHDRAW: Query = Query {
    name: "ask a guardian no longer",
    sql: "DELETE FROM parent_child_links WHERE parent_id = $1 AND child_id = $2 AND status = 'pending' AND initiated_by = 'child'",
};

/// By what stands for the guardian in the child's list. It never changed what
/// the child may do, so nobody has to hear of it.
async fn withdraw(cx: &Cx, me: Id, handle: Id) -> Result<(), Failed> {
    let invited: Vec<Id> = cx.db.all(&INVITED, [(&me, Type::INT8)]).await?;
    match invited.into_iter().find(|guardian| cx.handles.of(me, *guardian) == handle) {
        Some(guardian) => cx.db.run(&WITHDRAW, [(&guardian, Type::INT8), (&me, Type::INT8)]).await,
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::super::meanwhile::{after, between};
    use super::*;
    use crate::refusal::not_found;
    use zk_app::app::App;

    /// 8801 is a child with a guardian, 8802, whom two others ask. 8803 has
    /// five children, and asks two more. 8809 has asked for 8808.
    const THERE: [&str; 6] = [
        "DELETE FROM users WHERE id BETWEEN 8801 AND 8829",
        "INSERT INTO users (id, email, username, display_name, password_hash) SELECT n, n || '@x', 'u' || n, 'u', 'x' FROM generate_series(8801, 8820) n",
        "INSERT INTO parent_child_links (parent_id, child_id, status) SELECT 8803, n, 'active' FROM generate_series(8811, 8815) n",
        "INSERT INTO parent_child_links (parent_id, child_id, status) VALUES (8802, 8801, 'active'), (8804, 8801, 'pending'), (8806, 8801, 'pending')",
        "INSERT INTO parent_child_links (parent_id, child_id, status) VALUES (8803, 8810, 'pending'), (8803, 8816, 'pending'), (8805, 8817, 'pending'), (8807, 8820, 'pending')",
        "INSERT INTO parent_child_links (parent_id, child_id, initiated_by) VALUES (8808, 8809, 'child')",
    ];

    #[tokio::test]
    async fn waits_for_what_others_do_to_the_same_family() {
        let Some(app) = App::for_tests() else { return };
        for sql in THERE {
            app.db.rows(&Query { name: "test", sql }, &[]).await.unwrap();
        }
        let (child, busy, stranger) = (Id(8801), Id(8803), Id(8804));
        let to = |name, id: Id| Cx::for_tests(&app, vec![(name, id.to_string())], "");

        // The child's last place, and then the guardian's, goes to another.
        let cx = to("parentId", stranger);
        let taken = ["SELECT pg_advisory_xact_lock(hashtext('supchild:8801'))", "UPDATE parent_child_links SET status = 'active' WHERE parent_id = 8806"];
        assert_eq!(after(taken, async move { accept(&cx, child).await }).await.err(), Some(bad_request("You already have the maximum of 2 guardians")));
        let cx = to("parentId", busy);
        let taken = ["SELECT pg_advisory_xact_lock(hashtext('supparent:8803'))", "UPDATE parent_child_links SET status = 'active' WHERE parent_id = 8803 AND child_id = 8810"];
        let full = "That guardian is already supervising the maximum of 6 accounts";
        assert_eq!(after(taken, async move { accept(&cx, Id(8816)).await }).await.err(), Some(bad_request(full)));

        // Each asks the other.
        let cx = Cx::for_tests(&app, Vec::new(), r#"{"username":"u8819"}"#);
        let asking = ["SELECT pg_advisory_xact_lock(hashtextextended('suplink:8818:8819', 0))", "INSERT INTO parent_child_links (parent_id, child_id) VALUES (8819, 8818)"];
        assert_eq!(after(asking, async move { ask(&cx, Id(8818)).await }).await.err(), Some(conflict("A supervision link with this account already exists")));

        // They delete the account when somebody has just found it.
        let cx = Cx::for_tests(&app, Vec::new(), r#"{"username":"u8819"}"#);
        let deleted = ["SELECT 1 FROM users WHERE id = 8819 FOR UPDATE", "UPDATE users SET deleted_at = now() WHERE id = 8819"];
        assert_eq!(after(deleted, async move { ask(&cx, Id(8802)).await }).await.err(), Some(not_found("User")));
        assert!(app.db.rows(&Query { name: "test", sql: "SELECT 1 FROM parent_child_links WHERE parent_id = 8802 AND child_id = 8819" }, &[]).await.unwrap().is_empty());

        // The child wants to say no when they have just said yes.
        let cx = to("otherId", Id(8805));
        let accepted = ["UPDATE parent_child_links SET status = 'active' WHERE parent_id = 8805", "SELECT 1"];
        assert_eq!(after(accepted, async move { end(&cx, Id(8817)).await }).await.err(), Some(forbidden("Only a guardian can remove parental supervision")));

        // The child takes back its wish when the guardian has just said yes.
        let cx = to("otherId", app.handles.of(Id(8809), Id(8808)));
        assert!(after(["UPDATE parent_child_links SET status = 'active' WHERE parent_id = 8808"], async move { end(&cx, Id(8809)).await }).await.is_ok());
        assert_eq!(app.db.rows(&Query { name: "test", sql: "SELECT 1 FROM parent_child_links WHERE parent_id = 8808 AND status = 'active'" }, &[]).await.unwrap().len(), 1);

        // The child says yes while its account goes: that holds the account,
        // and then wants the link.
        let cx = to("parentId", Id(8807));
        let goes = ["SELECT 1 FROM users WHERE id = 8820 FOR UPDATE"];
        assert!(between(goes, async move { accept(&cx, Id(8820)).await }, "DELETE FROM parent_child_links WHERE child_id = 8820").await.is_ok());

        // This one has no mail set up.
        let refused = accept_child(&to("childId", child), stranger).await.err().unwrap();
        assert!(refused.body().contains("This server can't send email, so a request made by email can't be accepted."));
        app.db.rows(&Query { name: "test", sql: THERE[0] }, &[]).await.unwrap();
    }
}
