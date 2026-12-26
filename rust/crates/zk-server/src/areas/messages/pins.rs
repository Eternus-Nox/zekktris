//! Pinned messages.

use crate::messages::{Stored, messages};
use crate::refusal::{Refusal, forbidden, not_found};
use crate::request::{Answer, Cx, just_ok, ok_with};
use crate::rights::{MANAGE_MESSAGES, READ_MESSAGE_HISTORY, seen};
use crate::{stored_messages, there};
use serde::Serialize;
use zk_core::db::{Connection, Millis, Query, Type};
use zk_core::id::Id;

const PINNED: Query = Query {
    name: "pinned messages",
    sql: stored_messages!(
        concat!("SELECT * FROM messages WHERE channel_id = $1 AND pinned AND ", there!("messages"), " ORDER BY id DESC LIMIT 50"),
        "m.id DESC"
    ),
};

pub async fn pins(cx: &Cx, me: Id) -> Answer {
    let channel = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    let may_read = seen(&db, channel, me).await?.rights.may(READ_MESSAGE_HISTORY);
    let rows = if may_read { db.all(&PINNED, [(&channel, Type::INT8)]).await? } else { Vec::new() };
    ok_with("messages", &messages(cx, &db, rows, me).await?)
}

pub async fn pin(cx: &Cx, me: Id) -> Answer {
    let db = cx.db.connection().await?;
    let pinned = set_pinned(cx, &db, me, true).await?;
    ok_with("message", &messages(cx, &db, vec![pinned], me).await?.first())
}

pub async fn unpin(cx: &Cx, me: Id) -> Answer {
    let db = cx.db.connection().await?;
    set_pinned(cx, &db, me, false).await?;
    just_ok()
}

const SET_PINNED: Query = Query {
    name: "pin a message",
    sql: stored_messages!(concat!("UPDATE messages SET pinned = $3 WHERE channel_id = $1 AND id = $2 AND ", there!("messages"), " RETURNING *"), "m.id"),
};

async fn set_pinned(cx: &Cx, db: &Connection, me: Id, pinned: bool) -> Result<Stored, Refusal> {
    #[derive(Serialize)]
    struct PinsUpdate {
        channel_id: Id,
        guild_id: Option<Id>,
        last_pin_timestamp: Millis,
    }
    let mut path = cx.path();
    let (channel, message) = (path.id("channelId"), path.id("messageId"));
    path.done()?;

    let place = seen(db, channel, me).await?;
    if place.is_dm() {
        return Err(forbidden("Cannot pin messages in a DM"));
    }
    place.rights.must(MANAGE_MESSAGES)?;
    let stored: Option<Stored> = db.one(&SET_PINNED, [(&channel, Type::INT8), (&message, Type::INT8), (&pinned, Type::BOOL)]).await?;
    let stored = stored.ok_or_else(|| not_found("Message"))?;
    // What goes out to everyone has nobody's own reactions and votes marked.
    let for_all = messages(cx, db, vec![stored.clone()], Id(0)).await?;
    cx.publish("MESSAGE_UPDATE", &place.audience(), &for_all.first());
    cx.publish("CHANNEL_PINS_UPDATE", &place.audience(), &PinsUpdate { channel_id: channel, guild_id: place.guild_id, last_pin_timestamp: Millis::now() });
    Ok(stored)
}
