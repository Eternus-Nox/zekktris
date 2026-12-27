//! One's own picture and banner.

use super::{Me, of_me};
use crate::changes::Changes;
use crate::files;
use crate::people::profile_changed;
use crate::refusal::not_found;
use crate::request::{Answer, Cx, ok_with};
use crate::spots::{AVATAR, BANNER, Spot};
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

pub async fn avatar(cx: &Cx, me: Id) -> Answer {
    show(cx, me, &AVATAR, "Avatar", "avatarUrl").await
}

pub async fn banner(cx: &Cx, me: Id) -> Answer {
    show(cx, me, &BANNER, "Banner", "bannerUrl").await
}

row! {
    pub struct Before { pub avatar_url: Option<String>, pub banner_url: Option<String> }
}

pub const BEFORE: Query = Query {
    name: "pictures of a person",
    sql: "SELECT avatar_url, banner_url FROM users WHERE id = $1 AND deleted_at IS NULL FOR NO KEY UPDATE",
};
const SHOW: Query = Query {
    name: "show other pictures",
    sql: concat!(
        "
UPDATE users u SET (avatar_url, banner_url, updated_at) = (SELECT avatar_url, banner_url, updated_at FROM jsonb_populate_record(u, $2))
WHERE id = $1 RETURNING ",
        of_me!()
    ),
};

async fn show(cx: &Cx, me: Id, spot: &Spot, what: &str, field: &str) -> Answer {
    let picture = cx.spot_picture(me, spot, what).await?;
    let mut changes = Changes::default();
    changes.set(field, Some(&picture.address));
    changes.set("updatedAt", Some(Millis::now()));

    let tx = cx.db.begin().await?;
    let before: Before = tx.one(&BEFORE, [(&me, Type::INT8)]).await?.ok_or_else(|| not_found("User"))?;
    let now: Option<Me> = tx.one(&SHOW, [(&me, Type::INT8), (&changes.columns(), Type::JSONB)]).await?;
    picture.stays();
    tx.commit().await?;

    files::replaced(&cx.app(), &changes, [("avatarUrl", before.avatar_url), ("bannerUrl", before.banner_url)]);
    profile_changed(cx, &cx.db.connection().await?, me).await?;
    ok_with("user", &now)
}
