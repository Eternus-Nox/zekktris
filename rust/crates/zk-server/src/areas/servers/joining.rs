//! How people get into a server, and out of it (apps/api/src/services/
//! {invites,discovery,raidProtection,joins,guilds,bots}.ts).

use super::greeting::greet;
use crate::areas::bots::belongs_to;
use crate::audit::Deed;
use crate::family::limits;
use crate::locks::lock;
use crate::refusal::{Refusal, bad_request, forbidden, not_found, too_often};
use crate::request::{Answer, Cx, just_ok, ok};
use crate::rights::{MANAGE_GUILD, in_server};
use crate::servers::{came, left, remove, server};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::sync::Semaphore;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::row;

const JOINS: Limit = Limit { name: "guild-join", most: 30, within: Duration::from_secs(600) };

/// So many get in at once. A crowd that comes by the same link waits for each
/// other, and meanwhile others want to change something too.
static AT_ONCE: Semaphore = Semaphore::const_new(2);

row! {
    /// What a server asks of whoever wants to join it, held against someone who
    /// does.
    struct Door {
        guild_id: Id,
        /// Where they begin.
        channel_id: Option<Id>,
        is_in: bool,
        /// Their guardian doesn't want them there.
        kept_out: bool,
        has_rules: bool,
        /// Nobody gets in at the moment.
        closed: bool,
        address_unproven: bool,
        too_young: bool,
        /// So many can join in so many seconds. Then the server closes.
        most: Option<i32>,
        within: Option<i32>,
    }
}

macro_rules! door {
    ($first_channel:literal, $which:literal) => {
        concat!(
            "SELECT g.id AS guild_id, ",
            $first_channel,
            " AS channel_id, EXISTS (SELECT 1 FROM guild_members WHERE guild_id = g.id AND user_id = u.id) AS is_in,
  EXISTS (SELECT 1 FROM child_blocked_guilds WHERE guild_id = g.id AND child_id = u.id) AS kept_out,
  coalesce(g.rules_content, '') <> '' AS has_rules, g.raid_mode_enabled AS closed,
  g.require_verified_email AND NOT u.email_verified AS address_unproven,
  g.min_account_age_minutes > 0 AND u.created_at > now() - g.min_account_age_minutes * interval '1 minute' AS too_young,
  g.join_rate_limit_count AS most, g.join_rate_limit_seconds AS within
FROM guilds g JOIN users u ON u.id = $1 ",
            $which,
            " AND g.deleted_at IS NULL"
        )
    };
}

const WITH_INVITE: Query = Query { name: "door of an invite", sql: door!("i.channel_id", "JOIN invites i ON i.guild_id = g.id WHERE i.code = $2") };
const OPEN_TO_ALL: Query = Query {
    name: "door of an open server",
    sql: door!(
        "(SELECT id FROM channels WHERE guild_id = g.id AND type = 'guild_text' AND deleted_at IS NULL ORDER BY position, id LIMIT 1)",
        "WHERE g.id = $2 AND g.discoverable"
    ),
};

pub async fn by_invite(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let code = path.text("code", 1..=64);
    path.done()?;
    JOINS.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    let db = cx.db.connection().await?;
    let door: Option<Door> = db.one(&WITH_INVITE, [(&me, Type::INT8), (&code, Type::TEXT)]).await?;
    let door = door.ok_or_else(|| not_found("Invite"))?;
    join(cx, &db, me, &door, Some(&code)).await?;
    ok(&json!({ "guildId": door.guild_id, "channelId": door.channel_id }))
}

/// Whoever can't find it gets to know nothing about it.
pub async fn without_invite(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    JOINS.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    let db = cx.db.connection().await?;
    let door: Option<Door> = db.one(&OPEN_TO_ALL, [(&me, Type::INT8), (&guild, Type::INT8)]).await?;
    let door = door.ok_or_else(|| not_found("Guild"))?;
    let is_new = join(cx, &db, me, &door, None).await?;
    ok(&json!({ "guildId": guild, "channelId": door.channel_id, "alreadyMember": !is_new }))
}

