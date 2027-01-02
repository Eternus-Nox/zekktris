//! A child asks for a friend or a server that they may not have by themselves,
//! and one of their guardians says yes or no.

use super::blocks::lift;
use super::{is_false, request_ran_out};
use crate::areas::people::friends::{self, ask_or_accept};
use crate::family::limits;
use crate::guardians::{guardians_of, is_kept_out, tell_child};
use crate::locks::lock_membership;
use crate::people::{must_still_be_there, name_of};
use crate::refusal::{Refusal, bad_request, conflict, not_found, too_often};
use crate::request::{Answer, Cx, With, created, just_ok, ok_with};
use crate::rules::flag;
use serde::Serialize;
use serde_json::json;
use std::time::Duration;
use tokio::try_join;
use zk_app::joining::{JOINS, arrived, let_in, must_not_be_banned, use_invite};
use zk_app::{guarded, is_over};
use zk_core::bus::Audience;
use zk_core::db::{Connection, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::row;

// ── What the guardians see ──────────────────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Request {
        id: Id,
        #[serde(rename = "type")]
        kind: String,
        note: Option<String>,
        created_at: Millis,
        invite_code: Option<String>,
        /// A yes would not pass: that person is blocked by the child's side, or the
        /// child is kept out of that server. Whether the other one has blocked the
        /// child is for nobody to know.
        #[serde(skip_serializing_if = "is_false")]
        is_blocked: bool,
    }
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Person { id: Id, username: String, display_name: String }
}

row! {
    #[derive(Serialize)]
    struct Server { id: Id, name: String }
}

/// Of all children they watch over: six, and each can wait for 50 answers.
const REQUESTS: Query = Query {
    name: "what children ask for",
    sql: concat!(
        "
SELECT r.id, r.type::text AS kind, r.note, r.created_at, r.invite_code,
  EXISTS (SELECT 1 FROM relationships WHERE user_id = r.child_id AND target_id = r.target_user_id AND type = 'blocked')
  OR EXISTS (SELECT 1 FROM child_blocked_guilds WHERE child_id = r.child_id AND guild_id = coalesce(r.guild_id, (SELECT guild_id FROM invites WHERE code = r.invite_code))) AS is_blocked,
  u.id, u.username, u.display_name, friend.id, friend.username, friend.display_name, g.id, g.name
FROM parent_child_links l JOIN users u ON u.id = l.child_id JOIN child_requests r ON r.child_id = u.id AND r.status = 'pending' AND NOT ",
        request_ran_out!("r"),
        "
LEFT JOIN users friend ON friend.id = r.target_user_id LEFT JOIN guilds g ON g.id = r.guild_id
WHERE l.parent_id = $1 AND ",
        guarded!("l", "u"),
        " ORDER BY r.created_at DESC, r.id DESC LIMIT 300"
    ),
};

pub async fn list(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    struct Shown {
        #[serde(flatten)]
        request: Request,
        child: Person,
        target: Option<Person>,
        guild: Option<Server>,
    }
    type Found = ((Request, Person), (Option<Person>, Option<Server>));
    let found: Vec<Found> = cx.db.all(&REQUESTS, [(&me, Type::INT8)]).await?;
    ok_with("requests", &found.into_iter().map(|((request, child), (target, guild))| Shown { request, child, target, guild }).collect::<Vec<_>>())
}

// ── Asking ──────────────────────────────────────────────────────────────────

/// What a child has its guardians asked for. Friends and servers stay in their
/// list until one of them answers, for up to 30 days, and are then kept for good.
/// They hear also of every yes to another guardian.
pub const ASKING: Limit = Limit { name: "family-request", most: 30, within: Duration::from_secs(600) };

const ENOUGH: Query = Query {
    name: "whether a child waits for many answers",
    sql: concat!("SELECT 1 FROM child_requests r WHERE child_id = $1 AND status = 'pending' AND NOT ", request_ran_out!("r"), " HAVING count(*) >= 50"),
};

#[derive(Default)]
struct Wish {
    kind: &'static str,
    friend: Option<Id>,
    server: Option<Id>,
    invite: Option<String>,
    note: Option<String>,
}

const WISH: Query = Query {
    name: "ask a guardian",
    sql: "
INSERT INTO child_requests (id, child_id, type, target_user_id, guild_id, invite_code, note)
VALUES ($1, $2, $3::text::child_request_type, $4, $5, $6, $7)",
};

