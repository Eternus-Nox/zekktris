//! People and servers that a guardian keeps away from their child.

use crate::areas::people::friends::{block_for, unblock_for};
use crate::guardians::{must_watch_over, tell_child};
use crate::request::{Answer, Cx, just_ok};
use zk_core::db::{Query, Type};
use zk_core::id::Id;

/// As if the child had done it. It is in the child's own list, too.
pub async fn block(cx: &Cx, me: Id) -> Answer {
    let child = cx.path_id("childId")?;
    let mut body = cx.body().await?;
    let other = body.id("userId");
    body.done()?;
    must_watch_over(&cx.db.connection().await?, me, child).await?;
    block_for(cx, child, other).await
}

pub async fn unblock(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (child, other) = (path.id("childId"), path.id("userId"));
    path.done()?;
    must_watch_over(&cx.db.connection().await?, me, child).await?;
    unblock_for(cx, child, other).await
}

const KEEP_OUT: Query =
    Query { name: "keep a child out of a server", sql: "INSERT INTO child_blocked_guilds (child_id, guild_id) VALUES ($1, $2) ON CONFLICT DO NOTHING" };

/// They can't join it any more. One that they are in already they stay in.
pub async fn keep_out(cx: &Cx, me: Id) -> Answer {
    let child = cx.path_id("childId")?;
    let mut body = cx.body().await?;
    let server = body.id("guildId");
    body.done()?;
    set(cx, me, child, server, &KEEP_OUT).await
}

const LET_IN: Query = Query { name: "let a child into a server again", sql: "DELETE FROM child_blocked_guilds WHERE child_id = $1 AND guild_id = $2" };

pub async fn let_in(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (child, server) = (path.id("childId"), path.id("guildId"));
    path.done()?;
    set(cx, me, child, server, &LET_IN).await
}

async fn set(cx: &Cx, me: Id, child: Id, server: Id, change: &Query) -> Answer {
    must_watch_over(&cx.db.connection().await?, me, child).await?;
    cx.db.run(change, [(&child, Type::INT8), (&server, Type::INT8)]).await?;
    tell_child(cx, child).await;
    just_ok()
}
