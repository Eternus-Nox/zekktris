//! DMs, as the one asking finds them (apps/api/src/services/dms.ts and
//! streaks.ts).

use crate::app::App;
use crate::channels;
use crate::channels::Channel;
use crate::family::{Guardians, guardians, kept_apart};
use crate::lists::distinct;
use crate::people::{PublicUser, is_false, people};
use crate::pokes::{Poke, pokes};
use crate::refusal::{Refusal, by_guardian, forbidden, not_found};
use serde::Serialize;
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::try_join;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    #[derive(Debug, Clone, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct DmRow {
        e2ee_enabled: bool,
        e2ee_salt: Option<String>,
        e2ee_verifier: Option<String>,
        e2ee_purge_proof_set: bool,
        /// It is encrypted, but not for these two (see `Guardians::read_along`).
        #[serde(skip_serializing_if = "is_false")]
        e2ee_suppressed: bool,
        /// How many days on end both have written.
        #[serde(skip_serializing_if = "Option::is_none")]
        streak: Option<i32>,
        #[serde(skip)]
        others: Vec<Id>,
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Dm {
    #[serde(flatten)]
    channel: Channel,
    recipients: Vec<Arc<PublicUser>>,
    #[serde(flatten)]
    row: DmRow,
    #[serde(skip_serializing_if = "Option::is_none")]
    pending_poke: Option<Poke>,
}

/// A streak lives as long as it was counted today or yesterday.
const DMS: Query = Query {
    name: "dms",
    sql: channels!(
        "false",
        "JOIN dm_recipients mine ON mine.channel_id = c.id AND mine.user_id = $1
LEFT JOIN dm_streaks s ON s.channel_id = c.id AND s.streak > 0 AND s.last_counted_day IN (
  to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD'), to_char(now() AT TIME ZONE 'UTC' - interval '1 day', 'YYYY-MM-DD')
)
ORDER BY c.last_message_id DESC, c.id",
        ", c.e2ee_enabled, c.e2ee_salt, c.e2ee_verifier, c.e2ee_purge_proof_hash IS NOT NULL AS e2ee_purge_proof_set, false AS e2ee_suppressed,
  CASE WHEN s.streak > 10000 THEN 10000 ELSE s.streak END AS streak, ARRAY(SELECT user_id FROM dm_recipients WHERE channel_id = c.id AND user_id <> $1 ORDER BY user_id) AS others"
    ),
};

/// The last one written in first.
pub async fn dms(db: &Connection, me: Id) -> Result<Vec<Dm>, Failed> {
    let stored: Vec<(Channel, DmRow)> = db.all(&DMS, [(&me, Type::INT8)]).await?;
    let everyone = distinct(stored.iter().flat_map(|(_, s)| &s.others).chain([&me]).map(|id| Some(*id)));
    let (people, guardians, mut pokes) = try_join!(people(db, &everyone), guardians(db, &everyone), pokes(db, me, None))?;
    let dm = |(channel, row): (Channel, DmRow)| {
        let poke = pokes.remove(&channel.id).filter(|_| channel.kind == "dm");
        Dm { pending_poke: poke, ..seen_by(me, channel, row, &people, &guardians) }
    };
    Ok(stored.into_iter().map(dm).collect())
}

fn seen_by(me: Id, channel: Channel, mut row: DmRow, people: &HashMap<Id, Arc<PublicUser>>, guardians: &Guardians) -> Dm {
    if channel.kind == "dm" && guardians.read_along(me, *row.others.first().unwrap_or(&me)) {
        row = DmRow { e2ee_suppressed: row.e2ee_enabled, e2ee_enabled: false, e2ee_salt: None, e2ee_verifier: None, e2ee_purge_proof_set: false, ..row };
    }
    let recipients = row.others.iter().filter_map(|id| people.get(id).cloned()).collect();
    Dm { channel, recipients, row, pending_poke: None }
}

const DM: Query = Query {
    name: "dm",
    sql: channels!(
        "false",
        "WHERE c.id = $1",
        ", c.e2ee_enabled, c.e2ee_salt, c.e2ee_verifier, c.e2ee_purge_proof_hash IS NOT NULL AS e2ee_purge_proof_set, false AS e2ee_suppressed,
  NULL::int4 AS streak, ARRAY(SELECT user_id FROM dm_recipients WHERE channel_id = c.id ORDER BY user_id) AS others"
    ),
};

