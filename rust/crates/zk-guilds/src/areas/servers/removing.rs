//! The owner deletes a server.

use super::changes::{HOLD, must_be_theirs};
use crate::for_staff::Event;
use crate::refusal::Refusal;
use crate::removing::server::{Closed, close, finish};
use crate::request::{Answer, Cx, just_ok};
use zk_core::db::{Failed, Type, despite_deadlocks};
use zk_core::id::Id;

pub async fn remove(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let closed = despite_deadlocks(|| close_theirs(cx, guild, me)).await??;
    finish(&cx.app(), closed).await;
    just_ok()
}

async fn close_theirs(cx: &Cx, guild: Id, me: Id) -> Result<Result<Closed, Refusal>, Failed> {
    let tx = cx.db.begin().await?;
    let server = match must_be_theirs(tx.one(&HOLD, [(&guild, Type::INT8)]).await?, me, "Only the owner can delete a guild") {
        Ok(server) => server,
        Err(refusal) => return Ok(Err(refusal)),
    };
    let detail = format!("Server \"{}\" ({guild}) deleted by its owner", server.name);
    Event { kind: "guild_self_delete", by: Some(me), guild: Some(guild), detail: &detail, ..Event::default() }.note(cx, &tx).await?;
    let closed = close(&tx, guild, &server.name).await?;
    tx.commit().await?;
    Ok(Ok(closed))
}
