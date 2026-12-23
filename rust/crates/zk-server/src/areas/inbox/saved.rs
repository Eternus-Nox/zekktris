//! Messages that someone has saved, for themselves alone.

use crate::lists::distinct;
use crate::messages::{Message, Stored, messages};
use crate::refusal::not_found;
use crate::request::{Answer, Cx, just_ok, ok, ok_with};
use crate::rights::{READ_MESSAGE_HISTORY, place, places};
use crate::rules::text_as;
use crate::{stored_messages, there};
use serde::Serialize;
use std::collections::HashMap;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::{js, row, time};

row! {
    struct Kept { saved_at: Millis }
}

/// Put in order first, so that it looks up a page of messages, not all they kept.
const SAVED: Query = Query {
    name: "saved messages",
    sql: stored_messages!(
        concat!(
            "SELECT messages.*, s.saved_at
  FROM (SELECT message_id, date_trunc('milliseconds', saved_at) AS saved_at FROM saved_messages WHERE user_id = $1 ORDER BY 2 DESC, 1 DESC) s
  JOIN messages ON messages.id = s.message_id
  WHERE ($2::timestamptz IS NULL OR (s.saved_at, s.message_id) < ($2, $3)) AND ",
            there!("messages"),
            " ORDER BY s.saved_at DESC, s.message_id DESC LIMIT $4"
        ),
        "m.saved_at DESC, m.id DESC",
        ", m.saved_at"
    ),
};

/// The last one saved comes first. The cursor says when the last one of a page
/// was saved, and which it is: several can be saved in the same moment.
pub async fn saved(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Home {
        id: Id,
        r#type: String,
        name: Option<String>,
        guild_id: Option<Id>,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Saved {
        saved_at: Millis,
        message: Message,
        channel: Home,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Page {
        items: Vec<Saved>,
        next_cursor: Option<String>,
    }
    let mut query = cx.query();
    let (at, id) = query.maybe("cursor", text_as(0..=80, cursor, "Invalid cursor")).flatten().unzip();
    let limit = query.maybe_number("limit", 1..=100).unwrap_or(25);
    query.done()?;

    let db = cx.db.connection().await?;
    let one_more = limit + 1;
    let mut rows: Vec<(Stored, Kept)> = db.all(&SAVED, [(&me, Type::INT8), (&at, Type::TIMESTAMPTZ), (&id, Type::INT8), (&one_more, Type::INT8)]).await?;
    let more = rows.len() as i64 > limit;
    rows.truncate(limit as usize);
    let next_cursor = rows.last().filter(|_| more).map(|(m, kept)| format!("{}_{}", time::iso(kept.saved_at.0), m.id));

    // They may no longer be allowed to read what is in a channel.
    let channels = distinct(rows.iter().map(|(m, _)| Some(m.channel_id)));
    let places = places(&db, &channels, me).await?.into_iter().filter(|p| p.live && p.rights.may(READ_MESSAGE_HISTORY));
    let places: HashMap<Id, _> = places.map(|p| (p.id, p)).collect();
    rows.retain(|(m, _)| places.contains_key(&m.channel_id));
    let homes: Vec<Home> = rows
        .iter()
        .map(|(m, _)| &places[&m.channel_id])
        .map(|p| Home { id: p.id, r#type: p.kind.clone(), name: p.name.clone(), guild_id: p.guild_id })
        .collect();
    let (stored, kept): (Vec<_>, Vec<_>) = rows.into_iter().unzip();
    let saved = messages(cx, &db, stored, me).await?.into_iter().zip(kept).zip(homes);
    ok(&Page { items: saved.map(|((message, kept), channel)| Saved { saved_at: kept.saved_at, message, channel }).collect(), next_cursor })
}

/// `2026-12-22T07:05:09.040Z_123`. Without the id from an older app.
fn cursor(text: &str) -> Option<(Millis, Id)> {
    let (at, id) = text.split_once('_').map_or((text, Some(Id(0))), |(at, id)| (at, Id::parse(id)));
    Some((Millis(time::from_iso(at)?), id?))
}

row! {
    struct SavedId { id: Id }
}

/// Planned anew each time: a plan for all cases reads everything they kept.
const SAVED_AMONG: Query = Query {
    name: "saved among them",
    sql: "SELECT message_id AS id FROM saved_messages WHERE user_id = $1 AND message_id = ANY($2) ORDER BY message_id",
};

/// Which of some messages they have saved.
pub async fn saved_among(cx: &Cx, me: Id) -> Answer {
    let mut query = cx.query();
    let ids = query.text("ids", 1..=2000);
    query.done()?;
    let ids: Vec<Id> = ids.split(',').map(js::trim).filter_map(Id::parse).collect();
    let saved: Vec<SavedId> = cx.db.connection().await?.all_anew(&SAVED_AMONG, [(&me, Type::INT8), (&ids, Type::INT8_ARRAY)]).await?;
    ok_with("savedIds", &saved.iter().map(|s| s.id).collect::<Vec<_>>())
}

row! {
    struct Where { channel_id: Id }
}

const WHERE: Query = Query { name: "where a message is", sql: concat!("SELECT channel_id FROM messages WHERE id = $1 AND ", there!("messages")) };

const SAVE: Query = Query {
    name: "save a message",
    sql: "INSERT INTO saved_messages (user_id, message_id) SELECT $1, id FROM messages WHERE id = $2 ON CONFLICT DO NOTHING",
};

/// Only what they can read: whatever is saved is shown in the list.
pub async fn save(cx: &Cx, me: Id) -> Answer {
    let message = cx.path_id("messageId")?;
    let db = cx.db.connection().await?;
    let missing = || not_found("Message");
    let found: Where = db.one(&WHERE, [(&message, Type::INT8)]).await?.ok_or_else(missing)?;
    place(&db, found.channel_id, me).await?.filter(|p| p.rights.may(READ_MESSAGE_HISTORY)).ok_or_else(missing)?;
    db.run(&SAVE, [(&me, Type::INT8), (&message, Type::INT8)]).await?;
    just_ok()
}

const UNSAVE: Query = Query { name: "unsave a message", sql: "DELETE FROM saved_messages WHERE user_id = $1 AND message_id = $2" };

pub async fn unsave(cx: &Cx, me: Id) -> Answer {
    let message = cx.path_id("messageId")?;
    cx.db.run(&UNSAVE, [(&me, Type::INT8), (&message, Type::INT8)]).await?;
    just_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_cursors_it_gives_out() {
        let at = Millis(1_797_942_752_776);
        assert_eq!(cursor("2026-12-22T12:32:32.776Z_12"), Some((at, Id(12))));
        assert_eq!(cursor("2026-12-22T12:32:32.776Z"), Some((at, Id(0))));
        for text in ["", "_", "2026-12-22T12:32:32.776Z_", "2026-12-22T12:32:32.776Z_1_2", "2026-12-22_1", "2026-12-22T12:32:32.776Z_-1", "0000-12-22T12:32:32.776Z_1"] {
            assert_eq!(cursor(text), None, "{text}");
        }
    }
}
