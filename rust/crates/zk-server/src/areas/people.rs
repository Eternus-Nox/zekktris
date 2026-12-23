//! Whoever asks, and the people they know (apps/api/src/routes/users.ts).

use crate::people::people;
use crate::perks;
use crate::refusal::{not_found, unauthenticated};
use crate::request::{Answer, Cx, ok_with};
use crate::routes::{Route, routes};
use crate::signin::person;
use serde::Serialize;
use std::collections::BTreeMap;
use std::sync::Arc;
use tokio::try_join;
use zk_core::db::{Json, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

pub const ROUTES: &[Route] = routes![
    GET "/api/v1/users/@me" => person(me),
    GET "/api/v1/users/@me/voice-prefs" => person(voice_prefs),
    GET "/api/v1/users/@me/notification-settings" => person(notification_settings),
    GET "/api/v1/users/@me/relationships" => person(relationships),
    GET "/api/v1/users/@me/dm-nicknames" => person(nicknames),
    GET "/api/v1/users/:id" => person(show),
];

// ── Oneself ─────────────────────────────────────────────────────────────────

row! {
    /// With what is nobody else's business.
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Me {
        subscription_tier: Option<String>,
        subscription_expires_at: Option<Millis>,
        subscription_inherited: bool,
        subscription_titled: bool,
        subscription_source: Option<String>,
        id: Id,
        email: String,
        email_verified: bool,
        username: String,
        display_name: String,
        avatar_url: Option<String>,
        banner_url: Option<String>,
        bio: Option<String>,
        avatar_decoration: Option<String>,
        status: String,
        chosen_status: String,
        effective_status: String,
        custom_status: Option<String>,
        custom_status_emoji: Option<String>,
        custom_status_expires_at: Option<Millis>,
        is_admin: bool,
        is_moderator: bool,
        locale: String,
        guild_order: Option<Json>,
        guild_folders: Json,
        dm_read_receipts_enabled: bool,
        achievements_public: bool,
        notify_achievements: bool,
        notify_reactions: bool,
        allow_dms_from_server_members: bool,
        public_key: Option<String>,
        tag_label: Option<String>,
        tag_color: Option<String>,
        staff_color: Option<String>,
        staff_glow: bool,
        show_subscription_tier: bool,
        date_of_birth: Option<String>,
        can_change_dob: bool,
        created_at: Millis,
        updated_at: Millis,
    }
}

/// Older apps say `idle` for someone who is only away from the keyboard. That
/// isn't what they chose.
const ME: Query = Query {
    name: "me",
    sql: concat!(
        "
SELECT perks.tier AS subscription_tier, perks.expires_at AS subscription_expires_at, coalesce(perks.inherited, false) AS subscription_inherited,
  coalesce(perks.titled, false) AS subscription_titled, perks.source AS subscription_source,
  u.id, u.email, u.email_verified, u.username, u.display_name, u.avatar_url, u.banner_url, u.bio, u.avatar_decoration, u.chosen_status::text AS status,
  CASE WHEN u.chosen_status = 'idle' AND u.chosen_status_auto THEN 'online' ELSE u.chosen_status::text END AS chosen_status,
  u.status::text AS effective_status, u.custom_status, u.custom_status_emoji, u.custom_status_expires_at, u.is_admin, u.is_moderator, u.locale,
  u.guild_order, u.guild_folders, u.dm_read_receipts_enabled, u.achievements_public, u.notify_achievements, u.notify_reactions,
  u.allow_dms_from_server_members, u.public_key, u.tag_label, u.tag_color, u.staff_color, u.staff_glow, u.show_subscription_tier,
  to_char(u.date_of_birth, 'YYYY-MM-DD') AS date_of_birth, NOT u.dob_locked AS can_change_dob, u.created_at, u.updated_at
FROM users u ",
        perks!(),
        " WHERE u.id = $1 AND u.deleted_at IS NULL"
    ),
};

async fn me(cx: &Cx, me: Id) -> Answer {
    let found: Vec<Me> = cx.db.all(&ME, [(&me, Type::INT8)]).await?;
    ok_with("user", found.first().ok_or_else(|| unauthenticated("Account no longer exists"))?)
}

row! {
    struct VoicePrefs { voice_prefs: Json }
}

const VOICE_PREFS: Query = Query {
    name: "voice prefs",
    sql: "SELECT coalesce((SELECT voice_prefs FROM users WHERE id = $1 AND deleted_at IS NULL), '{}') AS voice_prefs",
};

async fn voice_prefs(cx: &Cx, me: Id) -> Answer {
    let found: Vec<VoicePrefs> = cx.db.all(&VOICE_PREFS, [(&me, Type::INT8)]).await?;
    ok_with("voicePrefs", &found.first().map(|f| &f.voice_prefs))
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct NotificationSetting { target_type: String, target_id: Id, level: String }
}

const NOTIFICATION_SETTINGS: Query = Query {
    name: "notification settings",
    sql: "
SELECT o.target_type::text AS target_type, o.target_id, o.level::text AS level
FROM notification_overrides o WHERE o.user_id = $1 ORDER BY o.target_type, o.target_id",
};

/// Where they want to hear more or less than usual.
async fn notification_settings(cx: &Cx, me: Id) -> Answer {
    let settings: Vec<NotificationSetting> = cx.db.all(&NOTIFICATION_SETTINGS, [(&me, Type::INT8)]).await?;
    ok_with("overrides", &settings)
}

// ── Others ──────────────────────────────────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Reach { can_message: bool, subscription_tier: Option<String> }
}

