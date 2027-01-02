//! Servers, who is in them and their roles, as the apps get them. And telling
//! everyone that someone came or went, or that rights have changed
//! (apps/api/src/gateway/dispatch.ts, services/joins.ts).

use crate::app::App;
use crate::audit::Deed;
use crate::calls::{has_left, leave_what_is_closed, take_out};
use crate::people::{PublicUser, must_still_be_there, people};
use crate::refusal::{Refusal, forbidden, not_found};
use crate::rights::{rank, view};
use crate::speaking::go_by_rights;
use serde::Serialize;
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;
use tokio::time::sleep;
use tokio::try_join;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

pub const LONGEST_DESCRIPTION: usize = 1024;

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Server {
        pub id: Id,
        name: String,
        description: Option<String>,
        icon_url: Option<String>,
        banner_url: Option<String>,
        owner_id: Id,
        system_channel_id: Option<Id>,
        vanity_url_code: Option<String>,
        discoverable: bool,
        discovery_description: Option<String>,
        discovery_category: Option<String>,
        afk_channel_id: Option<Id>,
        afk_timeout_seconds: i32,
        welcome_channel_id: Option<Id>,
        welcome_message_enabled: bool,
        welcome_message_template: Option<String>,
        rules_content: Option<String>,
        rules_updated_at: Option<Millis>,
        min_account_age_minutes: i32,
        require_verified_email: bool,
        raid_mode_enabled: bool,
        join_rate_limit_count: Option<i32>,
        join_rate_limit_seconds: Option<i32>,
        created_at: Millis,
        updated_at: Millis,
    }
}

/// The columns of a [`Server`] that is called `g`.
#[macro_export]
macro_rules! of_server {
    () => {
        "g.id, g.name, g.description, g.icon_url, g.banner_url, g.owner_id, g.system_channel_id, g.vanity_url_code, g.discoverable,
  g.discovery_description, g.discovery_category, g.afk_channel_id, g.afk_timeout_seconds, g.welcome_channel_id, g.welcome_message_enabled,
  g.welcome_message_template, g.rules_content, g.rules_updated_at, g.min_account_age_minutes, g.require_verified_email, g.raid_mode_enabled,
  g.join_rate_limit_count, g.join_rate_limit_seconds, g.created_at, g.updated_at"
    };
}
pub use of_server;

const SERVER: Query = Query { name: "one server", sql: concat!("SELECT ", of_server!(), " FROM guilds g WHERE g.id = $1 AND g.deleted_at IS NULL") };

/// `None` if it was deleted.
pub async fn server(db: &Connection, id: Id) -> Result<Option<Server>, Failed> {
    db.one(&SERVER, [(&id, Type::INT8)]).await
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct StoredMember {
        guild_id: Id,
        user_id: Id,
        avatar_url: Option<String>,
        joined_at: Millis,
        pub role_ids: Vec<Id>,
        communication_disabled_until: Option<Millis>,
        membership_state: String,
        rules_acknowledged_at: Option<Millis>,
    }
}

#[derive(Serialize)]
pub struct Member {
    #[serde(flatten)]
    pub stored: StoredMember,
    user: Arc<PublicUser>,
}

#[macro_export]
macro_rules! members_of {
    ($rest:literal) => {
        concat!(
            "
SELECT member.guild_id, member.user_id, member.avatar_url, member.joined_at,
  ARRAY(SELECT role_id FROM member_roles WHERE guild_id = member.guild_id AND user_id = member.user_id ORDER BY role_id) AS role_ids,
  member.communication_disabled_until, member.membership_state, member.rules_acknowledged_at
FROM guild_members member JOIN users u ON u.id = member.user_id
WHERE member.guild_id = $1 AND ",
            $rest
        )
    };
}
pub use members_of;

pub async fn with_people(db: &Connection, stored: Vec<StoredMember>) -> Result<Vec<Member>, Failed> {
    let ids: Vec<Id> = stored.iter().map(|m| m.user_id).collect();
    let people = people(db, &ids).await?;
    Ok(stored.into_iter().filter_map(|stored| Some(Member { user: people.get(&stored.user_id)?.clone(), stored })).collect())
}