/// Something waits for the answer of a guardian. It does so even if none hears
/// of it now. `label` is what they would allow.
pub async fn ask_guardians(cx: &Cx, db: &Connection, child: Id, kind: &str, label: &str) {
    match try_join!(guardians_of(db, child), name_of(db, child)) {
        Ok((guardians, _)) if guardians.is_empty() => {}
        Ok((guardians, name)) => {
            let asked = json!({ "childId": child, "childName": name, "kind": kind, "label": label });
            cx.publish("FAMILY_REQUEST_CREATE", &Audience::Users { user_ids: guardians }, &asked);
        }
        Err(why) => log!(Warn, "family: cannot tell the guardians what waits for them", err = why.to_string()),
    }
}

async fn ask(cx: &Cx, db: &Connection, me: Id, wish: Wish, label: String) -> Answer {
    let id = cx.ids.next();
    let Wish { kind, friend, server, invite, note } = wish;
    let named: Vec<Id> = [Some(me), friend].into_iter().flatten().collect();
    let columns = [
        (&id as _, Type::INT8),
        (&me as _, Type::INT8),
        (&kind as _, Type::TEXT),
        (&friend as _, Type::INT8),
        (&server as _, Type::INT8),
        (&invite as _, Type::TEXT),
        (&note as _, Type::TEXT),
    ];
    let tx = cx.db.begin().await?;
    if tx.any(&ENOUGH, [(&me, Type::INT8)]).await? {
        return Err(bad_request("50 of your requests are still waiting for an answer"));
    }
    tx.run(&WISH, columns).await?;
    must_still_be_there(&tx, &named).await?;
    tx.commit().await?;
    ask_guardians(cx, db, me, kind, &label).await;
    created(&With("id", &id))
}

pub async fn for_a_friend(cx: &Cx, me: Id) -> Answer {
    let mut body = cx.body().await?;
    let friend = body.id("targetId");
    let note = body.maybe_text("note", 0..=280);
    body.done()?;
    ASKING.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    let db = cx.db.connection().await?;
    if limits(&db, &[me]).await?.get(&me).is_none_or(|l| l.can_add_friends) {
        return Err(bad_request("You can add this friend yourself"));
    }
    let label = format!("add {}", name_of(&db, friend).await?);
    ask(cx, &db, me, Wish { kind: "friend", friend: Some(friend), note, ..Wish::default() }, label).await
}

const LEADS_TO: Query = Query {
    name: "where an invite leads",
    sql: concat!("SELECT g.id, g.name FROM invites i JOIN guilds g ON g.id = i.guild_id AND g.deleted_at IS NULL WHERE i.code = $1 AND NOT ", is_over!("i")),
};

/// The server is what the guardian sees, and what the child gets into even if
/// the invite is gone by then.
pub async fn for_a_server(cx: &Cx, me: Id) -> Answer {
    let mut body = cx.body().await?;
    let invite = body.text("inviteCode", 1..=64);
    let note = body.maybe_text("note", 0..=280);
    body.done()?;
    ASKING.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    let db = cx.db.connection().await?;
    if !limits(&db, &[me]).await?.contains_key(&me) {
        return Err(bad_request("You can join this server yourself"));
    }
    let server: Option<Server> = db.one(&LEADS_TO, [(&invite, Type::TEXT)]).await?;
    let label = server.as_ref().map_or("join a server".into(), |s| format!("join “{}”", s.name));
    ask(cx, &db, me, Wish { kind: "guild", server: server.map(|s| s.id), invite: Some(invite), note, ..Wish::default() }, label).await
}

// ── Answering ───────────────────────────────────────────────────────────────

row! {
    struct Asked { child: Id, friend: Option<Id>, server: Option<Id>, invite: Option<String> }
}

/// One that has no answer yet, of a child they watch over. Any other is no
/// different from none.
const ASKED: Query = Query {
    name: "something a child asks for",
    sql: concat!(
        "
SELECT r.child_id AS child, r.target_user_id AS friend, r.guild_id AS server, r.invite_code AS invite
FROM child_requests r JOIN parent_child_links l ON l.child_id = r.child_id AND l.parent_id = $2 JOIN users u ON u.id = r.child_id
WHERE r.id = $1 AND r.status = 'pending' AND NOT ",
        request_ran_out!("r"),
        " AND ",
        guarded!("l", "u")
    ),
};

fn no_such_request() -> Refusal {
    bad_request("Request not found")
}

