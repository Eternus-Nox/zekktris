//! Servers are made, changed and handed over
//! (apps/api/src/services/guilds.ts).

use crate::active;
use crate::audit::Deed;
use crate::changes::Changes;
use crate::family::limits;
use crate::files;
use crate::guardians::is_kept_out;
use crate::joining::leave_with_bots;
use crate::lists::unless_none;
use crate::locks::lock_membership;
use crate::names::{about, long_text, name};
use crate::people::must_still_be_there;
use crate::refusal::{Refusal, bad_request, by_guardian, forbidden, not_found, too_often};
use crate::request::{Answer, Cx, created, just_ok, ok_with};
use crate::rights::{AT_FIRST, MANAGE_GUILD, in_server, must};
use crate::rules::{Fields, flag, id, or_null, uploaded, whole};
use crate::servers::{LONGEST_DESCRIPTION, all_left, calls_follow, came, member, members, rights_changed, server};
use crate::spots::{AVATAR, BANNER, Spot};
use crate::store::Stored;
use serde_json::{Value, json};
use std::ops::RangeInclusive;
use std::time::Duration;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::{js, row};

pub const NAME: RangeInclusive<usize> = 2..=100;

/// Nobody makes that many who isn't up to something.
const NEW_SERVERS: Limit = Limit { name: "guild-create", most: 20, within: Duration::from_secs(3600) };

/// With its owner in it, the role that everyone has, and one channel to begin
/// with.
const CREATE: Query = Query {
    name: "create a server",
    sql: "
WITH server AS (INSERT INTO guilds (id, name, description, icon_url, owner_id, system_channel_id) VALUES ($1, $2, $3, $4, $5, $7)),
everyone AS (INSERT INTO roles (id, guild_id, name, permissions, position, managed) VALUES ($1, $1, '@everyone', $8, 0, true)),
owner AS (INSERT INTO guild_members (guild_id, user_id) VALUES ($1, $5))
INSERT INTO channels (id, guild_id, type, name, parent_id, position)
VALUES ($6, $1, 'guild_category', 'general', NULL, 0), ($7, $1, 'guild_text', 'general', $6, 0)",
};

/// Counts it as one more.
pub async fn may_make_one(cx: &Cx, me: Id) -> Result<(), Refusal> {
    if limits(&cx.db.connection().await?, &[me]).await?.get(&me).is_some_and(|l| !l.allow_create_guild) {
        return Err(by_guardian("Creating servers is restricted by your parent", "create_guild"));
    }
    NEW_SERVERS.count(&cx.redis, &me.to_string()).await.map_err(too_often)
}

pub async fn create(cx: &Cx, me: Id) -> Answer {
    let mut body = cx.body().await?;
    let name = body.must("name", name("Server name", NAME));
    let description = body.unless_null("description", about(LONGEST_DESCRIPTION));
    let icon = body.unless_null("iconUrl", uploaded);
    body.done()?;

    may_make_one(cx, me).await?;
    let (guild, category, first) = (cx.ids.next(), cx.ids.next(), cx.ids.next());
    let new = [
        (&guild as _, Type::INT8),
        (&name as _, Type::TEXT),
        (&description as _, Type::TEXT),
        (&icon as _, Type::TEXT),
        (&me as _, Type::INT8),
        (&category as _, Type::INT8),
        (&first as _, Type::INT8),
        (&AT_FIRST as _, Type::INT8),
    ];
    let tx = cx.db.begin().await?;
    tx.run(&CREATE, new).await?;
    must_still_be_there(&tx, &[me]).await?;
    Deed { guild, by: Some(me), what: "guild.create", to: ("guild", Some(guild)), changes: Value::Null }.note(cx, &tx).await?;
    tx.commit().await?;
    let db = cx.db.connection().await?;
    came(cx, &db, guild, me).await?;
    created(&json!({ "guild": server(&db, guild).await?, "defaultChannelId": first }))
}

// ── Changing ────────────────────────────────────────────────────────────────

/// A channel that a server has for something. `None` if there is to be none.
struct Named {
    field: &'static str,
    kind: &'static str,
    id: Option<Id>,
}

