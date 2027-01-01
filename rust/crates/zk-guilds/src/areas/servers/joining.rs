//! How people get into a server, and out of it (apps/api/src/services/
//! {invites,discovery,raidProtection,joins,guilds,bots}.ts).

use crate::areas::bots::belongs_to;
use crate::audit::Deed;
use crate::family::limits;
use crate::guardians::is_kept_out;
use crate::joining::{self, JOINS, add, arrived, let_in, must_not_be_banned, use_invite};
use crate::locks::lock_membership;
use crate::refusal::{Refusal, bad_request, forbidden, missing_permission, not_found, too_often};
use crate::request::{Answer, Cx, just_ok, ok};
use crate::rights::{MANAGE_GUILD, in_server, view};
use crate::servers::{came, left, server, settle_in};
use serde_json::{Value, json};
use tokio::sync::Semaphore;
use zk_app::is_over;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

/// So many get in at once. A crowd that comes by the same link waits for each
/// other, and meanwhile others want to change something too.
static AT_ONCE: Semaphore = Semaphore::const_new(2);

row! {
    /// What a server asks of whoever wants to join it, held against someone who
    /// does.
    struct Door {
        guild_id: Id,
        /// Of the invite.
        channel_id: Option<Id>,
        /// Nobody comes in with the invite any more.
        over: bool,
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
    ($invite:expr, $which:literal) => {
        concat!(
            "SELECT g.id AS guild_id, ",
            $invite,
            ", EXISTS (SELECT 1 FROM guild_members WHERE guild_id = g.id AND user_id = u.id) AS is_in,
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

const WITH_INVITE: Query = Query {
    name: "door of an invite",
    sql: door!(
        concat!("i.channel_id, ", is_over!("i"), " AS over"),
        "JOIN invites i ON i.guild_id = g.id WHERE i.code = $2"
    ),
};
const OPEN_TO_ALL: Query =
    Query { name: "door of an open server", sql: door!("NULL::bigint AS channel_id, false AS over", "WHERE g.id = $2 AND g.discoverable") };

pub async fn by_invite(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let code = path.text("code", 1..=64);
    path.done()?;
    JOINS.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    let db = cx.db.connection().await?;
    let door: Option<Door> = db.one(&WITH_INVITE, [(&me, Type::INT8), (&code, Type::TEXT)]).await?;
    let door = door.ok_or_else(|| not_found("Invite"))?;
    join(cx, &db, me, &door, Some(&code)).await?;
    ok(&json!({ "guildId": door.guild_id, "channelId": landing(&db, me, &door).await? }))
}

/// Whoever can't find it gets to know nothing about it.
pub async fn without_invite(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    JOINS.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    let db = cx.db.connection().await?;
    let door: Option<Door> = db.one(&OPEN_TO_ALL, [(&me, Type::INT8), (&guild, Type::INT8)]).await?;
    let door = door.ok_or_else(|| not_found("Guild"))?;
    let is_new = join(cx, &db, me, &door, None).await?;
    ok(&json!({ "guildId": guild, "channelId": landing(&db, me, &door).await?, "alreadyMember": !is_new }))
}

row! {
    struct First { id: Id }
}

const FIRST: Query = Query {
    name: "first text channel of some",
    sql: "SELECT id FROM channels WHERE id = ANY($1) AND type = 'guild_text' ORDER BY position, id LIMIT 1",
};

/// Where they begin: in the channel of the invite, or else in the first text
/// channel. Never where they see nothing.
async fn landing(db: &Connection, me: Id, door: &Door) -> Result<Option<Id>, Failed> {
    let Some(view) = view(db, door.guild_id, me, None).await? else { return Ok(None) };
    if let Some(channel) = door.channel_id.filter(|c| view.channels.contains_key(c)) {
        return Ok(Some(channel));
    }
    let seen: Vec<Id> = view.channels.into_keys().collect();
    let first: Option<First> = db.one(&FIRST, [(&seen, Type::INT8_ARRAY)]).await?;
    Ok(first.map(|f| f.id))
}

/// `false`: they were in it already.
async fn join(cx: &Cx, db: &Connection, me: Id, door: &Door, invite: Option<&str>) -> Result<bool, Refusal> {
    let guild = door.guild_id;
    let refused = |message, what| {
        let mut about = json!({ "supervisionRestricted": what, "guildId": guild });
        if let Some(code) = invite {
            about["inviteCode"] = code.into();
        }
        Err(forbidden(message).with(about))
    };
    let kept_out = || refused("This server is restricted by your parent", "guild");
    if let Some(limits) = limits(db, &[me]).await?.get(&me) {
        if !limits.allow_join_guilds {
            return refused("Joining servers is restricted — connect a guardian to continue", "join_guild");
        }
        if door.kept_out {
            return kept_out();
        }
    }
    if door.is_in {
        return Ok(false);
    }

    let turn = AT_ONCE.acquire().await;
    let tx = cx.db.begin().await?;
    must_not_be_banned(&tx, guild, me, "You are banned from this guild").await?;
    // Since a moment ago. If only now, they are in first, and then taken out.
    if is_kept_out(&tx, me, guild).await? {
        return kept_out();
    }
    // Nobody comes in with it, so nobody counts as one of too many.
    if door.over {
        return Err(not_found("Invite"));
    }
    must_get_in(door)?;
    if is_one_too_many(&tx, me, door).await? {
        close(cx, &tx, guild).await?;
        tx.commit().await?;
        if let Some(server) = server(db, guild).await? {
            cx.publish("GUILD_UPDATE", &Audience::Guild { guild_id: guild }, &server);
        }
        return Err(closed("raid_rate"));
    }
    let how = match invite {
        Some(code) => json!({ "via": "invite", "code": code }),
        None => json!({ "via": "discovery" }),
    };
    if !let_in(cx, &tx, guild, me, door.has_rules, how).await? {
        return Ok(false);
    }
    if let Some(code) = invite {
        use_invite(&tx, code).await?;
    }
    tx.commit().await?;
    drop(turn);
    arrived(&cx.app(), db, guild, me).await?;
    Ok(true)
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

/// How many others, by the log: whoever has left again counts too.
const LATELY: Query = Query {
    name: "who joined lately",
    sql: "
SELECT count(DISTINCT target_id) AS joined FROM audit_log_entries
WHERE guild_id = $1 AND created_at >= now() - $2 * interval '1 second' AND action = 'member.join' AND target_id <> $3",
};

async fn is_one_too_many(tx: &Connection, me: Id, door: &Door) -> Result<bool, Refusal> {
    let (Some(most @ 1..), Some(within @ 1..)) = (door.most, door.within) else { return Ok(false) };
    let now: Option<Now> = tx.one(&HOLD, [(&door.guild_id, Type::INT8)]).await?;
    if now.is_some_and(|now| now.closed) {
        return Err(closed("raid_mode"));
    }
    let lately: Option<Lately> = tx.one(&LATELY, [(&door.guild_id, Type::INT8), (&within, Type::INT4), (&me, Type::INT8)]).await?;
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
    // Banning its owner takes the bot along: it can't come in behind that.
    lock_membership(&tx, guild, me).await?;
    in_server(&tx, guild, me).await?.ok_or_else(|| missing_permission(&["MANAGE_GUILD"]))?;
    // Whoever may manage the server may not undo what those did who may ban.
    must_not_be_banned(&tx, guild, bot, "This bot is banned from this server").await?;
    if !add(&tx, guild, bot, "active").await? {
        return just_ok();
    }
    settle_in(&tx, guild, bot).await?;
    // It hears what is said where it can see: who brought it must be known.
    Deed { guild, by: Some(me), what: "bot.add", to: ("member", Some(bot)), changes: Value::Null }.note(cx, &tx).await?;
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
    if !joining::leave(cx, &tx, guild, me).await? {
        return Err(not_found("Membership"));
    }
    tx.commit().await?;
    left(&cx.app(), &db, guild, me).await?;
    just_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use zk_app::scene::Scene;

    /// 8901 is the child of 8902. Anybody can come into 8903, also with an
    /// invite, whose code is a number.
    #[tokio::test]
    async fn no_child_comes_in_behind_a_block() {
        const GONE: [&str; 2] = ["DELETE FROM guilds WHERE id = 8903", "DELETE FROM users WHERE id IN (8901, 8902)"];
        const THERE: [&str; 5] = [
            "INSERT INTO users (id, email, username, display_name, password_hash) SELECT n, n || '@x', 'u' || n, 'u', 'x' FROM generate_series(8901, 8902) n",
            "INSERT INTO parent_child_links (parent_id, child_id, status) VALUES (8902, 8901, 'active')",
            "INSERT INTO child_restrictions (child_id, allow_join_guilds) VALUES (8901, true)",
            "INSERT INTO guilds (id, name, owner_id, discoverable) VALUES (8903, 'g', 8902, true)",
            "INSERT INTO invites (code, guild_id, channel_id) VALUES ('8904', 8903, 1)",
        ];
        const BLOCK: [&str; 2] = ["SELECT pg_advisory_xact_lock(hashtextextended('member:8903:8901', 0))", "INSERT INTO child_blocked_guilds (guild_id, child_id) VALUES (8903, 8901)"];
        for with_invite in [true, false] {
            let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
            JOINS.forget(&scene.app.redis, "8901").await;
            let cx = scene.asked(&[("code", Id(8904)), ("guildId", Id(8903))], &Value::Null);
            let told = if with_invite { scene.meanwhile(&BLOCK, by_invite(&cx, Id(8901))).await } else { scene.meanwhile(&BLOCK, without_invite(&cx, Id(8901))).await };
            let mut about = json!({ "supervisionRestricted": "guild", "guildId": "8903" });
            if with_invite {
                about["inviteCode"] = "8904".into();
            }
            assert_eq!(told.err(), Some(forbidden("This server is restricted by your parent").with(about)));
            assert!(!scene.other.any(&Query { name: "test", sql: "SELECT 1 FROM guild_members WHERE guild_id = 8903" }, []).await.unwrap());
            scene.ends().await;
        }
    }
}