/// As each of its people sees it. Without what they have learnt meanwhile from
/// events of its own: the streak, and a poke.
pub async fn for_each(db: &Connection, dm: Id) -> Result<Vec<(Id, Dm)>, Failed> {
    let found: Option<(Channel, DmRow)> = db.one(&DM, [(&dm, Type::INT8)]).await?;
    let Some((channel, row)) = found else { return Ok(Vec::new()) };
    let everyone = &row.others;
    let (people, guardians) = try_join!(people(db, everyone), guardians(db, everyone))?;
    let dm = |me: &Id| {
        let others = everyone.iter().copied().filter(|id| id != me).collect();
        (*me, seen_by(*me, channel.clone(), DmRow { others, ..row.clone() }, &people, &guardians))
    };
    Ok(everyone.iter().map(dm).collect())
}

const CLOSE: Query = Query {
    name: "close a dm",
    sql: "
DELETE FROM dm_recipients USING channels c
WHERE channel_id = $1 AND user_id = $2 AND c.id = channel_id AND c.deleted_at IS NULL RETURNING 1",
};

/// It isn't theirs any more, and the others keep it. What their apps have to
/// know to take it off the list; `None` if it never was.
pub async fn close(db: &Connection, dm: Id, me: Id) -> Result<Option<Dm>, Failed> {
    if !db.any(&CLOSE, [(&dm, Type::INT8), (&me, Type::INT8)]).await? {
        return Ok(None);
    }
    let left: Option<(Channel, DmRow)> = db.one(&DM, [(&dm, Type::INT8)]).await?;
    Ok(left.map(|(channel, row)| Dm { channel, recipients: Vec::new(), row, pending_poke: None }))
}

const EVERYONE: Query = Query { name: "people of a dm", sql: "SELECT user_id AS id FROM dm_recipients WHERE channel_id = $1 ORDER BY user_id" };

pub async fn everyone_in(db: &Connection, dm: Id) -> Result<Vec<Id>, Failed> {
    db.all(&EVERYONE, [(&dm, Type::INT8)]).await
}

/// To the devices of all of them.
pub fn audience(dm: Id) -> Audience {
    Audience::Channel { channel_id: dm, guild_id: None, but_not: None }
}

/// Those who are connected get what happens in the DM from here on. For a new
/// one, and before every message: a gateway may have missed that it is there.
pub fn listen(app: &App, dm: Id, everyone: &[Id]) {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Membership<'a> {
        op: &'static str,
        user_ids: &'a [Id],
        channel_id: Id,
    }
    let signal = Membership { op: "dm_add", user_ids: everyone, channel_id: dm };
    app.publish("_zk.internal.membership", &Audience::Users { user_ids: everyone.to_vec() }, &signal);
}

/// Someone who has closed a DM gets nothing of it from here on.
pub fn is_closed(app: &App, dm: Dm, me: Id) {
    let mine = Audience::User { user_id: me };
    app.publish("_zk.internal.membership", &mine, &json!({ "op": "dm_remove", "userId": me, "channelId": dm.channel.id }));
    app.publish("CHANNEL_DELETE", &mine, &dm);
}

// ── What one may do in one ──────────────────────────────────────────────────

row! {
    /// A DM, for one of its people.
    pub struct Mine {
        kind: String,
        /// The other one of two. `None` if they have closed the DM, and in a
        /// group.
        pub other: Option<Id>,
        /// Their account is deleted.
        pub other_is_gone: bool,
        e2ee_enabled: bool,
    }
}

impl Mine {
    pub fn is_between_two(&self) -> bool {
        self.kind == "dm"
    }

    /// So it can't be encrypted. Whose peer has left is asked about alone.
    pub async fn is_read_along(&self, db: &Connection, me: Id) -> Result<bool, Failed> {
        let other = self.other.unwrap_or(me);
        Ok(self.is_between_two() && guardians(db, &[me, other]).await?.read_along(me, other))
    }

    /// Only what we can't read goes into it.
    pub async fn is_encrypted(&self, db: &Connection, me: Id) -> Result<bool, Failed> {
        Ok(self.e2ee_enabled && !self.is_read_along(db, me).await?)
    }

