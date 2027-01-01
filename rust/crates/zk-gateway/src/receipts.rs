//! "Delivered" under a direct message: noted when one of the recipient's
//! devices has it, and told to its author. Not while the recipient is
//! Invisible: it would tell that they are there. A later sign-in catches up.

use crate::bus::{Audience, Event};
use zk_core::id::Id;
use zk_core::db::{Db, Failed, Query, Row};
use crate::hub::{Keep, SessionId};
use zk_core::json::{Object, write_list};
use crate::shard::Shard;
use zk_core::status::Status;
use zk_core::time::{iso, unix_ms};
use ahash::AHashMap;
use std::rc::Rc;
use tokio_postgres::types::Type;

const WANTS_RECEIPTS: Query =
    Query { name: "receipts", sql: "SELECT dm_read_receipts_enabled FROM users WHERE id = $1" };
const DELIVERED: Query = Query {
    name: "delivered",
    sql: "UPDATE messages SET delivered_at = now() WHERE id = $1 AND delivered_at IS NULL \
          AND (author_id <> $2 OR author_id IS NULL) \
          AND NOT EXISTS (SELECT 1 FROM users WHERE id = $2 AND chosen_status = 'invisible') RETURNING id",
};
/// The newest that waited for someone, all at once. Two of their devices may
/// ask at the same moment: the second waits for the first, hence the condition
/// twice.
const ALL_DELIVERED: Query = Query {
    name: "all delivered",
    sql: "WITH pending AS (SELECT m.id FROM messages m \
          JOIN dm_recipients dr ON dr.channel_id = m.channel_id AND dr.user_id = $1 \
          JOIN channels c ON c.id = m.channel_id AND c.type = 'dm' \
          JOIN users me ON me.id = $1 AND me.chosen_status <> 'invisible' \
          WHERE m.delivered_at IS NULL AND m.deleted_at IS NULL AND (m.author_id IS NULL OR m.author_id <> $1) \
          ORDER BY m.id DESC LIMIT 500) \
          UPDATE messages SET delivered_at = now() WHERE id IN (SELECT id FROM pending) AND delivered_at IS NULL \
          RETURNING id, channel_id, author_id",
};
const STATUSES: Query = Query { name: "friends' statuses", sql: "SELECT id, status::text FROM users WHERE id = ANY($1)" };

/// Run each statement on nobody.
pub async fn check(db: &Db) -> Result<(), Failed> {
    db.rows(&WANTS_RECEIPTS, &[(&0i64, Type::INT8)]).await?;
    db.rows(&DELIVERED, &[(&0i64, Type::INT8), (&0i64, Type::INT8)]).await?;
    db.rows(&ALL_DELIVERED, &[(&0i64, Type::INT8)]).await?;
    let none: &[i64] = &[0];
    db.rows(&STATUSES, &[(&none, Type::INT8_ARRAY)]).await.map(drop)
}

impl Shard {
    /// A direct message went to someone who is connected here.
    pub async fn dm_arrived(self: Rc<Self>, message: i64, channel: i64, author: i64, recipient: i64) {
        let done = async {
            let new = self.all.db.rows(&DELIVERED, &[(&message, Type::INT8), (&recipient, Type::INT8)]).await?;
            if !new.is_empty() && self.wants_receipts(recipient).await? {
                self.tell_author(author, channel, &[message]);
            }
            Ok::<(), Failed>(())
        };
        if let Err(e) = done.await {
            log!(Debug, "gateway: noting a delivery failed", err = e.to_string());
        }
    }

    async fn wants_receipts(&self, user: i64) -> Result<bool, Failed> {
        let rows = self.all.db.rows(&WANTS_RECEIPTS, &[(&user, Type::INT8)]).await?;
        Ok(rows.first().map_or(Ok(true), |r| r.try_get(0))?)
    }