async fn asked(db: &Connection, me: Id, request: Id) -> Result<Asked, Refusal> {
    db.one(&ASKED, [(&request, Type::INT8), (&me, Type::INT8)]).await?.ok_or_else(no_such_request)
}

/// The first answer counts. For whoever comes later, also at the same moment,
/// there is nothing to answer any more.
const ANSWER: Query = Query {
    name: "answer a child",
    sql: concat!(
        "
UPDATE child_requests r SET status = $3::text::child_request_status, resolved_at = $4 FROM parent_child_links l JOIN users u ON u.id = l.child_id
WHERE r.id = $1 AND r.status = 'pending' AND NOT ",
        request_ran_out!("r"),
        " AND l.parent_id = $2 AND l.child_id = r.child_id AND ",
        guarded!("l", "u"),
        " RETURNING 1"
    ),
};

async fn answer(db: &Connection, me: Id, request: Id, status: &str) -> Result<(), Refusal> {
    let values = [(&request as _, Type::INT8), (&me as _, Type::INT8), (&status as _, Type::TEXT), (&Millis::now() as _, Type::TIMESTAMPTZ)];
    if db.any(&ANSWER, values).await? { Ok(()) } else { Err(no_such_request()) }
}

pub async fn deny(cx: &Cx, me: Id) -> Answer {
    let request = cx.path_id("id")?;
    answer(&cx.db.connection().await?, me, request, "denied").await?;
    just_ok()
}

/// A guardian says yes. What comes of it is one transaction with the answer.
pub struct Yes {
    by: Id,
    to: Id,
    /// A block of the child's side goes with it, if there is one.
    pub unblock: bool,
}

impl Yes {
    /// The last thing before the commit: whoever takes the child out of a server
    /// takes its requests after its membership.
    pub async fn counts(&self, tx: &Connection) -> Result<(), Refusal> {
        answer(tx, self.by, self.to, "approved").await
    }
}

/// That wins over a yes that doesn't lift it.
pub fn blocked_for_them() -> Refusal {
    conflict("This is blocked for them. Lift the block first.").with(json!({ "reason": "blocked" }))
}

/// What can't be stays without an answer: it may be possible later, and they
/// can still say no.
pub async fn approve(cx: &Cx, me: Id) -> Answer {
    let request = cx.path_id("id")?;
    let mut body = cx.body_or_none().await?;
    let unblock = body.maybe("unblock", flag).unwrap_or(false);
    body.done()?;
    let db = cx.db.connection().await?;
    let Asked { child, friend, server, invite } = asked(&db, me, request).await?;
    let yes = Yes { by: me, to: request, unblock };
    if let Some(friend) = friend {
        friends::REQUESTS.count(&cx.redis, &child.to_string()).await.map_err(too_often)?;
        if friend == child {
            return Err(bad_request("Cannot friend yourself"));
        }
        ask_or_accept(cx, child, friend, Some(&yes)).await?;
    } else if server.is_some() || invite.is_some() {
        join(cx, &db, child, server, invite.as_deref(), &yes).await?;
    } else {
        yes.counts(&db).await?;
    }
    just_ok()
}

row! {
    /// A server, for a child who is let in. What else it asks of newcomers it
    /// doesn't ask of them.
    struct Door { has_rules: bool }
}

const DOOR: Query = Query {
    name: "door of a server, with a yes",
    sql: "SELECT coalesce(rules_content, '') <> '' AS has_rules FROM guilds WHERE id = $1 AND deleted_at IS NULL",
};
const WHOSE_INVITE: Query = Query { name: "the server of an invite", sql: "SELECT guild_id AS id FROM invites WHERE code = $1" };

