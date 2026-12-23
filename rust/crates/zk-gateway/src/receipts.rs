//! "Delivered" under a direct message: noted when one of the recipient's
//! devices has it, and told to its author.

use crate::bus::{Audience, Event};
use zk_core::id::Id;
use zk_core::db::{Db, Failed, Query};
use crate::hub::{Keep, SessionId};
use zk_core::json::{Object, write_list};
use crate::shard::Shard;
use crate::status::Status;
use zk_core::time::{iso, unix_ms};
use ahash::AHashMap;
use std::rc::Rc;
use tokio_postgres::types::Type;

const WANTS_RECEIPTS: Query =
    Query { name: "receipts", sql: "SELECT dm_read_receipts_enabled FROM users WHERE id = $1" };
const DELIVERED: Query = Query {
    name: "delivered",
    sql: "UPDATE messages SET delivered_at = now() WHERE id = $1 AND delivered_at IS NULL \
          AND (author_id <> $2 OR author_id IS NULL) RETURNING id",
};
/// The newest that waited for someone, all at once.
const ALL_DELIVERED: Query = Query {
    name: "all delivered",
    sql: "WITH pending AS (SELECT m.id FROM messages m \
          JOIN dm_recipients dr ON dr.channel_id = m.channel_id AND dr.user_id = $1 \
          JOIN channels c ON c.id = m.channel_id AND c.type = 'dm' \
          WHERE m.delivered_at IS NULL AND m.deleted_at IS NULL AND (m.author_id IS NULL OR m.author_id <> $1) \
          ORDER BY m.id DESC LIMIT 500) \
          UPDATE messages SET delivered_at = now() WHERE id IN (SELECT id FROM pending) \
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
        Ok(rows.first().is_none_or(|r| r.get(0)))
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
        for r in &rows {
            if let Some(author) = r.get::<_, Option<i64>>(2) {
                by_author.entry((author, r.get(1))).or_default().push(r.get(0));
            }
        }
        for ((author, channel), messages) in by_author {
            self.tell_author(author, channel, &messages);
        }
    }

    /// The same when a client is back in its session and missed something.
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
        for r in &rows {
            if self.hub.borrow().get(id).is_none_or(|s| s.user != user) {
                return;
            }
            let friend: i64 = r.get(0);
            let status = Status::parse(r.get(1)).unwrap_or(Status::Offline).to_others();
            let data = format!(r#"{{"user_id":"{friend}","status":"{}","guild_id":null}}"#, status.name());
            self.tell(id, "PRESENCE_UPDATE", &data, Keep::No);
        }
    }
}