    /// Someone is back: whatever waited for them has arrived. It is noted even
    /// if they send no receipts; then nobody is told.
    pub async fn dms_arrived(self: &Rc<Self>, user: i64, receipts: bool) {
        // Another try comes with their next connection.
        let Ok(rows) = self.all.db.rows(&ALL_DELIVERED, &[(&user, Type::INT8)]).await else { return };
        if !receipts {
            return;
        }
        let mut by_author: AHashMap<(i64, i64), Vec<i64>> = AHashMap::new();
        let read = |r: &Row| Ok::<_, Failed>((r.try_get(0)?, r.try_get(1)?, r.try_get::<_, Option<i64>>(2)?));
        for (message, channel, author) in rows.iter().flat_map(read) {
            if let Some(author) = author {
                by_author.entry((author, channel)).or_default().push(message);
            }
        }
        for ((author, channel), messages) in by_author {
            self.tell_author(author, channel, &messages);
        }
    }

    /// The same when a client that was here before has missed something.
    pub async fn dms_arrived_after_resume(self: &Rc<Self>, user: i64) {
        if let Ok(receipts) = self.wants_receipts(user).await {
            self.dms_arrived(user, receipts).await;
        }
    }

    fn tell_author(&self, author: i64, channel: i64, messages: &[i64]) {
        let mut data = String::new();
        let mut o = Object::new(&mut data);
        o.id("channel_id", channel);
        write_list(o.key("message_ids"), messages, |out, id| out.push_str(&format!("\"{id}\"")));
        o.text("delivered_at", &iso(unix_ms() as i64));
        o.end();
        self.all.publish(Event::new("MESSAGE_DELIVERED", Audience::User { user_id: Id(author) }, data));
    }