/// By the invite only if it led nowhere when they asked.
async fn join(cx: &Cx, db: &Connection, child: Id, server: Option<Id>, invite: Option<&str>, yes: &Yes) -> Result<(), Refusal> {
    JOINS.count(&cx.redis, &child.to_string()).await.map_err(too_often)?;
    let tx = cx.db.begin().await?;
    let (server, invite) = match server {
        Some(server) => (server, None),
        None => (tx.one(&WHOSE_INVITE, [(&invite, Type::TEXT)]).await?.ok_or_else(|| not_found("Invite"))?, invite),
    };
    lock_membership(&tx, server, child).await?;
    if !yes.unblock && is_kept_out(&tx, child, server).await? {
        return Err(blocked_for_them());
    }
    let door: Option<Door> = tx.one(&DOOR, [(&server, Type::INT8)]).await?;
    let Door { has_rules } = door.ok_or_else(|| not_found(if invite.is_some() { "Invite" } else { "Guild" }))?;
    must_not_be_banned(&tx, server, child, "You are banned from this guild").await?;
    let how = match invite {
        Some(code) => json!({ "via": "invite", "code": code }),
        None => json!({ "via": "parent_approval" }),
    };
    let is_new = let_in(cx, &tx, server, child, has_rules, how).await?;
    if let Some(code) = invite
        && is_new
    {
        use_invite(&tx, code).await?;
    }
    // Only now: the deletion of their account takes the membership and the
    // account first, and then these two.
    let lifted = yes.unblock && lift(&tx, child, server).await?;
    yes.counts(&tx).await?;
    tx.commit().await?;
    // Before they come in: their apps show nothing of a server that is blocked.
    if lifted {
        tell_child(cx, child).await;
    }
    if is_new {
        arrived(&cx.app(), db, server, child).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::meanwhile::{after, between};
    use super::*;
    use crate::refusal::forbidden;
    use zk_app::app::App;
    use zk_app::servers::remove;

    /// 8830 is the child of 8831 and 8832, and asks for two friends, 8833 and
    /// 8835, for two servers by their id and for four by an invite that one can
    /// still use. 8836 is a child that nobody watches over.
    const THERE: [&str; 11] = [
        "DELETE FROM guilds WHERE id BETWEEN 8840 AND 8845",
        "DELETE FROM users WHERE id BETWEEN 8830 AND 8837",
        "INSERT INTO users (id, email, username, display_name, password_hash) SELECT n, n || '@x', 'u' || n, 'u', 'x' FROM generate_series(8830, 8837) n",
        "UPDATE users SET date_of_birth = now() - interval '14 years' WHERE id = 8836",
        "INSERT INTO parent_child_links (parent_id, child_id, status) VALUES (8831, 8830, 'active'), (8832, 8830, 'active')",
        "INSERT INTO guilds (id, name, owner_id) SELECT n, 'g', 8834 FROM generate_series(8840, 8845) n",
        "INSERT INTO guild_members (guild_id, user_id) VALUES (8845, 8833)",
        "INSERT INTO invites (code, guild_id, channel_id, max_uses) SELECT 'zk-' || n, n, n, 1 FROM generate_series(8841, 8844) n",
        "INSERT INTO child_requests (id, child_id, type, target_user_id) VALUES (8850, 8830, 'friend', 8833), (8856, 8830, 'friend', 8835)",
        "INSERT INTO child_requests (id, child_id, type, guild_id) VALUES (8851, 8830, 'guild', 8840), (8857, 8830, 'guild', 8845)",
        "INSERT INTO child_requests (id, child_id, type, invite_code) SELECT n + 11, 8830, 'guild', 'zk-' || n FROM generate_series(8841, 8844) n",
    ];

    #[tokio::test]
    async fn says_yes_to_what_is_still_possible() {
        let Some(app) = App::for_tests() else { return };
        let run = async |sql| app.db.rows(&Query { name: "test", sql }, &[]).await.unwrap();
        for sql in THERE {
            run(sql).await;
        }
        let yes = |request: i64, me: i64| {
            let cx = Cx::for_tests(&app, vec![("id", request.to_string())], "");
            async move { approve(&cx, Id(me)).await }
        };
        // How it stands with the request, how many are in the server and how often the invite was used.
        let state = async |request: i64| {
            let sql = "SELECT r.status::text, (SELECT count(*) FROM guild_members WHERE guild_id = coalesce(r.guild_id, i.guild_id)), i.uses FROM child_requests r LEFT JOIN invites i ON i.code = r.invite_code WHERE r.id = $1";
            let row = app.db.rows(&Query { name: "test", sql }, &[(&request, Type::INT8)]).await.unwrap().remove(0);
            (row.get::<_, String>(0), row.get::<_, i64>(1), row.get::<_, Option<i32>>(2))
        };

        // The friend blocks them, the server bans them, somebody else is the
        // last to use the invite, and the server is deleted.
        let blocked = ["SELECT pg_advisory_xact_lock(hashtextextended('friends:8830:8833', 0))", "INSERT INTO relationships (user_id, target_id, type) VALUES (8833, 8830, 'blocked')"];
        assert_eq!(after(blocked, yes(8850, 8831)).await.err(), Some(forbidden("This user is not accepting friend requests")));
        let banned = ["SELECT pg_advisory_xact_lock(hashtextextended('member:8840:8830', 0))", "INSERT INTO bans (guild_id, user_id) VALUES (8840, 8830)"];
        assert_eq!(after(banned, yes(8851, 8831)).await.err(), Some(forbidden("You are banned from this guild")));
        assert_eq!(after(["UPDATE invites SET uses = 1 WHERE code = 'zk-8841'"], yes(8852, 8831)).await.err(), Some(not_found("Invite")));
        assert_eq!(after(["UPDATE guilds SET deleted_at = now() WHERE id = 8842"], yes(8853, 8831)).await.err(), Some(not_found("Guild")));
        assert_eq!(state(8850).await.0, "pending");
        assert_eq!(state(8851).await, ("pending".into(), 0, None));
        assert_eq!(state(8852).await, ("pending".into(), 0, Some(1)));
        assert_eq!(state(8853).await, ("pending".into(), 0, Some(0)));

        // Both guardians at once let them in once, and one of them hears it.
        let (one, other) = tokio::join!(yes(8854, 8831), yes(8854, 8832));
        assert_eq!([one, other].into_iter().filter_map(Result::err).collect::<Vec<_>>(), [bad_request("Request not found")]);
        assert_eq!(state(8854).await, ("approved".into(), 1, Some(1)));

        // Out of a server, they may not come back by what they asked before. The
        // account is taken before that, as its deletion does. But whoever has
        // asked for nothing can be a bot, and its row goes before its memberships.
        let banned = "INSERT INTO bans (guild_id, user_id) VALUES (8845, 8830)";
        let out = |who: i64, then: &'static str| {
            let app = app.clone();
            async move {
                let tx = app.db.begin().await?;
                remove(&tx, Id(8845), Id(who)).await?;
                tx.run(&Query { name: "test", sql: then }, []).await?;
                tx.commit().await?;
                just_ok()
            }
        };
        let goes = ["SELECT 1 FROM users WHERE id = 8833 FOR UPDATE"];
        assert!(between(goes, out(8833, "SELECT 1"), "DELETE FROM guild_members WHERE user_id = 8833").await.is_ok());
        let goes = ["SELECT 1 FROM users WHERE id = 8830 FOR UPDATE"];
        assert!(between(goes, out(8830, banned), "DELETE FROM child_requests WHERE id = 8857").await.is_ok());

        // Nobody asks for somebody whose account is gone, nor for anything once
        // their own is.
        let cx = Cx::for_tests(&app, Vec::new(), r#"{"targetId":"8837"}"#);
        let deleted = ["SELECT 1 FROM users WHERE id = 8837 FOR UPDATE", "UPDATE users SET deleted_at = now() WHERE id = 8837"];
        assert_eq!(after(deleted, async move { for_a_friend(&cx, Id(8836)).await }).await.err(), Some(not_found("User")));
        let cx = Cx::for_tests(&app, Vec::new(), r#"{"inviteCode":"zk-8844"}"#);
        let deleted = ["SELECT 1 FROM users WHERE id = 8836 FOR UPDATE", "UPDATE users SET deleted_at = now() WHERE id = 8836"];
        assert_eq!(after(deleted, async move { for_a_server(&cx, Id(8836)).await }).await.err(), Some(not_found("User")));
        assert!(app.db.rows(&Query { name: "test", sql: "SELECT 1 FROM child_requests WHERE child_id = 8836" }, &[]).await.unwrap().is_empty());

        // The friend deletes the account, and then the child.
        let deleted = ["SELECT 1 FROM users WHERE id = 8835 FOR UPDATE", "UPDATE users SET deleted_at = now() WHERE id = 8835"];
        assert_eq!(after(deleted, yes(8856, 8831)).await.err(), Some(not_found("User")));
        let sql = "SELECT 1 FROM relationships WHERE 8835 IN (user_id, target_id)";
        assert!(app.db.rows(&Query { name: "test", sql }, &[]).await.unwrap().is_empty());
        let deleted = ["SELECT 1 FROM users WHERE id = 8830 FOR UPDATE", "UPDATE users SET deleted_at = now() WHERE id = 8830"];
        assert_eq!(after(deleted, yes(8855, 8831)).await.err(), Some(not_found("User")));
        assert_eq!(state(8855).await, ("pending".into(), 0, Some(0)));
        for sql in &THERE[..2] {
            run(sql).await;
        }
    }
}
