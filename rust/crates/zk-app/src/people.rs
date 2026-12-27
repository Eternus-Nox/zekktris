//! People, as others see them.

use crate::app::App;
use crate::lists::unless_none;
use crate::refusal::{Refusal, not_found};
use serde::Serialize;
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::try_join;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

/// Whether an account in `users` may do anything at all: neither gone nor
/// banned, which can be for a while only.
#[macro_export]
macro_rules! active {
    ($who:literal) => {
        concat!("(", $who, ".deleted_at IS NULL AND (", $who, ".banned_at IS NULL OR coalesce(", $who, ".banned_until <= now(), false)))")
    };
}

row! {
    #[derive(Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct PublicUser {
        pub id: Id,
        username: String,
        pub display_name: String,
        pub avatar_url: Option<String>,
        banner_url: Option<String>,
        bio: Option<String>,
        avatar_decoration: Option<String>,
        status: String,
        custom_status: Option<String>,
        custom_status_emoji: Option<String>,
        custom_status_expires_at: Option<Millis>,
        public_key: Option<String>,
        created_at: Millis,
        is_bot: bool,
        tag_label: Option<String>,
        tag_color: Option<String>,
        #[serde(skip_serializing_if = "is_false")]
        is_admin: bool,
        #[serde(skip_serializing_if = "is_false")]
        is_moderator: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        staff_color: Option<String>,
        #[serde(skip_serializing_if = "is_false")]
        staff_glow: bool,
    }
}

#[cfg(test)]
impl PublicUser {
    /// Somebody who says nothing else about themselves.
    pub fn for_tests(id: Id, name: &str, avatar: Option<&str>) -> PublicUser {
        PublicUser {
            id,
            username: String::new(),
            display_name: name.into(),
            avatar_url: avatar.map(Into::into),
            banner_url: None,
            bio: None,
            avatar_decoration: None,
            status: "offline".into(),
            custom_status: None,
            custom_status_emoji: None,
            custom_status_expires_at: None,
            public_key: None,
            created_at: Millis(0),
            is_bot: false,
            tag_label: None,
            tag_color: None,
            is_admin: false,
            is_moderator: false,
            staff_color: None,
            staff_glow: false,
        }
    }
}

pub fn is_false(b: &bool) -> bool {
    !b
}

/// Nobody is told that someone is invisible: they look offline, and say
/// nothing, like everyone who is offline. Only staff have a colour of their own.
const PEOPLE: Query = Query {
    name: "people",
    sql: "
SELECT id, username, display_name, avatar_url, banner_url, bio, avatar_decoration,
  CASE WHEN away THEN 'offline' ELSE status::text END AS status,
  CASE WHEN NOT away THEN custom_status END AS custom_status,
  CASE WHEN NOT away THEN custom_status_emoji END AS custom_status_emoji,
  CASE WHEN NOT away THEN custom_status_expires_at END AS custom_status_expires_at,
  public_key, created_at, is_bot, tag_label, tag_color, is_admin, is_moderator,
  CASE WHEN colored THEN staff_color END AS staff_color,
  colored AND staff_glow AS staff_glow
FROM users
CROSS JOIN LATERAL (SELECT status IN ('offline', 'invisible') AS away, (is_admin OR is_moderator) AND coalesce(staff_color, '') <> '' AS colored) x
WHERE id = ANY($1)",
};