/// Whether one may write to them: not across a block, always among friends,
/// otherwise if they are open to people from the same server.
const REACH: Query = Query {
    name: "reach",
    sql: concat!(
        "
SELECT u.id = $2 OR (
    NOT EXISTS (SELECT 1 FROM relationships WHERE type = 'blocked' AND (user_id, target_id) IN ((u.id, $2), ($2, u.id)))
    AND (
      EXISTS (SELECT 1 FROM relationships WHERE type = 'friend' AND user_id = $2 AND target_id = u.id)
      OR u.allow_dms_from_server_members
        AND EXISTS (SELECT 1 FROM guild_members mine JOIN guild_members theirs USING (guild_id) WHERE mine.user_id = $2 AND theirs.user_id = u.id)
    )
  ) AS can_message,
  CASE WHEN perks.titled AND (u.show_subscription_tier OR u.id = $2) THEN perks.tier END AS subscription_tier
FROM users u ",
        perks!(),
        " WHERE u.id = $1 AND u.deleted_at IS NULL"
    ),
};

async fn show(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    struct Found {
        #[serde(flatten)]
        user: Arc<crate::people::PublicUser>,
        #[serde(flatten)]
        reach: Reach,
    }
    let id = cx.path_id("id")?;
    let db = cx.db.connection().await?;
    let alone = [id];
    let (reach, mut people) = try_join!(db.one(&REACH, [(&id, Type::INT8), (&me, Type::INT8)]), people(&db, &alone))?;
    let found = reach.zip(people.remove(&id)).map(|(reach, user)| Found { user, reach });
    ok_with("user", &found.ok_or_else(|| not_found("User"))?)
}

row! {
    struct Tie { kind: String, since: Millis }
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Acquaintance {
        id: Id,
        username: String,
        display_name: String,
        avatar_url: Option<String>,
        status: String,
        custom_status: Option<String>,
        last_seen_at: Option<Millis>,
    }
}

/// Friends, those who might become some, and those who were blocked. Only a
/// friend is told when someone was last there, and nobody that they are
/// invisible.
const RELATIONSHIPS: Query = Query {
    name: "relationships",
    sql: "
SELECT r.type::text AS kind, r.created_at AS since, u.id, u.username, u.display_name, u.avatar_url,
  CASE WHEN u.status = 'invisible' THEN 'offline' ELSE u.status::text END AS status,
  CASE WHEN u.status <> 'invisible' THEN u.custom_status END AS custom_status,
  CASE WHEN r.type = 'friend' THEN u.last_seen_at END AS last_seen_at
FROM relationships r JOIN users u ON u.id = r.target_id
WHERE r.user_id = $1 AND u.deleted_at IS NULL ORDER BY r.created_at DESC, r.target_id",
};

async fn relationships(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Relationship {
        r#type: String,
        created_at: Millis,
        user: Acquaintance,
    }
    let found: Vec<(Tie, Acquaintance)> = cx.db.all(&RELATIONSHIPS, [(&me, Type::INT8)]).await?;
    let relationship = |(tie, user): (Tie, Acquaintance)| Relationship { r#type: tie.kind, created_at: tie.since, user };
    ok_with("relationships", &found.into_iter().map(relationship).collect::<Vec<_>>())
}

row! {
    struct Nickname { target_id: Id, nickname: String }
}

const NICKNAMES: Query = Query { name: "nicknames", sql: "SELECT target_id, nickname FROM dm_nicknames WHERE owner_id = $1" };

/// What they call others. Nobody else sees that.
async fn nicknames(cx: &Cx, me: Id) -> Answer {
    let found: Vec<Nickname> = cx.db.all(&NICKNAMES, [(&me, Type::INT8)]).await?;
    ok_with("nicknames", &found.into_iter().map(|n| (n.target_id, n.nickname)).collect::<BTreeMap<_, _>>())
}
