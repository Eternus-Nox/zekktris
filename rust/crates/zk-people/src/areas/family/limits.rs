//! What a guardian lets a child do.

use crate::family::{Limits, limits};
use crate::guardians::{kept_out_of, must_watch_over, tell_child};
use crate::refusal::{Refusal, forbidden};
use crate::request::{Answer, Cx, ok, ok_with};
use crate::rules::{flag, one_of};
use serde::Serialize;
use tokio::try_join;
use zk_core::db::{Connection, Millis, Query, Type};
use zk_core::id::Id;

/// `None` only if the link has ended this moment.
async fn of(db: &Connection, child: Id) -> Result<Limits, Refusal> {
    limits(db, &[child]).await?.remove(&child).ok_or_else(|| forbidden("You do not supervise this account"))
}

pub async fn show(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Shown {
        restrictions: Limits,
        blocked_guild_ids: Vec<Id>,
    }
    let child = cx.path_id("childId")?;
    let db = cx.db.connection().await?;
    must_watch_over(&db, me, child).await?;
    let (restrictions, blocked_guild_ids) = try_join!(of(&db, child), async { Ok(kept_out_of(&db, child).await?) })?;
    ok(&Shown { restrictions, blocked_guild_ids })
}

/// What wasn't sent stays as it is.
const CHANGE: Query = Query {
    name: "change a child's limits",
    sql: "
INSERT INTO child_restrictions AS l (child_id, can_add_friends, can_remove_friends, allow_voice, allow_video, allow_stream, allow_create_guild, allow_join_guilds, allow_messaging, filter_profanity, dm_policy)
VALUES ($1, coalesce($2, true), coalesce($3, true), coalesce($4, true), coalesce($5, true), coalesce($6, true), coalesce($7, true), coalesce($8, true), coalesce($9, true), coalesce($10, true), coalesce($11, 'friends'))
ON CONFLICT (child_id) DO UPDATE SET can_add_friends = coalesce($2, l.can_add_friends), can_remove_friends = coalesce($3, l.can_remove_friends),
  allow_voice = coalesce($4, l.allow_voice), allow_video = coalesce($5, l.allow_video), allow_stream = coalesce($6, l.allow_stream),
  allow_create_guild = coalesce($7, l.allow_create_guild), allow_join_guilds = coalesce($8, l.allow_join_guilds), allow_messaging = coalesce($9, l.allow_messaging),
  filter_profanity = coalesce($10, l.filter_profanity), dm_policy = coalesce($11, l.dm_policy), updated_at = $12",
};

pub async fn change(cx: &Cx, me: Id) -> Answer {
    let child = cx.path_id("childId")?;
    let mut body = cx.body().await?;
    let [add_friends, remove_friends, voice, video, stream, create_servers, join_servers, write] =
        ["canAddFriends", "canRemoveFriends", "allowVoice", "allowVideo", "allowStream", "allowCreateGuild", "allowJoinGuilds", "allowMessaging"].map(|name| body.maybe(name, flag));
    let dms = body.maybe("dmPolicy", one_of(&["none", "friends", "all"]));
    let mask_swearing = body.maybe("filterProfanity", flag);
    body.done()?;
    let db = cx.db.connection().await?;
    must_watch_over(&db, me, child).await?;
    let [add_friends, remove_friends, voice, video, stream, create_servers, join_servers, write, mask_swearing] =
        [&add_friends, &remove_friends, &voice, &video, &stream, &create_servers, &join_servers, &write, &mask_swearing].map(|flag| (flag as _, Type::BOOL));
    let (child_id, dms, now) = ((&child as _, Type::INT8), (&dms as _, Type::TEXT), (&Millis::now() as _, Type::TIMESTAMPTZ));
    cx.db.run(&CHANGE, [child_id, add_friends, remove_friends, voice, video, stream, create_servers, join_servers, write, mask_swearing, dms, now]).await?;
    tell_child(cx, child).await;
    ok_with("restrictions", &of(&db, child).await?)
}
