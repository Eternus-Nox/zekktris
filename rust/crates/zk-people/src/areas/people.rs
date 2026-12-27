//! Whoever asks, and the people they know (apps/api/src/routes/users.ts).

mod badges;
mod devices;
pub mod friends;
mod nicknames;
mod pictures;
mod profile;
mod settings;

use crate::myself::{Me, Perks, WithPerks};
use crate::people::people;
use crate::refusal::{not_found, unauthenticated};
use crate::request::{Answer, Cx, ok_with};
use crate::routes::{Route, routes};
use crate::signin::{anyone, person, sign_in};
use crate::{of_me, of_perks, open_to, perks};
use serde::Serialize;
use std::sync::Arc;
use tokio::try_join;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

pub const ROUTES: &[Route] = routes![
    GET "/api/v1/users/@me" => person(me),
    PATCH "/api/v1/users/@me" => person(profile::change),
    POST "/api/v1/users/@me/avatar" => person(pictures::avatar),
    POST "/api/v1/users/@me/banner" => person(pictures::banner),
    GET "/api/v1/users/@me/voice-prefs" => person(settings::voice_prefs),
    PATCH "/api/v1/users/@me/voice-prefs" => person(settings::set_voice_prefs),
    GET "/api/v1/users/@me/notification-settings" => person(settings::notifications),
    PUT "/api/v1/users/@me/notification-settings" => person(settings::set_notifications),
    PATCH "/api/v1/users/@me/guild-order" => person(settings::order_servers),
    PATCH "/api/v1/users/@me/guild-folders" => person(settings::sort_into_folders),
    GET "/api/v1/users/@me/relationships" => person(relationships),
    POST "/api/v1/users/@me/relationships/friends" => person(friends::ask),
    PUT "/api/v1/users/@me/relationships/friends/:targetId/accept" => person(friends::accept),
    DELETE "/api/v1/users/@me/relationships/friends/:targetId" => person(friends::remove),
    POST "/api/v1/users/@me/relationships/blocks" => person(friends::block),
    DELETE "/api/v1/users/@me/relationships/blocks/:targetId" => person(friends::unblock),
    GET "/api/v1/users/@me/dm-nicknames" => person(nicknames::all),
    PUT "/api/v1/users/@me/dm-nicknames/:targetId" => person(nicknames::give),
    DELETE "/api/v1/users/@me/dm-nicknames/:targetId" => person(nicknames::take_back),
    GET "/api/v1/users/push/public-key" => anyone(devices::public_key),
    GET "/api/v1/users/@me/push-subscriptions" => person(devices::browsers),
    POST "/api/v1/users/@me/push-subscriptions" => sign_in(devices::add_browser),
    DELETE "/api/v1/users/@me/push-subscriptions/:id" => person(devices::remove_browser),
    GET "/api/v1/users/@me/device-tokens" => person(devices::phones),
    POST "/api/v1/users/@me/device-tokens" => sign_in(devices::add_phone),
    DELETE "/api/v1/users/@me/device-tokens/*token" => person(devices::remove_phone),
    GET "/api/v1/users/@me/achievements" => person(badges::mine),
    GET "/api/v1/users/:userId/achievements" => person(badges::of),
    GET "/api/v1/users/:id" => person(show),
];

// ── Oneself ─────────────────────────────────────────────────────────────────

const ME: Query = Query {
    name: "me",
    sql: concat!("SELECT ", of_perks!(), ", ", of_me!(), " FROM users u ", perks!(), " WHERE u.id = $1 AND u.deleted_at IS NULL"),
};

async fn me(cx: &Cx, me: Id) -> Answer {
    let found: Vec<(Perks, Me)> = cx.db.all(&ME, [(&me, Type::INT8)]).await?;
    let found = found.into_iter().next().map(|(perks, me)| WithPerks { perks, me });
    ok_with("user", &found.ok_or_else(|| unauthenticated("Account no longer exists"))?)
}

// ── Others ──────────────────────────────────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Reach { can_message: bool, subscription_tier: Option<String> }
}

const REACH: Query = Query {
    name: "reach",
    sql: concat!(
        "
SELECT u.id = $2 OR ",
        open_to!("$2"),
        " AS can_message,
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
  CASE WHEN u.status NOT IN ('offline', 'invisible') THEN u.custom_status END AS custom_status,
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
