//! A link between a guardian and a child: one of them asks, and it holds once
//! the other says yes. If the child has a guardian already, that one has to say
//! yes too, and until then the link waits.

use super::requests::{self, ask_guardians};
use super::{Brief, agreed, has_a_say, link_ran_out};
use crate::guardians::{guardians_of, is_minor, tell_child, tell_family};
use crate::locks::{lock, lock_family};
use crate::people::{must_still_be_there, name_of};
use crate::refusal::{Refusal, bad_request, conflict, email_not_verified, forbidden, too_often};
use crate::request::{Answer, Cx, With, created, just_ok, ok};
use serde_json::json;
use std::time::Duration;
use zk_app::{guarded, minor};
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::{js, row};

/// Those who hold, not those who are asked.
const MOST_GUARDIANS: i64 = 2;
const MOST_CHILDREN: i64 = 6;
const FULL_CHILD: &str = "That account already has the maximum of 2 guardians";
const FULL_GUARDIAN: &str = "That guardian is already supervising the maximum of 6 accounts";

row! {
    struct Taken { guardians: i64, with_a_say: i64, children: i64 }
}

const TAKEN: Query = Query {
    name: "places taken in a family",
    sql: concat!(
        "
SELECT count(*) AS guardians, count(*) FILTER (WHERE ",
        has_a_say!("l", "u"),
        ") AS with_a_say,
  (SELECT count(*) FROM parent_child_links l JOIN users u ON u.id = l.child_id WHERE l.parent_id = $2 AND ",
        guarded!("l", "u"),
        ") AS children
FROM parent_child_links l JOIN users u ON u.id = l.parent_id WHERE l.child_id = $1 AND l.status = 'active'"
    ),
};

async fn taken(db: &Connection, child: Id, guardian: Id) -> Result<Taken, Failed> {
    let taken: Option<Taken> = db.one(&TAKEN, [(&child, Type::INT8), (&guardian, Type::INT8)]).await?;
    Ok(taken.expect("a row, whatever there is to count"))
}

async fn must_be_of_age(db: &Connection, me: Id) -> Result<(), Refusal> {
    if is_minor(db, me).await? { Err(forbidden("Minors cannot supervise other accounts")) } else { Ok(()) }
}

const CHILD: Query = Query {
    name: "a child by name",
    sql: "SELECT id, username, display_name, avatar_url FROM users WHERE lower(username) = lower($1) AND NOT is_bot AND deleted_at IS NULL LIMIT 1",
};

/// Whichever of the two is the guardian. Or one of them has asked the other.
pub const LINKED: Query = Query {
    name: "whether two are linked",
    sql: concat!("SELECT 1 FROM parent_child_links l WHERE (parent_id, child_id) IN (($1, $2), ($2, $1)) AND status <> 'revoked' AND NOT ", link_ran_out!("l")),
};

/// One that is over begins anew, whoever had asked for it.
const ASK: Query = Query {
    name: "ask to watch over someone",
    sql: "
INSERT INTO parent_child_links (parent_id, child_id, status, initiated_by, created_at) VALUES ($1, $2, 'pending', 'parent', $3)
ON CONFLICT (parent_id, child_id) DO UPDATE SET status = 'pending', initiated_by = 'parent', created_at = $3, agreed_at = NULL, accepted_at = NULL, revoked_at = NULL",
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
    let child: Option<Brief> = db.one(&CHILD, [(&js::trim(&name), Type::TEXT)]).await?;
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
        return Err(bad_request(FULL_CHILD));
    }
    tx.run(&ASK, [(&me as _, Type::INT8), (&child.id as _, Type::INT8), (&Millis::now() as _, Type::TIMESTAMPTZ)]).await?;
    must_still_be_there(&tx, &[me, child.id]).await?;
    tx.commit().await?;
    created(&With("child", &child))
}

/// The child says yes.
pub async fn accept(cx: &Cx, me: Id) -> Answer {
    let guardian = cx.path_id("parentId")?;
    requests::ASKING.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    say_yes(cx, guardian, me, "parent", "You already have the maximum of 2 guardians", FULL_GUARDIAN).await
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
    say_yes(cx, me, child, "child", FULL_CHILD, "You can supervise up to 6 accounts").await
}

fn nobody_waits() -> Refusal {
    bad_request("No pending request from that account")
}

row! {
    struct Agreed { is_new: bool }
}

/// Only what the other one asked for.
const BEGIN: Query = Query {
    name: "begin to watch over someone",
    sql: concat!(
        "UPDATE parent_child_links l SET status = 'active', accepted_at = $4 WHERE parent_id = $1 AND child_id = $2 AND status = 'pending' AND initiated_by = $3 AND NOT ",
        link_ran_out!("l"),
        " RETURNING true AS is_new"
    ),
};
/// Saying yes again is nothing new.
const AGREE: Query = Query {
    name: "agree to another guardian",
    sql: concat!(
        "UPDATE parent_child_links l SET agreed_at = coalesce(agreed_at, $4) WHERE parent_id = $1 AND child_id = $2 AND status = 'pending' AND initiated_by = $3 AND NOT ",
        link_ran_out!("l"),
        " RETURNING agreed_at = $4 AS is_new"
    ),
};

/// Whoever was asked does.
async fn say_yes(cx: &Cx, guardian: Id, child: Id, asked_by: &str, full_child: &str, full_guardian: &str) -> Answer {
    let tx = cx.db.begin().await?;
    lock_family(&tx, child, guardian).await?;
    let taken = taken(&tx, child, guardian).await?;
    let waits = taken.with_a_say > 0;
    let yes = [(&guardian as _, Type::INT8), (&child as _, Type::INT8), (&asked_by as _, Type::TEXT), (&Millis::now() as _, Type::TIMESTAMPTZ)];
    let agreed: Option<Agreed> = tx.one(if waits { &AGREE } else { &BEGIN }, yes).await?;
    let Agreed { is_new } = agreed.ok_or_else(nobody_waits)?;
    // Not before that: only somebody who was asked may hear of these.
    if taken.guardians >= MOST_GUARDIANS {
        return Err(bad_request(full_child));
    }
    if taken.children >= MOST_CHILDREN {
        return Err(bad_request(full_guardian));
    }
    let name = name_of(&tx, guardian).await?;
    tx.commit().await?;
    if !waits {
        return begun(cx, child).await;
    }
    if is_new {
        ask_guardians(cx, &cx.db.connection().await?, child, "guardian", &format!("have {name} as another guardian")).await;
    }
    ok(&json!({ "ok": true, "waitsForGuardian": true }))
}

/// As they are without anything said, or as somebody left them once.
const LIMITS: Query = Query { name: "limits for a child", sql: "INSERT INTO child_restrictions (child_id) VALUES ($1) ON CONFLICT DO NOTHING" };

async fn begun(cx: &Cx, child: Id) -> Answer {
    // Not before the commit: it waits for a child whose account is just being
    // deleted, and the deletion waits for the link.
    cx.db.run(&LIMITS, [(&child, Type::INT8)]).await?;
    tell_family(cx, child).await;
    just_ok()
}

/// The deletion of the child's account takes that first, and then all its links.
const HOLD: Query = Query { name: "hold a child", sql: "SELECT 1 FROM users WHERE id = $1 FOR KEY SHARE" };
/// They may be leaving at this moment. Their yes counts if they are a guardian
/// for as long as this takes.
const STAY: Query = Query {
    name: "stay a guardian for a moment",
    sql: concat!("SELECT 1 FROM parent_child_links l JOIN users u ON u.id = l.child_id WHERE l.parent_id = $1 AND l.child_id = $2 AND ", guarded!("l", "u"), " FOR SHARE OF l"),
};
const BEGIN_TOO: Query = Query {
    name: "become another guardian",
    sql: concat!(
        "UPDATE parent_child_links l SET status = 'active', accepted_at = $3 FROM users u WHERE l.parent_id = $1 AND l.child_id = $2 AND u.id = l.parent_id AND NOT ",
        minor!("u"),
        " AND ",
        agreed!("l"),
        " RETURNING 1"
    ),
};

/// A guardian says yes to another one, to whom everybody else has said yes. What
/// isn't so is all the same: that one was never asked, doesn't wait, or holds
/// already, or the child isn't theirs.
pub async fn accept_other(cx: &Cx, me: Id) -> Answer {
    let (child, other) = beside(cx)?;
    let tx = cx.db.begin().await?;
    lock_family(&tx, child, other).await?;
    let taken = taken(&tx, child, other).await?;
    tx.run(&HOLD, [(&child, Type::INT8)]).await?;
    let begun_too = tx.any(&STAY, [(&me, Type::INT8), (&child, Type::INT8)]).await?
        && tx.any(&BEGIN_TOO, [(&other as _, Type::INT8), (&child as _, Type::INT8), (&Millis::now() as _, Type::TIMESTAMPTZ)]).await?;
    if !begun_too {
        return Err(nobody_waits());
    }
    if taken.guardians >= MOST_GUARDIANS {
        return Err(bad_request(FULL_CHILD));
    }
    if taken.children >= MOST_CHILDREN {
        return Err(bad_request(FULL_GUARDIAN));
    }
    tx.commit().await?;
    begun(cx, child).await
}

fn beside(cx: &Cx) -> Result<(Id, Id), Refusal> {
    let mut path = cx.path();
    let who = (path.id("childId"), path.id("userId"));
    path.done()?;
    Ok(who)
}

const REFUSE: Query = Query {
    name: "refuse another guardian",
    sql: concat!("DELETE FROM parent_child_links l WHERE l.parent_id = $1 AND l.child_id = $2 AND ", agreed!("l"), " RETURNING 1"),
};

/// Or no: then it is as if that one had never been asked. One who is a guardian
/// by now can't be taken out by another.
pub async fn refuse_other(cx: &Cx, me: Id) -> Answer {
    let (child, other) = beside(cx)?;
    let db = cx.db.connection().await?;
    if !guardians_of(&db, child).await?.contains(&me) || !db.any(&REFUSE, [(&other, Type::INT8), (&child, Type::INT8)]).await? {
        return Err(nobody_waits());
    }
    tell_family(cx, child).await;
    tell_child(cx, other).await;
    just_ok()
}

row! {
    struct Link { guardian: Id, child: Id, status: String, initiated_by: String, agreed: bool }
}

/// Nobody accepts it before we are done. One that is over can lie beside one
/// the other way round that isn't.
const LINK: Query = Query {
    name: "the link between two people",
    sql: concat!(
        "
SELECT parent_id AS guardian, child_id AS child, status::text AS status, initiated_by, agreed_at IS NOT NULL AS agreed FROM parent_child_links l
WHERE (parent_id, child_id) IN (($1, $2), ($2, $1)) AND NOT ",
        link_ran_out!("l"),
        " ORDER BY l.status = 'revoked', parent_id LIMIT 1 FOR UPDATE"
    ),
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
    // Those who still watch over the child see who does so with them, and who
    // wants to.
    if link.status == "active" || link.agreed { tell_family(cx, link.child).await } else { tell_child(cx, link.child).await }
    just_ok()
}

const INVITED: Query = Query {
    name: "guardians a child has asked",
    sql: concat!("SELECT parent_id AS id FROM parent_child_links l WHERE child_id = $1 AND status = 'pending' AND initiated_by = 'child' AND NOT ", link_ran_out!("l")),
};

row! {
    struct Withdrawn { agreed: bool }
}

const WITHDRAW: Query = Query {
    name: "ask a guardian no longer",
    sql: "DELETE FROM parent_child_links WHERE parent_id = $1 AND child_id = $2 AND status = 'pending' AND initiated_by = 'child' RETURNING agreed_at IS NOT NULL AS agreed",
};

/// By what stands for the guardian in the child's list. It never changed what
/// the child may do, so nobody has to hear of it but a guardian who was asked
/// about that one.
async fn withdraw(cx: &Cx, me: Id, handle: Id) -> Result<(), Failed> {
    let invited: Vec<Id> = cx.db.all(&INVITED, [(&me, Type::INT8)]).await?;
    let Some(guardian) = invited.into_iter().find(|guardian| cx.handles.of(me, *guardian) == handle) else { return Ok(()) };
    let gone: Option<Withdrawn> = cx.db.one(&WITHDRAW, [(&guardian, Type::INT8), (&me, Type::INT8)]).await?;
    if gone.is_some_and(|link| link.agreed) {
        tell_family(cx, me).await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::meanwhile::{after, between};
    use super::*;
    use crate::refusal::not_found;
    use serde_json::Value;
    use zk_app::app::App;
    use zk_app::scene::Scene;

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

    /// 8911 watches over 8910. 8912 and 8913 want to as well, and the child has
    /// said yes to them.
    const GONE: [&str; 1] = ["DELETE FROM users WHERE id BETWEEN 8910 AND 8919"];
    const FAMILY: [&str; 2] = [
        "INSERT INTO users (id, email, username, display_name, password_hash) SELECT n, n || '@x', 'u' || n, 'u', 'x' FROM generate_series(8910, 8913) n",
        "INSERT INTO parent_child_links (parent_id, child_id, status, agreed_at) VALUES (8911, 8910, 'active', NULL), (8912, 8910, 'pending', now()), (8913, 8910, 'pending', now())",
    ];

    #[tokio::test]
    async fn another_guardian_needs_the_yes_of_the_first() {
        let Some(scene) = Scene::with(&GONE, &FAMILY).await else { return };
        let (child, first) = (Id(8910), Id(8911));
        let about = |other: i64| scene.asked(&[("childId", child), ("userId", Id(other))], &Value::Null);
        let guardians = async || guardians_of(&scene.other, child).await.unwrap().into_iter().map(|one| one.0).collect::<Vec<_>>();
        let nobody = Some(nobody_waits());

        // The first one leaves at that moment, or says no, as another one of
        // their devices.
        assert_eq!(scene.meanwhile(&["DELETE FROM parent_child_links WHERE parent_id = 8911"], accept_other(&about(8912), first)).await.err(), nobody);
        assert!(guardians().await.is_empty());
        scene.run(&["INSERT INTO parent_child_links (parent_id, child_id, status) VALUES (8911, 8910, 'active')"]).await;
        assert_eq!(scene.meanwhile(&["DELETE FROM parent_child_links WHERE parent_id = 8912"], accept_other(&about(8912), first)).await.err(), nobody);
        assert_eq!(guardians().await, [8911]);

        // Another one gets their yes at that moment: never three.
        scene.run(&["INSERT INTO parent_child_links (parent_id, child_id, status, agreed_at) VALUES (8912, 8910, 'pending', now())"]).await;
        let yes = ["SELECT pg_advisory_xact_lock(hashtext('supchild:8910'))", "UPDATE parent_child_links SET status = 'active' WHERE parent_id = 8913"];
        assert_eq!(scene.meanwhile(&yes, accept_other(&about(8912), first)).await.err(), Some(bad_request(FULL_CHILD)));
        assert_eq!(guardians().await, [8911, 8913]);

        // A no that comes after a yes takes nobody out.
        scene.run(&["DELETE FROM parent_child_links WHERE parent_id = 8913"]).await;
        assert_eq!(scene.meanwhile(&["UPDATE parent_child_links SET status = 'active' WHERE parent_id = 8912"], refuse_other(&about(8912), first)).await.err(), nobody);
        assert_eq!(guardians().await, [8911, 8912]);
        scene.ends().await;
    }

    #[tokio::test]
    async fn the_yes_of_the_child_waits_for_a_guardian_that_it_has() {
        let Some(scene) = Scene::with(&GONE, &FAMILY).await else { return };
        // The first one begins at that moment.
        scene.run(&["UPDATE parent_child_links SET status = 'pending', agreed_at = NULL WHERE child_id = 8910"]).await;
        let yes = ["SELECT pg_advisory_xact_lock(hashtext('supchild:8910'))", "UPDATE parent_child_links SET status = 'active' WHERE parent_id = 8911"];
        let told = scene.meanwhile(&yes, accept(&scene.asked(&[("parentId", Id(8912))], &Value::Null), Id(8910))).await.unwrap();
        assert_eq!(told.body, r#"{"ok":true,"waitsForGuardian":true}"#);
        assert_eq!(guardians_of(&scene.other, Id(8910)).await.unwrap(), [Id(8911)]);

        // The account of the child goes: it is taken first, and then its links.
        let cx = scene.asked(&[("childId", Id(8910)), ("userId", Id(8912))], &Value::Null);
        let goes = ["SELECT 1 FROM users WHERE id = 8910 FOR UPDATE", "DELETE FROM parent_child_links WHERE parent_id = 8912"];
        assert_eq!(between(goes, async move { accept_other(&cx, Id(8911)).await }, "DELETE FROM parent_child_links WHERE child_id = 8910").await.err(), Some(nobody_waits()));
        scene.ends().await;
    }
}