/// What was sent, by the names that the apps have for it. And the channels
/// among that.
fn read(body: &mut Fields) -> (Changes, [Named; 3]) {
    fn channel(body: &mut Fields, changes: &mut Changes, field: &'static str, kind: &'static str) -> Named {
        let channel = body.maybe(field, or_null(id));
        changes.set(field, channel);
        Named { field, kind, id: channel.flatten() }
    }
    let mut changes = Changes::default();
    changes.set("name", body.maybe("name", name("Server name", NAME)));
    changes.set("description", body.maybe("description", or_null(about(LONGEST_DESCRIPTION))));
    changes.set("iconUrl", body.maybe("iconUrl", or_null(uploaded)));
    changes.set("bannerUrl", body.maybe("bannerUrl", or_null(uploaded)));
    let system = channel(body, &mut changes, "systemChannelId", "text");
    let afk = channel(body, &mut changes, "afkChannelId", "voice");
    changes.set("afkTimeoutSeconds", body.maybe("afkTimeoutSeconds", whole(60..=3600)));
    let welcome = channel(body, &mut changes, "welcomeChannelId", "text");
    changes.set("welcomeMessageEnabled", body.maybe("welcomeMessageEnabled", flag));
    changes.set("welcomeMessageTemplate", body.maybe("welcomeMessageTemplate", or_null(long_text(1000))));
    changes.set("rulesContent", body.maybe("rulesContent", or_null(long_text(10_000))));
    changes.set("minAccountAgeMinutes", body.maybe("minAccountAgeMinutes", whole(0..=525_600)));
    changes.set("requireVerifiedEmail", body.maybe("requireVerifiedEmail", flag));
    changes.set("raidModeEnabled", body.maybe("raidModeEnabled", flag));
    changes.set("joinRateLimitCount", body.maybe("joinRateLimitCount", or_null(whole(0..=1000))));
    changes.set("joinRateLimitSeconds", body.maybe("joinRateLimitSeconds", or_null(whole(1..=86_400))));
    (changes, [afk, system, welcome])
}

row! {
    struct Channel { id: Id, kind: String }
}

const CHANNELS: Query = Query {
    name: "channels a server names",
    sql: "SELECT id, type::text AS kind FROM channels WHERE id = ANY($1) AND guild_id = $2 AND deleted_at IS NULL",
};

/// They have to be the server's own, and of the right kind.
async fn must_be_there(db: &Connection, guild: Id, named: &[Named]) -> Result<(), Refusal> {
    let ids: Vec<Id> = named.iter().filter_map(|n| n.id).collect();
    let there: Vec<Channel> = unless_none(&ids, db.all(&CHANNELS, [(&ids, Type::INT8_ARRAY), (&guild, Type::INT8)])).await?;
    for Named { field, kind, id } in named {
        let is_there = |id: Id| there.iter().any(|c| c.id == id && c.kind.strip_prefix("guild_") == Some(kind));
        if !id.is_none_or(is_there) {
            return Err(bad_request(&format!("{field} must reference a {kind} channel in this guild")));
        }
    }
    Ok(())
}

row! {
    struct Pictures { icon_url: Option<String>, banner_url: Option<String> }
}

const PICTURES: Query = Query {
    name: "pictures of a server",
    sql: "SELECT icon_url, banner_url FROM guilds WHERE id = $1 AND deleted_at IS NULL FOR NO KEY UPDATE",
};

const CHANGE: Query = Query {
    name: "change a server",
    sql: "
UPDATE guilds g SET (name, description, icon_url, banner_url, system_channel_id, afk_channel_id, afk_timeout_seconds, welcome_channel_id,
  welcome_message_enabled, welcome_message_template, rules_content, rules_updated_at, min_account_age_minutes, require_verified_email,
  raid_mode_enabled, join_rate_limit_count, join_rate_limit_seconds, updated_at) = (
  SELECT name, description, icon_url, banner_url, system_channel_id, afk_channel_id, afk_timeout_seconds, welcome_channel_id,
    welcome_message_enabled, welcome_message_template, rules_content, rules_updated_at, min_account_age_minutes, require_verified_email,
    raid_mode_enabled, join_rate_limit_count, join_rate_limit_seconds, updated_at FROM jsonb_populate_record(g, $2)
) WHERE id = $1",
};

