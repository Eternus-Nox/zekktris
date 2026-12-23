//! How far someone has read.

use crate::lists::distinct;
use crate::receipts;
use crate::refusal::{bad_request, not_found};
use crate::request::{Answer, Cx, ok_with};
use crate::rights::{seen, view, views};
use serde::Serialize;
use zk_core::bus::Audience;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ReadState { channel_id: Id, last_message_id: Option<Id>, mention_count: i32 }
}

row! {
    struct Server { guild_id: Option<Id> }
}

const READ_STATES: Query = Query {
    name: "read states",
    sql: "
SELECT c.guild_id, r.channel_id, r.last_message_id, r.mention_count
FROM read_states r JOIN channels c ON c.id = r.channel_id WHERE r.user_id = $1 ORDER BY r.channel_id",
};

/// Whoever joins a server gets one for each channel in it. Of those they can't
/// see they aren't told.
pub async fn read_states(cx: &Cx, me: Id) -> Answer {
    let db = cx.db.connection().await?;
    let states: Vec<(Server, ReadState)> = db.all(&READ_STATES, [(&me, Type::INT8)]).await?;
    let views = views(&db, &distinct(states.iter().map(|(server, _)| server.guild_id)), me, None).await?;
    let sees = |server: &Server, channel: Id| server.guild_id.is_none_or(|guild| views.get(&guild).is_some_and(|v| v.channels.contains(&channel)));
    ok_with("readStates", &states.iter().filter(|(server, state)| sees(server, state.channel_id)).map(|(_, state)| state).collect::<Vec<_>>())
}

impl ReadState {
    /// To all of their devices.
    pub fn tell(&self, cx: &Cx, me: Id) {
        cx.publish("CHANNEL_ACK", &Audience::User { user_id: me }, self);
    }
}

/// Never back to an older message. The badge goes only if the mark moves on:
/// what it counts would still be unread.
///
/// A deleted message will do. An app says what it has just shown, and which of
/// two ids is greater is all that counts.
const READ: Query = Query {
    name: "read up to",
    sql: "
INSERT INTO read_states AS mark (user_id, channel_id, last_message_id, mention_count)
SELECT $1, $2, id, 0 FROM messages WHERE id = $3 AND channel_id = $2
ON CONFLICT (user_id, channel_id) DO UPDATE SET
  last_message_id = greatest(mark.last_message_id, excluded.last_message_id),
  mention_count = CASE WHEN mark.last_message_id >= excluded.last_message_id THEN mark.mention_count ELSE 0 END,
  updated_at = $4
RETURNING channel_id, last_message_id, mention_count",
};

const ANYWHERE: Query = Query { name: "message anywhere", sql: "SELECT 1 FROM messages WHERE id = $1" };

pub async fn read(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (channel, message) = (path.id("channelId"), path.id("messageId"));
    path.done()?;

    let db = cx.db.connection().await?;
    let place = seen(&db, channel, me).await?;
    let asked = [(&me as _, Type::INT8), (&channel as _, Type::INT8), (&message as _, Type::INT8), (&Millis::now() as _, Type::TIMESTAMPTZ)];
    let Some(state): Option<ReadState> = db.one(&READ, asked).await? else {
        let elsewhere = db.any(&ANYWHERE, [(&message, Type::INT8)]).await?;
        return Err(if elsewhere { bad_request("Message does not belong to this channel") } else { not_found("Message") });
    };
    state.tell(cx, me);
    // Before the answer: whoever loads the messages next sees it on them.
    receipts::start_timers(cx, &db, &place, message, me).await;
    if place.kind == "dm" {
        cx.tasks.run(receipts::viewed_up_to(cx.app(), channel, message, me));
    }
    ok_with("readState", &state)
}

const READ_ALL: Query = Query {
    name: "read all",
    sql: "
INSERT INTO read_states AS mark (user_id, channel_id, last_message_id, mention_count)
SELECT $1, id, last_message_id, 0 FROM channels WHERE id = ANY($2) AND last_message_id IS NOT NULL ORDER BY id
ON CONFLICT (user_id, channel_id) DO UPDATE SET
  last_message_id = greatest(mark.last_message_id, excluded.last_message_id), mention_count = 0, updated_at = $3
RETURNING channel_id, last_message_id, mention_count",
};

/// Every channel of a server that they see.
pub async fn read_server(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let db = cx.db.connection().await?;
    let seen: Vec<Id> = view(&db, guild, me, None).await?.map(|v| v.channels.into_iter().collect()).unwrap_or_default();
    let read: Vec<ReadState> = db.all(&READ_ALL, [(&me, Type::INT8), (&seen, Type::INT8_ARRAY), (&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    for state in &read {
        state.tell(cx, me);
    }
    ok_with("readStates", &read)
}