const MEMBER: Query = Query { name: "one member", sql: members_of!("member.user_id = $2") };
const MEMBERS: Query = Query { name: "some members", sql: members_of!("member.user_id = ANY($2) ORDER BY member.user_id") };

pub async fn member(db: &Connection, guild: Id, user: Id) -> Result<Option<Member>, Failed> {
    let stored = db.all(&MEMBER, [(&guild, Type::INT8), (&user, Type::INT8)]).await?;
    Ok(with_people(db, stored).await?.pop())
}

/// Those among these people who are in it.
pub async fn members(db: &Connection, guild: Id, users: &[Id]) -> Result<Vec<Member>, Failed> {
    let stored = db.all(&MEMBERS, [(&guild, Type::INT8), (&users, Type::INT8_ARRAY)]).await?;
    with_people(db, stored).await
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Role {
        pub id: Id,
        guild_id: Id,
        name: String,
        color: i32,
        position: i32,
        permissions: String,
        hoist: bool,
        mentionable: bool,
        managed: bool,
        self_assignable: bool,
        description: Option<String>,
    }
}

/// The columns of a [`Role`].
#[macro_export]
macro_rules! of_role {
    () => {
        "id, guild_id, name, color, position, permissions::text AS permissions, hoist, mentionable, managed, self_assignable, description"
    };
}
pub use of_role;

/// So many can one server have, with the one that everyone has.
pub const MOST_ROLES: usize = 1000;

// ── Who comes and who goes ──────────────────────────────────────────────────

/// Who is in which server, for the gateways: they hand on nothing else.
const MEMBERSHIP: &str = "_zk.internal.membership";

/// Someone is in a server from here on. `false`: they aren't any more.
pub async fn came(app: &App, db: &Connection, guild: Id, who: Id) -> Result<bool, Failed> {
    let look = async || try_join!(server(db, guild), member(db, guild, who), view(db, guild, who, None));
    let mut found = look().await;
    // They are in, and would be there unseen: coming in once more tells nobody.
    for wait in [250, 500] {
        if found.is_err() {
            sleep(Duration::from_millis(wait)).await;
            found = look().await;
        }
    }
    let (server, member, view) = found?;
    let ((Some(server), Some(member)), Some(view)) = ((server, member), view) else { return Ok(false) };
    let them = Audience::User { user_id: who };
    let mut channels: Vec<Id> = view.channels.into_keys().collect();
    channels.sort_unstable();
    app.publish(MEMBERSHIP, &them, &json!({ "op": "guild_add", "userId": who, "guildId": guild, "viewableChannelIds": channels }));
    app.publish("GUILD_CREATE", &them, &server);
    app.publish("GUILD_MEMBER_ADD", &Audience::Guild { guild_id: guild }, &member);
    // If they left or were removed while we were looking, that was said before
    // this, and they would go on getting what is written there.
    let stayed = rank(db, guild, who).await?.is_some();
    if !stayed {
        went(app, guild, who);
    }
    Ok(stayed)
}

row! {
    struct Removed { silent_until: Option<Millis> }
}

const REMOVE: Query = Query {
    name: "remove a member",
    sql: "DELETE FROM guild_members WHERE guild_id = $1 AND user_id = $2 RETURNING communication_disabled_until AS silent_until",
};

row! {
    struct Whose { owned: bool }
}

