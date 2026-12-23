//! People, as others see them.

use crate::lists::unless_none;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::Arc;
use zk_core::db::{Connection, Db, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    #[derive(Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct PublicUser {
        pub id: Id,
        username: String,
        display_name: String,
        avatar_url: Option<String>,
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

row! {
    struct Name { name: String }
}

const NAME: Query = Query { name: "what someone is called", sql: "SELECT display_name AS name FROM users WHERE id = $1" };

/// For a notification, which had better come without a name than not at all.
pub async fn name_of(db: &Db, who: Id) -> String {
    let found: Result<Option<Name>, Failed> = db.one(&NAME, [(&who, Type::INT8)]).await;
    found.ok().flatten().map_or("Someone".into(), |n| n.name)
}
