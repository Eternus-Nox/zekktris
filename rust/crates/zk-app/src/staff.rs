//! Those who run this server, and how far each of them may go
//! (apps/api/src/routes/admin.ts).
//!
//! An admin may do everything here, a moderator only what the list below names.
//! Whatever isn't in it is for admins, also what is added tomorrow: every route
//! under /admin begins with `staff`, and nothing else decides about it.

use crate::active;
use crate::app::App;
use crate::for_staff::Event;
use crate::refusal::{Refusal, forbidden};
use crate::request::Cx;
use crate::signin::account;
use hyper::Method;
use zk_core::db::{Connection, Failed, Query, Transaction, Type};
use zk_core::id::Id;
use zk_core::row;

/// What moderators may ask for, too. `:id` stands for a number.
///
/// Left out on purpose: whom somebody knows and writes with, who is in a call,
/// and whatever works on the machine itself. A backup that is put back takes the
/// place of everything.
const FOR_MODERATORS_TOO: [(Method, &str); 14] = [
    (Method::GET, "/users"),
    (Method::POST, "/users/:id/ban"),
    (Method::POST, "/users/:id/unban"),
    (Method::POST, "/users/:id/logout"),
    (Method::POST, "/users/:id/reset-dob-lock"),
    (Method::POST, "/users/:id/mute"),
    (Method::POST, "/users/:id/unmute"),
    (Method::GET, "/users/:id/notes"),
    (Method::POST, "/users/:id/notes"),
    (Method::DELETE, "/users/:id/notes/:id"),
    (Method::GET, "/guilds"),
    (Method::GET, "/guilds/:id/peek"),
    (Method::GET, "/channels/:id/peek/messages"),
    (Method::GET, "/security/events"),
];

fn is_for_moderators(method: &Method, path: &str) -> bool {
    let is_number = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    let Some(path) = path.strip_prefix("/api/v1/admin").filter(|path| !path.contains(':')) else { return false };
    let parts: Vec<&str> = path.split('/').map(|part| if is_number(part) { ":id" } else { part }).collect();
    FOR_MODERATORS_TOO.iter().any(|(of, listed)| of == method && parts.iter().copied().eq(listed.split('/')))
}

row! {
    /// One of them, as their account says at this moment.
    #[derive(Debug, Clone, Copy, PartialEq)]
    pub struct Staff { pub who: Id, pub is_admin: bool }
}

macro_rules! on_the_staff {
    ($then:literal) => {
        concat!("SELECT id AS who, is_admin FROM users WHERE id = $1 AND (is_admin OR is_moderator) AND ", active!("users"), $then)
    };
}

const STAFF: Query = Query { name: "is somebody on the staff", sql: on_the_staff!("") };
/// Nobody can take that from them now. What only names them needn't wait.
const STILL_STAFF: Query = Query { name: "is somebody still on the staff", sql: on_the_staff!(" FOR SHARE") };

/// Whoever may ask for this. Looked up each time: with their rights somebody
/// loses all this at once.
pub async fn staff(cx: &Cx) -> Result<Staff, Refusal> {
    let me = account(cx).await?;
    let me = cx.db.one(&STAFF, [(&me, Type::INT8)]).await?;
    admitted(cx, me)
}

fn admitted(cx: &Cx, me: Option<Staff>) -> Result<Staff, Refusal> {
    let me = me.ok_or_else(|| forbidden("Instance staff required"))?;
    if me.is_admin || is_for_moderators(&cx.head.method, cx.head.uri.path()) { Ok(me) } else { Err(forbidden("Instance admin required")) }
}

row! {
    struct Whom { on_staff: bool }
}

const WHOM: Query = Query { name: "is it one of the staff", sql: "SELECT is_admin OR is_moderator AS on_staff FROM users WHERE id = $1" };
const HOLD: Query = Query { name: "hold an account for the staff", sql: "SELECT is_admin OR is_moderator AS on_staff FROM users WHERE id = $1 FOR UPDATE" };

