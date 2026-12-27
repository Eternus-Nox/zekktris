//! Bans (apps/api/src/services/bans.ts).

use super::server_for;
use crate::areas::servers::members::whom;
use crate::audit::Deed;
use crate::lists::distinct;
use crate::locks::lock;
use crate::people::{PublicUser, must_exist, people};
use crate::refusal::{Refusal, bad_request, not_found};
use crate::request::{Answer, Cx, just_ok, ok_with};
use crate::rights::{BAN_MEMBERS, in_server, must_outrank_even_outside};
use crate::rules::text;
use crate::servers::{left, remove};
use serde::Serialize;
use serde_json::Value;
use std::sync::Arc;
use zk_core::db::{Connection, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct StoredBan {
        guild_id: Id,
        #[serde(skip)]
        user_id: Id,
        moderator_id: Option<Id>,
        reason: Option<String>,
        created_at: Millis,
    }
}

#[derive(Serialize)]
struct Ban {
    #[serde(flatten)]
    stored: StoredBan,
    user: Arc<PublicUser>,
}

const BANS: Query = Query {
    name: "bans",
    sql: "SELECT guild_id, user_id, moderator_id, reason, created_at FROM bans WHERE guild_id = $1 ORDER BY user_id LIMIT 1000",
};

pub async fn all(cx: &Cx, me: Id) -> Answer {
    let (db, guild) = server_for(cx, me, &[BAN_MEMBERS]).await?;
    let stored: Vec<StoredBan> = db.all(&BANS, [(&guild, Type::INT8)]).await?;
    let people = people(&db, &distinct(stored.iter().map(|b| Some(b.user_id)))).await?;
    let bans: Vec<Ban> = stored.into_iter().filter_map(|stored| Some(Ban { user: people.get(&stored.user_id)?.clone(), stored })).collect();
    ok_with("bans", &bans)
}

pub async fn ban(cx: &Cx, me: Id) -> Answer {
    let (guild, who) = whom(cx)?;
    let mut body = cx.body().await?;
    let reason = body.unless_null("reason", text(0..=512));
    body.done()?;
    if who == me {
        return Err(bad_request("You cannot ban yourself"));
    }
    let db = cx.db.connection().await?;
    ban_them(cx, &db, me, guild, who, reason.as_deref()).await?;
    just_ok()
}

/// Again: with the new reason, and by whoever did it last.
const BAN: Query = Query {
    name: "ban from a server",
    sql: "
INSERT INTO bans (guild_id, user_id, moderator_id, reason) VALUES ($1, $2, $3, $4)
ON CONFLICT (guild_id, user_id) DO UPDATE SET moderator_id = excluded.moderator_id, reason = excluded.reason, created_at = $5",
};

row! {
    struct Bot { id: Id }
}

const THEIR_BOTS: Query = Query {
    name: "their bots in a server",
    sql: "SELECT u.id FROM guild_members m JOIN users u ON u.id = m.user_id WHERE m.guild_id = $1 AND u.bot_owner_id = $2 ORDER BY u.id",
};

/// With the bots that belong to them: what those hear in here goes to them.
/// Whoever has left can be banned, too, or was never here.
pub async fn ban_them(cx: &Cx, db: &Connection, me: Id, guild: Id, who: Id, reason: Option<&str>) -> Result<(), Refusal> {
    in_server(db, guild, me).await?.unwrap_or_default().must(BAN_MEMBERS)?;
    must_outrank_even_outside(db, guild, me, who).await?;
    must_exist(db, who).await?;

    let tx = cx.db.begin().await?;
    // Whoever lets them in at this moment would miss the ban.
    lock(&tx, &format!("member:{guild}"), who).await?;
    remove(&tx, guild, who).await?;
    let bots: Vec<Bot> = tx.all(&THEIR_BOTS, [(&guild, Type::INT8), (&who, Type::INT8)]).await?;
    for Bot { id } in &bots {
        remove(&tx, guild, *id).await?;
        let kick = Deed { guild, by: Some(me), what: "member.kick", to: ("member", Some(*id)), changes: Value::Null };
        kick.because(cx, &tx, Some("Its owner was banned")).await?;
    }
    let ban = [
        (&guild as _, Type::INT8),
        (&who as _, Type::INT8),
        (&me as _, Type::INT8),
        (&reason as _, Type::TEXT),
        (&Millis::now() as _, Type::TIMESTAMPTZ),
    ];
    tx.run(&BAN, ban).await?;
    Deed { guild, by: Some(me), what: "ban.add", to: ("member", Some(who)), changes: Value::Null }.because(cx, &tx, reason).await?;
    tx.commit().await?;
    let mut told = left(&cx.app(), db, guild, who).await;
    for Bot { id } in bots {
        told = told.and(left(&cx.app(), db, guild, id).await);
    }
    Ok(told?)
}

const UNBAN: Query = Query { name: "lift a ban", sql: "DELETE FROM bans WHERE guild_id = $1 AND user_id = $2 RETURNING 1" };

pub async fn unban(cx: &Cx, me: Id) -> Answer {
    let (guild, who) = whom(cx)?;
    let db = cx.db.connection().await?;
    in_server(&db, guild, me).await?.unwrap_or_default().must(BAN_MEMBERS)?;
    let tx = cx.db.begin().await?;
    if !tx.any(&UNBAN, [(&guild, Type::INT8), (&who, Type::INT8)]).await? {
        return Err(not_found("Ban"));
    }
    Deed { guild, by: Some(me), what: "ban.remove", to: ("member", Some(who)), changes: Value::Null }.note(cx, &tx).await?;
    tx.commit().await?;
    just_ok()
}