    /// For one connection: how its person's friends are right now.
    pub async fn tell_friends_statuses(self: &Rc<Self>, id: SessionId, user: i64, friends: &[i64]) {
        if friends.is_empty() {
            return;
        }
        let Ok(rows) = self.all.db.rows(&STATUSES, &[(&friends, Type::INT8_ARRAY)]).await else { return };
        let read = |r: &Row| Ok::<_, Failed>((r.try_get::<_, i64>(0)?, Status::parse(r.try_get(1)?)));
        for (friend, status) in rows.iter().flat_map(read) {
            if self.hub.borrow().get(id).is_none_or(|s| s.user != user) {
                return;
            }
            let status = status.unwrap_or(Status::Offline).to_others();
            let data = format!(r#"{{"user_id":"{friend}","status":"{}","guild_id":null}}"#, status.name());
            self.tell(id, "PRESENCE_UPDATE", &data, Keep::No);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zk_core::status::{Activity, Said};
    use crate::conn::Conn;
    use crate::hub::{Device, Session, Snapshot};
    use crate::presence::tests::shard;
    use crate::request::Identify;
    use crate::shard::SignIn;
    use std::net::Ipv4Addr;
    use std::time::Duration;
    use tokio::io::AsyncReadExt as _;
    use tokio::net::{TcpListener, TcpStream};
    use tokio::task::LocalSet;
    use tokio::time::{sleep, timeout};
    use zk_core::db;
    use zk_core::token::Claims;

    #[tokio::test]
    async fn two_devices_at_once_are_one_delivery() {
        let rows = "WITH u AS (INSERT INTO users (id, email, username, display_name, password_hash) \
                VALUES (201, '201', '201', '', ''), (202, '202', '202', '', '') ON CONFLICT DO NOTHING), \
            c AS (INSERT INTO channels (id, type) VALUES (203, 'dm') ON CONFLICT DO NOTHING), \
            r AS (INSERT INTO dm_recipients (channel_id, user_id) VALUES (203, 201), (203, 202) ON CONFLICT DO NOTHING) \
            INSERT INTO messages (id, channel_id, author_id) VALUES (204, 203, 202) \
            ON CONFLICT (id) DO UPDATE SET delivered_at = NULL";
        let Some((shard, mut events)) = shard(rows).await else { return };
        // Someone holds the message until both have found it waiting.
        let other = Db::start(&db::for_tests().unwrap(), 1).connection().await.unwrap();
        for sql in ["BEGIN", "SELECT FROM messages WHERE id = 204 FOR UPDATE"] {
            other.rows(&Query { name: "hold", sql }, &[]).await.unwrap();
        }
        let let_go = async {
            sleep(Duration::from_millis(200)).await;
            other.rows(&Query { name: "let go", sql: "COMMIT" }, &[]).await.unwrap();
        };
        tokio::join!(shard.dms_arrived(201, true), shard.dms_arrived(201, true), let_go);
        events.bring(r#""message_ids":["204"]"#).await;
        let second = timeout(Duration::from_millis(100), events.bring("MESSAGE_DELIVERED"));
        assert!(second.await.is_err());
    }

    /// Its first try to come back may have broken off after the RESUME was
    /// refused, so this one looks like any other.
    #[tokio::test]
    async fn an_iphone_that_signs_in_learns_how_its_friends_are() {
        let rows = "WITH u AS (INSERT INTO users (id, email, username, display_name, password_hash, status) \
                VALUES (301, '301', '301', '', '', 'offline'), (302, '302', '302', '', '', 'dnd') ON CONFLICT DO NOTHING), \
            s AS (INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at) \
                VALUES (303, 301, '303', now()) ON CONFLICT DO NOTHING) \
            INSERT INTO relationships (user_id, target_id, type) VALUES (301, 302, 'friend') ON CONFLICT DO NOTHING";
        let Some((shard, _)) = shard(rows).await else { return };
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let mut phone = TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
        let stream = listener.accept().await.unwrap().0;
        let conn = Conn::new(stream, Ipv4Addr::LOCALHOST.into(), false, shard.flushing.clone(), 0, u64::MAX);
        conn.signing();
        let ask = SignIn::New(Identify { token: None, activity: None, device: Some("ios".into()) });
        let sign_in = async {
            shard.finish_sign_in(conn, Claims { user: 301, sign_in: 303 }, ask).await;
            let mut told = Vec::new();
            while !String::from_utf8_lossy(&told).contains(r#"{"user_id":"302","status":"dnd","guild_id":null}"#) {
                phone.read_buf(&mut told).await.unwrap();
            }
        };
        timeout(Duration::from_secs(5), LocalSet::new().run_until(sign_in)).await.expect("told of the friend");
    }

    /// Messages on the bus were missed: one of them may have been about a
    /// direct message.
    #[tokio::test]
    async fn loading_a_session_again_finds_what_waited() {
        let rows = "WITH u AS (INSERT INTO users (id, email, username, display_name, password_hash) \
                VALUES (401, '401', '401', '', ''), (402, '402', '402', '', '') ON CONFLICT DO NOTHING), \
            s AS (INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at) \
                VALUES (403, 401, '403', now()) ON CONFLICT DO NOTHING), \
            c AS (INSERT INTO channels (id, type) VALUES (404, 'dm') ON CONFLICT DO NOTHING), \
            r AS (INSERT INTO dm_recipients (channel_id, user_id) VALUES (404, 401), (404, 402) ON CONFLICT DO NOTHING) \
            INSERT INTO messages (id, channel_id, author_id) VALUES (405, 404, 402) \
            ON CONFLICT (id) DO UPDATE SET delivered_at = NULL";
        let Some((shard, mut events)) = shard(rows).await else { return };
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let stream = TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
        let conn = Conn::new(stream, Ipv4Addr::LOCALHOST.into(), false, Rc::default(), 0, u64::MAX);
        let (who, said) = (Claims { user: 401, sign_in: 403 }, Said::new(Activity::InUse));
        let device = Device { said, reports: true, may_set_away: false, phone: false, ios: false };
        let id = shard.hub.borrow_mut().add(Session::new(who.user, who.sign_in, "s".into(), conn.clone(), device, Snapshot::default()));
        conn.live(id, 0);
        let load = async {
            shard.load_again(id, who).await.unwrap();
            events.bring(r#""message_ids":["405"]"#).await;
        };
        LocalSet::new().run_until(load).await;
    }
}