/// Without rules there is nothing any more that they could agree to.
const LET_ALL_IN: Query = Query {
    name: "let in all who wait",
    sql: "UPDATE guild_members SET membership_state = 'active' WHERE guild_id = $1 AND membership_state = 'pending' RETURNING user_id AS id",
};

row! {
    struct LetIn { id: Id }
}

pub async fn change(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let mut body = cx.body().await?;
    let (changes, channels) = read(&mut body);
    if body.nothing_given() {
        body.refuse("At least one field is required");
    }
    body.done()?;

    let db = cx.db.connection().await?;
    in_server(&db, guild, me).await?.unwrap_or_default().must(MANAGE_GUILD)?;
    must_be_there(&db, guild, &channels).await?;
    save(cx, me, guild, changes, None).await
}

pub async fn icon(cx: &Cx, me: Id) -> Answer {
    picture(cx, me, &AVATAR, "Icon", "iconUrl").await
}

pub async fn banner(cx: &Cx, me: Id) -> Answer {
    picture(cx, me, &BANNER, "Banner", "bannerUrl").await
}

async fn picture(cx: &Cx, me: Id, spot: &Spot, what: &str, field: &str) -> Answer {
    let guild = cx.path_id("guildId")?;
    must(cx, guild, me, MANAGE_GUILD).await?;
    let picture = cx.spot_picture(me, spot, what).await?;
    // That may have taken a while.
    must(cx, guild, me, MANAGE_GUILD).await?;
    let mut changes = Changes::default();
    changes.set(field, Some(&picture.address));
    save(cx, me, guild, changes, Some(picture)).await
}

/// `picture`: one that is new, and among the changes.
async fn save(cx: &Cx, me: Id, guild: Id, mut changes: Changes, picture: Option<Stored>) -> Answer {
    let noted = changes.clone().noted();
    let no_more_rules = changes.get("rulesContent").is_some_and(|rules| rules.as_str().is_none_or(|text| js::trim(text).is_empty()));
    let now = Some(Millis::now());
    if no_more_rules {
        changes.set("rulesContent", Some(None::<&str>));
    }
    if changes.has("rulesContent") {
        changes.set("rulesUpdatedAt", now);
    }
    changes.set("updatedAt", now);

    let tx = cx.db.begin().await?;
    let before: Pictures = tx.one(&PICTURES, [(&guild, Type::INT8)]).await?.ok_or_else(|| not_found("Guild"))?;
    tx.run(&CHANGE, [(&guild, Type::INT8), (&changes.columns(), Type::JSONB)]).await?;
    let let_in: Vec<LetIn> = if no_more_rules { tx.all(&LET_ALL_IN, [(&guild, Type::INT8)]).await? } else { Vec::new() };
    let deed = |what, changes| Deed { guild, by: Some(me), what, to: ("guild", Some(guild)), changes };
    deed("guild.update", noted).note(cx, &tx).await?;
    if !let_in.is_empty() {
        deed("guild.rules_cleared_auto_activated", json!({ "count": let_in.len() })).note(cx, &tx).await?;
    }
    let server = server(&tx, guild).await?;
    if let Some(picture) = picture {
        picture.stays();
    }
    tx.commit().await?;

    files::replaced(&cx.app(), &changes, [("iconUrl", before.icon_url), ("bannerUrl", before.banner_url)]);
    cx.publish("GUILD_UPDATE", &Audience::Guild { guild_id: guild }, &server);
    // Nobody speaks where people are put while they are away, and where that
    // was before they may.
    if changes.has("afkChannelId") {
        calls_follow(&cx.app(), guild, None).await;
    }
    tell_who_was_let_in(cx, guild, let_in.into_iter().map(|m| m.id).collect());
    ok_with("guild", &server)
}