/// A statement of its own: what was given to them while we waited for them
/// can't be seen before. The account is taken before what it has asked for, in
/// the order of its deletion, and only then: a bot's row goes before its
/// memberships.
const FORGET: Query = Query {
    name: "forget what a member was given",
    sql: "
WITH roles AS (DELETE FROM member_roles WHERE guild_id = $1 AND user_id = $2), overrides AS (
  DELETE FROM permission_overrides
  WHERE target_type = 'member' AND target_id = $2 AND channel_id IN (SELECT id FROM channels WHERE guild_id = $1) RETURNING channel_id, deny
), denied AS (
  SELECT coalesce(jsonb_object_agg(channel_id, deny::text), '{}') AS there FROM overrides WHERE deny <> 0
), kept AS (
  INSERT INTO kept_restrictions (guild_id, user_id, timed_out_until, denied)
  SELECT $1, $2, $3, there FROM denied WHERE $3 IS NOT NULL OR there <> '{}'
  ON CONFLICT (guild_id, user_id) DO UPDATE SET timed_out_until = excluded.timed_out_until, denied = excluded.denied
), wishes AS (
  DELETE FROM child_requests WHERE guild_id = $1 AND status = 'pending' AND child_id = (
    SELECT u.id FROM users u JOIN child_requests r ON r.child_id = u.id
    WHERE u.id = $2 AND r.guild_id = $1 AND r.status = 'pending' LIMIT 1 FOR KEY SHARE OF u
  )
)
SELECT owner_id = $2 AS owned FROM guilds WHERE id = $1",
};

/// Takes someone out of a server with everything they were given there, or
/// they would have it again if they came back. What was denied to them is kept,
/// like a time-out that is still running: going out and in again would lift it.
/// And a guardian's yes to what they asked before would let them in again
/// without any invite. `false`: they weren't in it.
pub async fn remove(tx: &Connection, guild: Id, who: Id) -> Result<bool, Refusal> {
    let removed: Option<Removed> = tx.one(&REMOVE, [(&guild, Type::INT8), (&who, Type::INT8)]).await?;
    let silent_until = removed.as_ref().and_then(|r| r.silent_until).filter(|until| *until > Millis::now());
    // It may have been handed to them a moment ago, and a server has its
    // owner in it.
    let server: Option<Whose> = tx.one(&FORGET, [(&guild, Type::INT8), (&who, Type::INT8), (&silent_until, Type::TIMESTAMPTZ)]).await?;
    if server.is_some_and(|s| s.owned) { Err(forbidden("Cannot act on the guild owner")) } else { Ok(removed.is_some()) }
}

const SETTLE_IN: Query = Query {
    name: "settle in",
    sql: "
WITH server AS (SELECT id FROM guilds WHERE id = $1 AND deleted_at IS NULL FOR SHARE), kept AS (
  DELETE FROM kept_restrictions WHERE guild_id = $1 AND user_id = $2 RETURNING timed_out_until, denied
), silent AS (
  UPDATE guild_members m SET communication_disabled_until = kept.timed_out_until FROM kept
  WHERE m.guild_id = $1 AND m.user_id = $2 AND kept.timed_out_until > now()
), still_there AS (
  SELECT c.id, was.denied FROM kept CROSS JOIN LATERAL jsonb_each_text(kept.denied) was (channel_id, denied)
  JOIN channels c ON c.id = was.channel_id::bigint AND c.guild_id = $1 FOR KEY SHARE OF c
), again AS (
  INSERT INTO permission_overrides (channel_id, target_type, target_id, deny)
  SELECT id, 'member', $2, denied::bigint FROM still_there ON CONFLICT DO NOTHING
)
SELECT id FROM server",
};

/// For everyone who comes in, right after they did. Nobody stays in a server
/// that is deleted at the same moment (removing.rs), nor if their account is,
/// and what [`remove`] kept is theirs again.
pub async fn settle_in(tx: &Connection, guild: Id, who: Id) -> Result<(), Refusal> {
    if !tx.any(&SETTLE_IN, [(&guild, Type::INT8), (&who, Type::INT8)]).await? {
        return Err(not_found("Guild"));
    }
    must_still_be_there(tx, &[who]).await
}

/// Someone left, or was removed: out of its calls too.
pub async fn left(app: &Arc<App>, db: &Connection, guild: Id, who: Id) -> Result<(), Failed> {
    let out = end_calls(app, db, guild, who).await;
    // Whatever became of that.
    went(app, guild, who);
    out
}