/// `false`: they were in it already.
async fn join(cx: &Cx, db: &Connection, me: Id, door: &Door, invite: Option<&str>) -> Result<bool, Refusal> {
    let guild = door.guild_id;
    if let Some(limits) = limits(db, &[me]).await?.get(&me) {
        let refused = |message, what| {
            let mut about = json!({ "supervisionRestricted": what, "guildId": guild });
            if let Some(code) = invite {
                about["inviteCode"] = code.into();
            }
            Err(forbidden(message).with(about))
        };
        if !limits.allow_join_guilds {
            return refused("Joining servers is restricted — connect a guardian to continue", "join_guild");
        }
        if door.kept_out {
            return refused("This server is restricted by your parent", "guild");
        }
    }
    if door.is_in {
        return Ok(false);
    }

    let turn = AT_ONCE.acquire().await;
    let tx = cx.db.begin().await?;
    must_not_be_banned(&tx, guild, me, "You are banned from this guild").await?;
    must_get_in(door)?;
    if is_one_too_many(&tx, door).await? {
        close(cx, &tx, guild).await?;
        tx.commit().await?;
        if let Some(server) = server(db, guild).await? {
            cx.publish("GUILD_UPDATE", &Audience::Guild { guild_id: guild }, &server);
        }
        return Err(closed("raid_rate"));
    }
    if !add(&tx, guild, me, if door.has_rules { "pending" } else { "active" }).await? {
        return Ok(false);
    }
    let how = match invite {
        Some(code) => json!({ "via": "invite", "code": code }),
        None => json!({ "via": "discovery" }),
    };
    Deed { guild, by: Some(me), what: "member.join", to: ("member", Some(me)), changes: how }.note(cx, &tx).await?;
    settle_in(&tx, guild).await?;
    tx.run(&NOTHING_UNREAD, [(&guild, Type::INT8), (&me, Type::INT8)]).await?;
    // Last, because the next one with the same link waits here for the commit.
    if let Some(code) = invite
        && !tx.any(&USE, [(&code, Type::TEXT)]).await?
    {
        return Err(not_found("Invite"));
    }
    tx.commit().await?;
    drop(turn);

    if came(cx, db, guild, me).await? {
        greet(cx.app(), guild, me);
    }
    Ok(true)
}

/// As long as it can be used. Whoever is in already doesn't need it.
const USE: Query = Query {
    name: "use an invite",
    sql: "
UPDATE invites SET uses = uses + 1
WHERE code = $1 AND (max_uses IS NULL OR uses < max_uses) AND (expires_at IS NULL OR expires_at > now()) RETURNING 1",
};

/// They can read what was written before they came, but nothing of it is new.
/// Whoever was here before goes on where they stopped.
const NOTHING_UNREAD: Query = Query {
    name: "nothing unread for a newcomer",
    sql: "
INSERT INTO read_states (user_id, channel_id, last_message_id, mention_count, updated_at)
SELECT $2, id, last_message_id, 0, now() FROM channels WHERE guild_id = $1 AND last_message_id IS NOT NULL
ON CONFLICT DO NOTHING",
};

const ADD: Query = Query {
    name: "add a member",
    sql: "INSERT INTO guild_members (guild_id, user_id, membership_state) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING 1",
};

/// `false`: they were in it already.
async fn add(tx: &Connection, guild: Id, who: Id, state: &str) -> Result<bool, Refusal> {
    Ok(tx.any(&ADD, [(&guild, Type::INT8), (&who, Type::INT8), (&state, Type::TEXT)]).await?)
}

const IS_THERE: Query = Query { name: "is the server still there", sql: "SELECT 1 FROM guilds WHERE id = $1 AND deleted_at IS NULL FOR SHARE" };

/// For everyone who comes in, right after they did: nobody stays in a server
/// that is deleted at the same moment (removing.rs).
async fn settle_in(tx: &Connection, guild: Id) -> Result<(), Refusal> {
    if tx.any(&IS_THERE, [(&guild, Type::INT8)]).await? { Ok(()) } else { Err(not_found("Guild")) }
}

const BAN: Query = Query { name: "is there a ban", sql: "SELECT 1 FROM bans WHERE guild_id = $1 AND user_id = $2" };

/// Whoever bans them at this moment waits until they are in, and then removes
/// them.
async fn must_not_be_banned(tx: &Connection, guild: Id, who: Id, otherwise: &str) -> Result<(), Refusal> {
    lock(tx, &format!("member:{guild}"), who).await?;
    if tx.any(&BAN, [(&guild, Type::INT8), (&who, Type::INT8)]).await? { Err(forbidden(otherwise)) } else { Ok(()) }
}

// ── When too many come ──────────────────────────────────────────────────────

