//! Those who have just come, and the rules they have to agree to.

use crate::audit::Deed;
use crate::request::{Answer, Cx, ok};
use crate::rights::{MANAGE_GUILD, in_server, must_belong};
use crate::servers::member;
use serde_json::{Value, json};
use zk_core::bus::Audience;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    struct Newcomers { pending: i64, active: i64 }
}

const NEWCOMERS: Query = Query {
    name: "newcomers",
    sql: "
SELECT count(*) FILTER (WHERE membership_state = 'pending') AS pending, count(*) FILTER (WHERE membership_state = 'active') AS active
FROM guild_members WHERE guild_id = $1",
};

/// How many still have to agree to the rules, and how many have.
pub async fn how_many(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let db = cx.db.connection().await?;
    in_server(&db, guild, me).await?.unwrap_or_default().must(MANAGE_GUILD)?;
    let counts: Option<Newcomers> = db.one(&NEWCOMERS, [(&guild, Type::INT8)]).await?;
    let (pending, active) = counts.map_or((0, 0), |c| (c.pending, c.active));
    ok(&json!({ "pending": pending, "active": active }))
}

row! {
    struct Agreed { first: bool }
}

/// Again only if the rules have changed since: each time the whole server
/// hears of it.
const AGREE: Query = Query {
    name: "agree to the rules",
    sql: "
WITH before AS (SELECT membership_state FROM guild_members WHERE guild_id = $1 AND user_id = $2 FOR UPDATE)
UPDATE guild_members m SET membership_state = 'active', rules_acknowledged_at = $3 FROM before, guilds g
WHERE m.guild_id = $1 AND m.user_id = $2 AND g.id = m.guild_id
  AND (before.membership_state = 'pending' OR m.rules_acknowledged_at IS NULL OR m.rules_acknowledged_at <= g.rules_updated_at)
RETURNING before.membership_state = 'pending' AS first",
};

pub async fn agree(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let db = cx.db.connection().await?;
    must_belong(&db, guild, me).await?;
    let tx = cx.db.begin().await?;
    let agreed: Option<Agreed> = tx.one(&AGREE, [(&guild, Type::INT8), (&me, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    if agreed.as_ref().is_some_and(|a| a.first) {
        Deed { guild, by: Some(me), what: "member.onboarding_acknowledged", to: ("member", Some(me)), changes: Value::Null }.note(cx, &tx).await?;
    }
    tx.commit().await?;
    // For everyone who sees the list of members, and their own other devices.
    if agreed.is_some()
        && let Some(member) = member(&db, guild, me).await?
    {
        cx.publish("GUILD_MEMBER_UPDATE", &Audience::Guild { guild_id: guild }, &member);
    }
    ok(&json!({ "ok": true, "alreadyActive": agreed.is_none() }))
}