/// Nobody waits for that.
fn tell_who_was_let_in(cx: &Cx, guild: Id, who: Vec<Id>) {
    if who.is_empty() {
        return;
    }
    let app = cx.app();
    cx.tasks.run(async move {
        let members = async { members(&app.db.connection().await?, guild, &who).await };
        match members.await {
            Ok(members) => members.iter().for_each(|m| app.publish("GUILD_MEMBER_UPDATE", &Audience::Guild { guild_id: guild }, m)),
            Err(why) => log!(Warn, "cannot tell who was let in", guildId = guild, err = why.to_string()),
        }
    });
}

// ── Handing over ────────────────────────────────────────────────────────────

row! {
    pub struct Whose { owner_id: Id, pub name: String }
}

/// For whoever counts what a server has before they add to it.
pub async fn hold(tx: &Connection, guild: Id) -> Result<Whose, Refusal> {
    tx.one(&HOLD, [(&guild, Type::INT8)]).await?.ok_or_else(|| not_found("Guild"))
}

pub fn must_be_theirs(server: Option<Whose>, me: Id, otherwise: &str) -> Result<Whose, Refusal> {
    let server = server.ok_or_else(|| not_found("Guild"))?;
    if server.owner_id == me { Ok(server) } else { Err(forbidden(otherwise)) }
}

/// Until the end of the transaction nobody else changes it.
pub const HOLD: Query = Query { name: "hold a server", sql: "SELECT owner_id, name FROM guilds WHERE id = $1 AND deleted_at IS NULL FOR NO KEY UPDATE" };

row! {
    /// `unable`: a bot, or an account that is banned or deleted. Nobody could do
    /// anything in the server then, or hand it on.
    struct NewOwner { silenced: bool, unable: bool }
}

/// They can't leave, or be thrown out, until it is theirs.
const HOLD_NEW_OWNER: Query = Query {
    name: "hold a new owner",
    sql: concat!(
        "SELECT m.communication_disabled_until IS NOT NULL AS silenced, u.is_bot OR NOT ",
        active!("u"),
        " AS unable
FROM guild_members m JOIN users u ON u.id = m.user_id WHERE m.guild_id = $1 AND m.user_id = $2 FOR NO KEY UPDATE OF m"
    ),
};
/// Nobody but the owner could lift it, and nobody does it for themselves.
const LET_SPEAK: Query = Query {
    name: "end a time-out",
    sql: "UPDATE guild_members SET communication_disabled_until = NULL WHERE guild_id = $1 AND user_id = $2",
};
const HAND_OVER: Query = Query { name: "hand over a server", sql: "UPDATE guilds SET owner_id = $2, updated_at = $3 WHERE id = $1" };