impl Staff {
    /// Or a moderator could shut out those who watch over them.
    fn must_be_let_at(&self, whom: Option<Whom>) -> Result<(), Refusal> {
        if !self.is_admin && whom.is_some_and(|whom| whom.on_staff) { Err(forbidden("Moderators cannot act on staff accounts")) } else { Ok(()) }
    }

    /// For what took long to arrive. The token may have run out meanwhile, that is
    /// no reason to send it once more.
    pub async fn must_still_be_admin(&self, cx: &Cx) -> Result<(), Refusal> {
        let me: Option<Staff> = cx.db.one(&STAFF, [(&self.who, Type::INT8)]).await?;
        if me.is_some_and(|me| me.is_admin) { Ok(()) } else { Err(forbidden("Instance admin required")) }
    }

    pub async fn may_look_at(&self, db: &Connection, whom: Id) -> Result<(), Refusal> {
        self.must_be_let_at(db.one(&WHOM, [(&whom, Type::INT8)]).await?)
    }

    /// Begins a change of somebody's account, and says as what I may do it by now.
    ///
    /// Both accounts are held until its end. Of two of the staff who take each
    /// other's rights, the second has none any more. And whoever signs in there,
    /// or comes into a call, has done so before, and is seen, or waits, and then
    /// finds what has changed.
    pub async fn begin(self, cx: &Cx, whom: Id) -> Result<(Transaction, Staff), Refusal> {
        let tx = cx.db.begin().await?;
        let me = async || admitted(cx, tx.one(&STILL_STAFF, [(&self.who, Type::INT8)]).await?);
        let them = async || tx.one(&HOLD, [(&whom, Type::INT8)]).await;
        // In the order of their ids, or two could each wait for the other.
        let (me, them) = if self.who < whom {
            let me = me().await?;
            (me, them().await?)
        } else {
            let them = them().await?;
            (me().await?, them)
        };
        me.must_be_let_at(them)?;
        Ok((tx, me))
    }

    /// A line for the others. No addresses in it, no birthdays: moderators read
    /// it. Whom or what it is about is still to be said.
    pub fn did<'a>(&self, kind: &'a str, detail: &'a str) -> Event<'a> {
        Event { kind, by: Some(self.who), detail, ..Event::default() }
    }

    /// One about somebody, for what is done in `tx`.
    pub async fn note_in(&self, app: &App, tx: &Transaction, kind: &str, about: Id, detail: &str) {
        said(tx.attempt(Event { about: Some(about), ..self.did(kind, detail) }.note(app, tx)).await);
    }

    /// The same for what is no change.
    pub async fn note(&self, app: &App, db: &Connection, kind: &str, about: Id, detail: &str) {
        said(Event { about: Some(about), ..self.did(kind, detail) }.note(app, db).await);
    }

    /// The same about the server itself. What was asked for is done by now, also if
    /// the database is gone.
    pub async fn note_of_server(&self, app: &App, kind: &str, detail: &str) {
        let line = Event { kind, by: Some(self.who), detail, ..Event::default() };
        said(async { line.note(app, &app.db.connection().await?).await }.await);
    }
}