/// Each of them, whatever became of the others.
pub async fn all_left(app: &Arc<App>, db: &Connection, guild: Id, gone: &[Id]) -> Result<(), Failed> {
    let mut told = Ok(());
    for who in gone {
        told = told.and(left(app, db, guild, *who).await);
    }
    told
}

row! {
    struct Before { until: Option<Millis> }
}

const TIME_OUT: Query = Query {
    name: "time a member out",
    sql: "
WITH before AS (SELECT communication_disabled_until AS until FROM guild_members WHERE guild_id = $1 AND user_id = $2 FOR NO KEY UPDATE)
UPDATE guild_members m SET communication_disabled_until = $3 FROM before WHERE m.guild_id = $1 AND m.user_id = $2 RETURNING before.until",
};

/// They can read, but say nothing until then. `None`: they may again. In the
/// first case [`end_calls`] is to follow.
pub async fn time_out(app: &App, by: Id, guild: Id, who: Id, until: Option<Millis>) -> Result<(), Refusal> {
    let tx = app.db.begin().await?;
    let set = [(&guild as _, Type::INT8), (&who as _, Type::INT8), (&until as _, Type::TIMESTAMPTZ)];
    let before: Before = tx.one(&TIME_OUT, set).await?.ok_or_else(|| not_found("Member"))?;
    let what = if until.is_some() { "member.timeout_set" } else { "member.timeout_clear" };
    Deed { guild, by: Some(by), what, to: ("member", Some(who)), changes: json!({ "from": before.until, "to": until }) }.note(app, &tx).await?;
    tx.commit().await?;
    Ok(())
}

/// Out of the calls and off the stages of a server, for whoever may not talk in
/// it any more.
pub async fn end_calls(app: &Arc<App>, db: &Connection, guild: Id, who: Id) -> Result<(), Failed> {
    if let Some(seat) = take_out(app, db, guild, who).await? {
        let whoever_sees_it = Audience::Channel { channel_id: seat.channel_id, guild_id: Some(guild), but_not: None };
        app.publish("VOICE_STATE_UPDATE", &whoever_sees_it, &has_left(seat));
    }
    Ok(())
}

/// The gateways hear of it last, so that whoever went still does.
fn went(app: &App, guild: Id, who: Id) {
    let them = Audience::User { user_id: who };
    app.publish("GUILD_MEMBER_REMOVE", &Audience::Guild { guild_id: guild }, &json!({ "guild_id": guild, "user_id": who }));
    app.publish("GUILD_DELETE", &them, &json!({ "id": guild }));
    app.publish(MEMBERSHIP, &them, &json!({ "op": "guild_remove", "userId": who, "guildId": guild }));
}

/// The whole server is gone.
pub fn deleted(app: &App, guild: Id) {
    let everyone = Audience::Guild { guild_id: guild };
    app.publish("GUILD_DELETE", &everyone, &json!({ "id": guild }));
    app.publish(MEMBERSHIP, &everyone, &json!({ "op": "guild_drop", "guildId": guild }));
}

/// What everyone may do in a server has changed, or what one of them may. The
/// gateways look again who sees what, and whoever can't be any more where they
/// are in a call has to leave it.
pub async fn rights_changed(app: &Arc<App>, guild: Id, whose: Option<Id>) {
    let of = match whose {
        Some(who) => json!({ "scope": "user", "guildId": guild, "userId": who }),
        None => json!({ "scope": "guild", "guildId": guild }),
    };
    app.publish("_zk.internal.viewability_invalidate", &Audience::Guild { guild_id: guild }, &of);
    calls_follow(app, guild, whose).await;
}

/// The calls of a server go by what is so now: who may do what in it, or what
/// its voice channels are for. The change is made and announced, whatever
/// becomes of this.
pub async fn calls_follow(app: &Arc<App>, guild: Id, whose: Option<Id>) {
    if let Err(why) = leave_what_is_closed(app, guild, whose).await {
        log!(Error, "taking people out of a closed voice channel failed", guildId = guild, err = why.to_string());
    }
    go_by_rights(app, guild);
}