    /// The apps encrypt by what they know of a DM, and that can be old. It was
    /// typed as private, and nobody would notice that we can read it.
    pub async fn must_take_readable(&self, db: &Connection, me: Id) -> Result<(), Refusal> {
        if !self.is_encrypted(db, me).await? {
            return Ok(());
        }
        Err(forbidden("This conversation is encrypted now. Open it again, then send.").with(json!({ "reason": "encrypted" })))
    }

    /// And nothing encrypted goes into one that a guardian reads along.
    pub async fn must_take_encrypted(&self, db: &Connection, me: Id) -> Result<(), Refusal> {
        if self.other.is_none() || !self.is_read_along(db, me).await? {
            return Ok(());
        }
        Err(by_guardian("Encrypted messages are unavailable while this conversation is supervised.", "e2ee"))
    }

    pub async fn must_take(&self, db: &Connection, me: Id, text: &str) -> Result<(), Refusal> {
        match text {
            "" => Ok(()),
            _ if is_encrypted(text) => self.must_take_encrypted(db, me).await,
            _ => self.must_take_readable(db, me).await,
        }
    }
}

const MINE: Query = Query {
    name: "my dm",
    sql: "
SELECT c.type::text AS kind, other.id AS other, coalesce(other.gone, false) AS other_is_gone, c.e2ee_enabled
FROM dm_recipients me JOIN channels c ON c.id = me.channel_id
LEFT JOIN LATERAL (
  SELECT u.id, u.deleted_at IS NOT NULL AS gone FROM dm_recipients d JOIN users u ON u.id = d.user_id
  WHERE d.channel_id = c.id AND d.user_id <> me.user_id AND c.type = 'dm' LIMIT 1
) other ON true
WHERE me.channel_id = $1 AND me.user_id = $2",
};

pub async fn mine(db: &Connection, dm: Id, me: Id) -> Result<Mine, Refusal> {
    let mine: Option<Mine> = db.one(&MINE, [(&dm, Type::INT8), (&me, Type::INT8)]).await?;
    mine.ok_or_else(|| not_found("Channel"))
}

const IS_SILENT: Query = Query {
    name: "is a dm silent for them",
    sql: "SELECT 1 FROM notification_overrides WHERE user_id = $1 AND target_type = 'channel' AND target_id = $2 AND level = 'nothing'",
};

/// They want to hear nothing from there.
pub async fn is_silent(db: &Connection, dm: Id, who: Id) -> Result<bool, Failed> {
    db.any(&IS_SILENT, [(&who, Type::INT8), (&dm, Type::INT8)]).await
}

/// Begins as what the apps encrypt does.
pub fn is_encrypted(text: &str) -> bool {
    let version = text.strip_prefix("zkE2EE/").and_then(|rest| rest.split_once(':')).map_or("", |(version, _)| version);
    !version.is_empty() && version.bytes().all(|b| b.is_ascii_digit())
}

/// Whether somebody may begin to write to `u` of `users`: not across a block,
/// always among friends, otherwise if `u` is open to people from the same
/// server.
#[macro_export]
macro_rules! open_to {
    ($me:literal) => {
        concat!(
            "(
  NOT EXISTS (SELECT 1 FROM relationships WHERE type = 'blocked' AND (user_id, target_id) IN ((u.id, ", $me, "), (", $me, ", u.id)))
  AND (
    EXISTS (SELECT 1 FROM relationships WHERE type = 'friend' AND user_id = ", $me, " AND target_id = u.id)
    OR u.allow_dms_from_server_members
      AND EXISTS (SELECT 1 FROM guild_members mine JOIN guild_members theirs USING (guild_id) WHERE mine.user_id = ", $me, " AND theirs.user_id = u.id)
  )
)"
        )
    };
}

const BLOCKED: Query =
    Query { name: "a block between two", sql: "SELECT 1 FROM relationships WHERE type = 'blocked' AND (user_id, target_id) IN (($1, $2), ($2, $1))" };

/// Asked before everything that reaches the other one. Who has blocked whom
/// isn't said.
pub async fn must_be_let_write(db: &Connection, me: Id, other: Id) -> Result<(), Refusal> {
    if db.any(&BLOCKED, [(&me, Type::INT8), (&other, Type::INT8)]).await? {
        return Err(not_found("Channel"));
    }
    if kept_apart(db, me, &[other]).await?.contains(&other) {
        return Err(by_guardian("Direct messages are restricted — connect a guardian to continue", "dm"));
    }
    Ok(())
}
