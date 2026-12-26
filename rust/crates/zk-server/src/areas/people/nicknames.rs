//! What people call each other, for themselves alone. Nobody else sees that.

use crate::names::name_or_none;
use crate::refusal::{bad_request, not_found};
use crate::request::{Answer, Cx, just_ok, ok_with};
use crate::words::must_be_decent;
use std::collections::BTreeMap;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    struct Nickname { target_id: Id, nickname: String }
}

const NICKNAMES: Query = Query { name: "nicknames", sql: "SELECT target_id, nickname FROM dm_nicknames WHERE owner_id = $1" };

pub async fn all(cx: &Cx, me: Id) -> Answer {
    let found: Vec<Nickname> = cx.db.all(&NICKNAMES, [(&me, Type::INT8)]).await?;
    ok_with("nicknames", &found.into_iter().map(|n| (n.target_id, n.nickname)).collect::<BTreeMap<_, _>>())
}

const GIVE: Query = Query {
    name: "give a nickname",
    sql: "
INSERT INTO dm_nicknames (owner_id, target_id, nickname, updated_at) SELECT $1, id, $3, $4 FROM users WHERE id = $2
ON CONFLICT (owner_id, target_id) DO UPDATE SET nickname = excluded.nickname, updated_at = excluded.updated_at
RETURNING 1",
};

pub async fn give(cx: &Cx, me: Id) -> Answer {
    let target = cx.path_id("targetId")?;
    let mut body = cx.body().await?;
    let nickname = body.must("nickname", name_or_none("Nickname", 32));
    body.done()?;
    if target == me {
        return Err(bad_request("You can’t nickname yourself."));
    }
    if nickname.is_empty() {
        return Err(bad_request("Enter a nickname, or remove it to clear."));
    }
    let db = cx.db.connection().await?;
    must_be_decent(&db, &nickname, "That nickname contains a word that isn’t allowed.").await?;
    let given = [(&me as _, Type::INT8), (&target as _, Type::INT8), (&nickname as _, Type::TEXT), (&Millis::now() as _, Type::TIMESTAMPTZ)];
    if !db.any(&GIVE, given).await? {
        return Err(not_found("User"));
    }
    ok_with("nickname", &nickname)
}

const TAKE_BACK: Query = Query { name: "take a nickname back", sql: "DELETE FROM dm_nicknames WHERE owner_id = $1 AND target_id = $2" };

pub async fn take_back(cx: &Cx, me: Id) -> Answer {
    let target = cx.path_id("targetId")?;
    cx.db.run(&TAKE_BACK, [(&me, Type::INT8), (&target, Type::INT8)]).await?;
    just_ok()
}