/// A line isn't worth all the rest.
pub fn said(noted: Result<(), Failed>) {
    if let Err(why) = noted {
        log!(Error, "a line for the staff was not written", err = why.to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scene::Scene;
    use crate::upload::Upload;
    use hyper::header::AUTHORIZATION;
    use tokio::join;

    /// `MODERATOR_ALLOWED`, with an entry for each `(this|or that)`.
    fn nodes_list() -> Vec<String> {
        let source = include_str!("../../../../apps/api/src/routes/admin.ts");
        let list = source.split_once("const MODERATOR_ALLOWED").unwrap().1.split_once("\n];").unwrap().0;
        let lines = list.lines().filter_map(|line| line.trim().strip_prefix("{ method: '")?.strip_suffix("$/ },"));
        let mut all = Vec::new();
        for line in lines {
            let (method, pattern) = line.split_once("', pattern: /^").unwrap();
            let path = pattern.replace("\\/", "/").replace("[0-9]+", ":id");
            match path.split_once('(') {
                Some((start, choices)) => all.extend(choices.strip_suffix(')').unwrap().split('|').map(|choice| format!("{method} {start}{choice}"))),
                None => all.push(format!("{method} {path}")),
            }
        }
        all.sort();
        all
    }

    #[test]
    fn lets_moderators_do_what_node_lets_them() {
        let mut ours: Vec<String> = FOR_MODERATORS_TOO.iter().map(|(method, path)| format!("{method} {path}")).collect();
        ours.sort();
        assert_eq!(ours, nodes_list());
    }

    #[test]
    fn what_is_not_on_the_list_is_for_admins() {
        let may = |method: Method, path: &str| is_for_moderators(&method, &format!("/api/v1/admin{path}"));
        for (method, path) in [(Method::GET, "/users"), (Method::POST, "/users/123/ban"), (Method::DELETE, "/users/1/notes/2"), (Method::GET, "/channels/0/peek/messages")] {
            assert!(may(method, path), "{path}");
        }
        for (method, path) in [
            (Method::POST, "/users"), (Method::HEAD, "/users"), (Method::GET, "/users/"), (Method::GET, "/users/123"), (Method::GET, "/users/123/ban"), (Method::DELETE, "/users/123"),
            (Method::POST, "/users//ban"), (Method::POST, "/users/:id/ban"), (Method::POST, "/users/@me/ban"), (Method::POST, "/users/12a/ban"), (Method::POST, "/users/-1/ban"),
            (Method::POST, "/users/\u{661}/ban"), (Method::POST, "/users/123/ban/"), (Method::POST, "/users/123/role"), (Method::GET, "/users/123/contacts"), (Method::GET, "/users/123/dm-peers"),
            (Method::GET, "/voice-live"), (Method::GET, "/backups"), (Method::POST, "/maintenance"), (Method::GET, ""), (Method::GET, "/added/tomorrow"),
        ] {
            assert!(!may(method, path), "{path}");
        }
        assert!(!is_for_moderators(&Method::GET, "/users"));
        assert!(!is_for_moderators(&Method::GET, "/api/v1/users"));
    }

    fn asks(scene: &Scene, who: i64, method: &str, path: &str) -> Cx {
        let request = hyper::Request::builder().method(method).uri(format!("/api/v1/admin{path}")).header(AUTHORIZATION, scene.token_of(Id(who)));
        Cx::new(scene.app.clone(), request.body(()).unwrap().into_parts().0, Vec::new(), Upload::none())
    }

    fn message(no: &Refusal) -> String {
        let body: serde_json::Value = serde_json::from_str(&no.body()).unwrap();
        body["error"]["message"].as_str().unwrap().into()
    }

    const GONE: &str = "DELETE FROM users WHERE id BETWEEN 7300 AND 7309";
    const THERE: &str = "INSERT INTO users (id, email, username, display_name, password_hash, is_admin, is_moderator, banned_at, banned_until, deleted_at)
SELECT id, id || '@example.test', 'u' || id, 'u', 'x', is_admin, is_moderator, banned_at, banned_until, deleted_at FROM (VALUES
  (7300, true, false, NULL::timestamptz, NULL::timestamptz, NULL::timestamptz), (7301, false, true, NULL, NULL, NULL), (7302, false, false, NULL, NULL, NULL), (7303, true, true, NULL, NULL, NULL),
  (7304, true, false, now(), NULL, NULL), (7305, true, false, now(), now() + interval '1 day', NULL), (7306, true, false, now(), now() - interval '1 day', NULL),
  (7307, true, false, NULL, NULL, now()), (7308, false, true, now(), NULL, NULL)
) people (id, is_admin, is_moderator, banned_at, banned_until, deleted_at)";

    #[tokio::test]
    async fn lets_in_whoever_is_on_the_staff_at_this_moment() {
        let Some(scene) = Scene::with(&[GONE], &[THERE]).await else { return };
        let answer = async |who, method, path| staff(&asks(&scene, who, method, path)).await.map(|me| me.is_admin).map_err(|no| (no.status.as_u16(), message(&no)));
        let refused = |why: &str| Err((403, why.to_owned()));
        for (who, everything, listed) in [
            (7300, Ok(true), Ok(true)),
            (7301, refused("Instance admin required"), Ok(false)),
            (7302, refused("Instance staff required"), refused("Instance staff required")),
            (7303, Ok(true), Ok(true)),
            (7304, refused("Instance staff required"), refused("Instance staff required")),
            (7305, refused("Instance staff required"), refused("Instance staff required")),
            (7306, Ok(true), Ok(true)),
            (7307, refused("Instance staff required"), refused("Instance staff required")),
            (7308, refused("Instance staff required"), refused("Instance staff required")),
            (7309, refused("Instance staff required"), refused("Instance staff required")),
        ] {
            assert_eq!(answer(who, "DELETE", "/users/7302").await, everything, "{who}");
            assert_eq!(answer(who, "POST", "/users/7302/ban").await, listed, "{who}");
        }
        scene.run(&["UPDATE users SET is_admin = false WHERE id = 7300", "UPDATE users SET is_admin = true WHERE id = 7302"]).await;
        assert_eq!(answer(7300, "GET", "/users").await, refused("Instance staff required"));
        assert_eq!(answer(7302, "DELETE", "/users/7301").await, Ok(true));
        scene.ends().await;
    }

    #[tokio::test]
    async fn a_change_begins_only_while_somebody_may() {
        let Some(scene) = Scene::with(&[GONE], &[THERE]).await else { return };
        let (admin, moderator) = (Staff { who: Id(7300), is_admin: true }, Staff { who: Id(7301), is_admin: false });
        let begun = async |me: Staff, first: &[&'static str], path: &str, whom| {
            let cx = asks(&scene, me.who.0, "POST", path);
            let begun = me.begin(&cx, Id(whom));
            let begun = if first.is_empty() { begun.await } else { scene.meanwhile(first, begun).await };
            begun.map(|(_, me)| me.is_admin).map_err(|no| message(&no))
        };
        const BAN: &str = "/users/1/ban";
        const ROLE: &str = "/users/1/role";
        assert_eq!(begun(admin, &[], ROLE, 7303).await, Ok(true));
        assert_eq!(begun(admin, &[], ROLE, 7300).await, Ok(true));
        assert_eq!(begun(moderator, &[], BAN, 7302).await, Ok(false));
        for on_staff in [7300, 7301, 7303, 7307] {
            assert_eq!(begun(moderator, &[], BAN, on_staff).await, Err("Moderators cannot act on staff accounts".into()), "{on_staff}");
        }
        // They are made one of the staff in this moment.
        assert_eq!(begun(moderator, &["UPDATE users SET is_admin = true WHERE id = 7302"], BAN, 7302).await, Err("Moderators cannot act on staff accounts".into()));
        assert_eq!(begun(admin, &["UPDATE users SET is_admin = false, is_moderator = true WHERE id = 7300"], ROLE, 7302).await, Err("Instance admin required".into()));
        // What a moderator may do, they may still.
        assert_eq!(begun(admin, &[], BAN, 7306).await, Err("Moderators cannot act on staff accounts".into()));
        scene.run(&["UPDATE users SET is_admin = true, is_moderator = false WHERE id = 7300"]).await;
        assert_eq!(begun(admin, &["UPDATE users SET banned_at = now() WHERE id = 7300"], ROLE, 7306).await, Err("Instance staff required".into()));
        scene.ends().await;
    }

    /// Somebody writes a row that names both, and has named the one already.
    #[tokio::test]
    async fn whoever_befriends_one_of_the_staff_is_in_nobodys_way() {
        let Some(scene) = Scene::with(&[GONE], &[THERE]).await else { return };
        scene.run(&["BEGIN", "SELECT 1 FROM users WHERE id = 7302 FOR KEY SHARE"]).await;
        let befriends = async {
            scene.waited_for().await;
            scene.run(&["INSERT INTO relationships (user_id, target_id, type) VALUES (7302, 7300, 'outgoing_request')", "COMMIT"]).await;
        };
        let cx = asks(&scene, 7300, "POST", "/users/7302/ban");
        let (begun, ()) = join!(Staff { who: Id(7300), is_admin: true }.begin(&cx, Id(7302)), befriends);
        assert!(begun.map(drop).is_ok());
        scene.ends().await;
    }
}