pub async fn hand_over(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let mut body = cx.body().await?;
    let to = body.id("newOwnerId");
    body.done()?;
    let tx = cx.db.begin().await?;
    // They may have to go, see below.
    lock_membership(&tx, guild, me).await?;
    must_be_theirs(tx.one(&HOLD, [(&guild, Type::INT8)]).await?, me, "Only the current owner can transfer the guild")?;
    if to == me {
        return Err(bad_request("You already own this guild"));
    }
    let new: Option<NewOwner> = tx.one(&HOLD_NEW_OWNER, [(&guild, Type::INT8), (&to, Type::INT8)]).await?;
    let new = new.ok_or_else(|| bad_request("New owner must already be a member of the guild"))?;
    if new.unable {
        return Err(bad_request("This account can’t own a server"));
    }
    if new.silenced {
        tx.run(&LET_SPEAK, [(&guild, Type::INT8), (&to, Type::INT8)]).await?;
    }
    tx.run(&HAND_OVER, [(&guild, Type::INT8), (&to, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    must_still_be_there(&tx, &[to]).await?;
    Deed { guild, by: Some(me), what: "guild.transfer", to: ("member", Some(to)), changes: Value::Null }.note(cx, &tx).await?;
    // Only as its owner were they in a server that a guardian keeps them out of.
    let gone = if is_kept_out(&tx, me, guild).await? { leave_with_bots(cx, &tx, guild, to, me).await? } else { Vec::new() };
    tx.commit().await?;

    // One of them may do everything now, and the other what their roles allow.
    rights_changed(&cx.app(), guild, None).await;
    let (db, everyone) = (cx.db.connection().await?, Audience::Guild { guild_id: guild });
    if let Some(server) = self::server(&db, guild).await? {
        cx.publish("GUILD_UPDATE", &everyone, &server);
    }
    if new.silenced
        && let Some(member) = member(&db, guild, to).await?
    {
        cx.publish("GUILD_MEMBER_UPDATE", &everyone, &member);
    }
    all_left(&cx.app(), &db, guild, &gone).await?;
    just_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::join;
    use zk_app::scene::Scene;

    /// 8905 is the child of 8906. It owns 8908, and hands it to 8907.
    #[tokio::test]
    async fn a_child_stays_behind_only_where_no_guardian_blocks_it() {
        const GONE: [&str; 2] = ["DELETE FROM guilds WHERE id = 8908", "DELETE FROM users WHERE id BETWEEN 8905 AND 8907"];
        const THERE: [&str; 4] = [
            "INSERT INTO users (id, email, username, display_name, password_hash) SELECT n, n || '@x', 'u' || n, 'u', 'x' FROM generate_series(8905, 8907) n",
            "INSERT INTO parent_child_links (parent_id, child_id, status) VALUES (8906, 8905, 'active')",
            "INSERT INTO guilds (id, name, owner_id) VALUES (8908, 'g', 8905)",
            "INSERT INTO guild_members (guild_id, user_id) VALUES (8908, 8905), (8908, 8907)",
        ];
        const HOLD: &str = "SELECT pg_advisory_xact_lock(hashtextextended('member:8908:8905', 0))";
        const BLOCK: &str = "INSERT INTO child_blocked_guilds (guild_id, child_id) VALUES (8908, 8905)";
        for (before, meanwhile, stays) in [("SELECT 1", BLOCK, false), (BLOCK, "DELETE FROM child_blocked_guilds WHERE child_id = 8905", true)] {
            let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
            scene.run(&[before]).await;
            let cx = scene.asked(&[("guildId", Id(8908))], &json!({ "newOwnerId": "8907" }));
            assert!(scene.meanwhile(&[HOLD, meanwhile], hand_over(&cx, Id(8905))).await.is_ok());
            let is_in = Query { name: "test", sql: "SELECT 1 FROM guild_members WHERE guild_id = 8908 AND user_id = 8905" };
            assert_eq!(scene.other.any(&is_in, []).await.unwrap(), stays);
            scene.ends().await;
        }
    }

    /// 8915 is deleted in this moment. Nobody could look after the server.
    #[tokio::test]
    async fn nobody_who_is_gone_gets_a_server() {
        const GONE: [&str; 2] = ["DELETE FROM guilds WHERE owner_id IN (8914, 8915)", "DELETE FROM users WHERE id IN (8914, 8915)"];
        const THERE: [&str; 3] = [
            "INSERT INTO users (id, email, username, display_name, password_hash) SELECT n, n || '@x', 'u' || n, 'u', 'x' FROM generate_series(8914, 8915) n",
            "INSERT INTO guilds (id, name, owner_id) VALUES (8916, 'g', 8914)",
            "INSERT INTO guild_members (guild_id, user_id) VALUES (8916, 8914), (8916, 8915)",
        ];
        const GOES: [&str; 2] = ["SELECT 1 FROM users WHERE id = 8915 FOR UPDATE", "UPDATE users SET deleted_at = now() WHERE id = 8915"];
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let (new, old) = (scene.asked(&[], &json!({ "name": "New" })), scene.asked(&[("guildId", Id(8916))], &json!({ "newOwnerId": "8915" })));
        let both = async { join!(create(&new, Id(8915)), hand_over(&old, Id(8914))) };
        let (made, handed) = scene.meanwhile(&GOES, both).await;
        assert_eq!([made, handed].map(|answer| answer.map_or_else(|no| no.status.as_u16(), |_| 200)), [404, 404]);
        let owns = Query { name: "test", sql: "SELECT 1 FROM guilds WHERE owner_id = 8915" };
        assert!(!scene.other.any(&owns, []).await.unwrap());
        scene.ends().await;
    }
}
