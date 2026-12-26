//! Servers, who is in them and their roles, as the apps get them. And telling
//! everyone that someone came or went, or that rights have changed
//! (apps/api/src/gateway/dispatch.ts, services/joins.ts).

use crate::app::App;
use crate::calls::{has_left, leave_what_is_hidden, take_out};
use crate::people::{PublicUser, people};
use crate::refusal::{Refusal, forbidden};
use crate::rights::{rank, view};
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
macro_rules! of_server {
    () => {
        "g.id, g.name, g.description, g.icon_url, g.banner_url, g.owner_id, g.system_channel_id, g.vanity_url_code, g.discoverable,
  g.discovery_description, g.discovery_category, g.afk_channel_id, g.afk_timeout_seconds, g.welcome_channel_id, g.welcome_message_enabled,
  g.welcome_message_template, g.rules_content, g.rules_updated_at, g.min_account_age_minutes, g.require_verified_email, g.raid_mode_enabled,
  g.join_rate_limit_count, g.join_rate_limit_seconds, g.created_at, g.updated_at"
    };
}
pub(crate) use of_server;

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
pub(crate) use members_of;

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
macro_rules! of_role {
    () => {
        "id, guild_id, name, color, position, permissions::text AS permissions, hoist, mentionable, managed, self_assignable, description"
    };
}
pub(crate) use of_role;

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

const REMOVE: Query = Query { name: "remove a member", sql: "DELETE FROM guild_members WHERE guild_id = $1 AND user_id = $2 RETURNING 1" };

row! {
    struct Whose { owned: bool }
}

/// A statement of its own: what was given to them while we waited for them
/// can't be seen before.
const FORGET: Query = Query {
    name: "forget what a member was given",
    sql: "
WITH roles AS (DELETE FROM member_roles WHERE guild_id = $1 AND user_id = $2), overrides AS (
  DELETE FROM permission_overrides
  WHERE target_type = 'member' AND target_id = $2 AND channel_id IN (SELECT id FROM channels WHERE guild_id = $1)
)
SELECT owner_id = $2 AS owned FROM guilds WHERE id = $1",
};

/// Takes someone out of a server with everything they were given there, or
/// they would have it again if they came back. `false`: they weren't in it.
pub async fn remove(tx: &Connection, guild: Id, who: Id) -> Result<bool, Refusal> {
    let theirs = || [(&guild as _, Type::INT8), (&who as _, Type::INT8)];
    let was_in = tx.any(&REMOVE, theirs()).await?;
    // It may have been handed to them a moment ago, and a server has its
    // owner in it.
    let server: Option<Whose> = tx.one(&FORGET, theirs()).await?;
    if server.is_some_and(|s| s.owned) { Err(forbidden("Cannot act on the guild owner")) } else { Ok(was_in) }
}

/// Someone left, or was removed: out of its calls too.
pub async fn left(app: &Arc<App>, db: &Connection, guild: Id, who: Id) -> Result<(), Failed> {
    let out = take_out(app, db, guild, who).await;
    if let Ok(Some(seat)) = out {
        let whoever_sees_it = Audience::Channel { channel_id: seat.channel_id, guild_id: Some(guild), but_not: None };
        app.publish("VOICE_STATE_UPDATE", &whoever_sees_it, &has_left(seat));
    }
    // Whatever became of that.
    went(app, guild, who);
    out.map(|_| ())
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
/// gateways look again who sees what, and whoever can't see any more where they
/// are in a call has to leave it.
pub async fn rights_changed(app: &Arc<App>, guild: Id, whose: Option<Id>) {
    let of = match whose {
        Some(who) => json!({ "scope": "user", "guildId": guild, "userId": who }),
        None => json!({ "scope": "guild", "guildId": guild }),
    };
    app.publish("_zk.internal.viewability_invalidate", &Audience::Guild { guild_id: guild }, &of);
    // The change is made and announced, whatever becomes of this.
    if let Err(why) = leave_what_is_hidden(app, guild, whose).await {
        log!(Error, "taking people out of a hidden voice channel failed", guildId = guild, err = why.to_string());
    }
}
