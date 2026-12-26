//! Badges: one's own, and those of others who show them.

use crate::badges::{Badge, facts, for_others, shelf};
use crate::refusal::{not_found, too_often};
use crate::request::{Answer, Cx, ok};
use serde::Serialize;
use std::time::Duration;
use zk_core::db::{Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::row;

/// They are worked out anew for everyone who looks.
const LOOKS: Limit = Limit { name: "achievements", most: 60, within: Duration::from_secs(60) };

row! {
    struct Shown { public: bool }
}

const SHOWN: Query = Query { name: "are the badges shown", sql: "SELECT achievements_public AS public FROM users WHERE id = $1" };

#[derive(Serialize)]
struct Shelf {
    achievements: Vec<Badge>,
    public: bool,
}

pub async fn mine(cx: &Cx, me: Id) -> Answer {
    LOOKS.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    let shown: Option<Shown> = cx.db.one(&SHOWN, [(&me, Type::INT8)]).await?;
    let achievements = facts(cx, me, me).await?.as_ref().map(shelf).unwrap_or_default();
    ok(&Shelf { achievements, public: shown.is_some_and(|s| s.public) })
}

/// Whoever doesn't show them looks as if they had none.
pub async fn of(cx: &Cx, me: Id) -> Answer {
    let whom = cx.path_id("userId")?;
    LOOKS.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    let shown: Option<Shown> = cx.db.one(&SHOWN, [(&whom, Type::INT8)]).await?;
    let Shown { public } = shown.ok_or_else(|| not_found("User"))?;
    let facts = if public || whom == me { facts(cx, whom, me).await? } else { None };
    let all = facts.as_ref().map(shelf).unwrap_or_default();
    ok(&Shelf { achievements: if whom == me { all } else { for_others(all) }, public })
}