/// The perks someone `u` of `users` has: their own, or the best that a guardian
/// passes on to them (apps/api/src/services/subscriptions.ts). In one list of
/// owners, because for an OR Postgres reads the subscriptions of everybody.
#[macro_export]
macro_rules! perks {
    () => {
        concat!(
            "LEFT JOIN LATERAL (
  SELECT tier, expires_at, user_id <> u.id AS inherited, source <> 'founder' AS titled, source FROM subscriptions
  WHERE (expires_at IS NULL OR expires_at > now())
    AND user_id = ANY(u.id || ARRAY(SELECT parent_id FROM parent_child_links WHERE child_id = u.id AND status = 'active' AND ",
            $crate::grown_up!("u"),
            " IS NOT TRUE))
  ORDER BY inherited, array_position(ARRAY['legend', 'guardian', 'scout'], tier), user_id LIMIT 1
) perks ON true"
        )
    };
}

/// Deleted ones too: they are called that in the database already.
pub async fn people(db: &Connection, ids: &[Id]) -> Result<HashMap<Id, Arc<PublicUser>>, Failed> {
    let found: Vec<PublicUser> = unless_none(ids, db.all(&PEOPLE, [(&ids, Type::INT8_ARRAY)])).await?;
    Ok(found.into_iter().map(|p| (p.id, Arc::new(p))).collect())
}

const PERSON: Query = Query { name: "is there such a person", sql: "SELECT 1 FROM users WHERE id = $1" };

pub async fn must_exist(db: &Connection, who: Id) -> Result<(), Refusal> {
    if db.any(&PERSON, [(&who, Type::INT8)]).await? { Ok(()) } else { Err(not_found("User")) }
}

const STILL_THERE: Query = Query {
    name: "whether accounts are still there",
    sql: "SELECT 1 FROM users WHERE id = ANY($1) AND deleted_at IS NULL HAVING count(*) = (SELECT count(DISTINCT id) FROM unnest($1) id)",
};

/// For whoever has just written a row that names these people. Such a row waits
/// for the deletion of an account, and would then stay with someone who is
/// gone. Not before that: the deletion takes the account after the rows that
/// others change (apps/api/src/services/purge.ts).
pub async fn must_still_be_there(tx: &Connection, who: &[Id]) -> Result<(), Refusal> {
    if tx.any(&STILL_THERE, [(&who, Type::INT8_ARRAY)]).await? { Ok(()) } else { Err(not_found("User")) }
}

row! {
    struct Around { guild_ids: Vec<Id>, user_ids: Vec<Id> }
}

const AROUND: Query = Query {
    name: "who sees a profile",
    sql: "
SELECT ARRAY(SELECT guild_id FROM guild_members WHERE user_id = $1 ORDER BY 1) AS guild_ids,
  $1 || ARRAY(
    SELECT theirs.user_id FROM dm_recipients mine JOIN dm_recipients theirs ON theirs.channel_id = mine.channel_id AND theirs.user_id <> $1
    WHERE mine.user_id = $1
    UNION SELECT target_id FROM relationships WHERE user_id = $1 AND type = 'friend' ORDER BY 1
  ) AS user_ids",
};

/// Tells everyone who may have someone's profile on their screen: their other
/// devices, their servers, whoever they have a DM with, and their friends.
pub async fn profile_changed(app: &App, db: &Connection, who: Id) -> Result<(), Failed> {
    let alone = [who];
    let (around, mut people) = try_join!(db.one(&AROUND, [(&who, Type::INT8)]), people(db, &alone))?;
    if let (Some(Around { guild_ids, user_ids }), Some(user)) = (around, people.remove(&who)) {
        let now = json!({ "user": {
            "id": user.id,
            "username": user.username,
            "display_name": user.display_name,
            "avatar_url": user.avatar_url,
            "banner_url": user.banner_url,
            "bio": user.bio,
            "custom_status": user.custom_status,
            "custom_status_emoji": user.custom_status_emoji,
            "custom_status_expires_at": user.custom_status_expires_at,
            "status": user.status,
        } });
        app.publish("USER_UPDATE", &Audience::MultiUser { guild_ids, user_ids }, &now);
    }
    Ok(())
}

row! {
    struct Name { name: String }
}

const NAME: Query =
    Query { name: "what someone is called", sql: "SELECT coalesce(nullif(display_name, ''), username) AS name FROM users WHERE id = $1" };

/// To be said of them in a text.
pub async fn name_of(db: &Connection, who: Id) -> Result<String, Failed> {
    let found: Option<Name> = db.one(&NAME, [(&who, Type::INT8)]).await?;
    Ok(found.map_or("Someone".into(), |n| n.name))
}