fn held_up(why: &str, message: &str) -> Refusal {
    forbidden(message).with(json!({ "raidBlocked": why }))
}

fn closed(why: &str) -> Refusal {
    held_up(why, "This server isn’t accepting new members right now")
}

fn must_get_in(door: &Door) -> Result<(), Refusal> {
    if door.closed {
        return Err(closed("raid_mode"));
    }
    if door.address_unproven {
        return Err(held_up("verified_email", "This server requires a verified email address to join"));
    }
    if door.too_young {
        return Err(held_up("account_age", "Your account is too new to join this server"));
    }
    Ok(())
}

row! {
    struct Now { closed: bool }
}

/// One after the other, or two who come at once would both be the last.
const HOLD: Query = Query { name: "hold a door", sql: "SELECT raid_mode_enabled AS closed FROM guilds WHERE id = $1 FOR NO KEY UPDATE" };

row! {
    struct Lately { joined: i64 }
}

const LATELY: Query = Query {
    name: "who joined lately",
    sql: "SELECT count(*) AS joined FROM guild_members WHERE guild_id = $1 AND joined_at >= now() - $2 * interval '1 second'",
};

async fn is_one_too_many(tx: &Connection, door: &Door) -> Result<bool, Refusal> {
    let (Some(most @ 1..), Some(within @ 1..)) = (door.most, door.within) else { return Ok(false) };
    let now: Option<Now> = tx.one(&HOLD, [(&door.guild_id, Type::INT8)]).await?;
    if now.is_some_and(|now| now.closed) {
        return Err(closed("raid_mode"));
    }
    let lately: Option<Lately> = tx.one(&LATELY, [(&door.guild_id, Type::INT8), (&within, Type::INT4)]).await?;
    Ok(lately.is_some_and(|l| l.joined >= most.into()))
}

const CLOSE: Query = Query { name: "close a server", sql: "UPDATE guilds SET raid_mode_enabled = true, updated_at = $2 WHERE id = $1" };

/// Until somebody opens it again.
async fn close(cx: &Cx, tx: &Connection, guild: Id) -> Result<(), Refusal> {
    tx.run(&CLOSE, [(&guild, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    let changes = json!({ "raidModeEnabled": true });
    Ok(Deed { guild, by: None, what: "guild.update", to: ("guild", Some(guild)), changes }.note(cx, tx).await?)
}

// ── Bots ────────────────────────────────────────────────────────────────────

/// A bot is brought. Only by whoever it belongs to: it hands on what is written
/// where it is, and nobody else can know to whom.
pub async fn bring_a_bot(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let mut body = cx.body().await?;
    let bot = body.id("botId");
    body.done()?;

    let db = cx.db.connection().await?;
    in_server(&db, guild, me).await?.unwrap_or_default().must(MANAGE_GUILD)?;
    if !belongs_to(&db, bot, me).await?.ok_or_else(|| not_found("Bot"))? {
        return Err(forbidden("Only the bot’s owner can add it to a server."));
    }
    let tx = cx.db.begin().await?;
    // Whoever may manage the server may not undo what those did who may ban.
    must_not_be_banned(&tx, guild, bot, "This bot is banned from this server").await?;
    add(&tx, guild, bot, "active").await?;
    settle_in(&tx, guild).await?;
    tx.commit().await?;
    came(cx, &db, guild, bot).await?;
    just_ok()
}

// ── Leaving ─────────────────────────────────────────────────────────────────

row! {
    struct Whose { mine: bool }
}

const WHOSE: Query = Query { name: "is it theirs", sql: "SELECT owner_id = $2 AS mine FROM guilds WHERE id = $1 AND deleted_at IS NULL" };

pub async fn leave(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let db = cx.db.connection().await?;
    let server: Whose = db.one(&WHOSE, [(&guild, Type::INT8), (&me, Type::INT8)]).await?.ok_or_else(|| not_found("Guild"))?;
    if server.mine {
        return Err(bad_request("Owners cannot leave; transfer ownership or delete the guild first"));
    }
    let tx = cx.db.begin().await?;
    if !remove(&tx, guild, me).await? {
        return Err(not_found("Membership"));
    }
    Deed { guild, by: Some(me), what: "member.leave", to: ("member", Some(me)), changes: Value::Null }.note(cx, &tx).await?;
    tx.commit().await?;
    left(&cx.app(), &db, guild, me).await?;
    just_ok()
}
