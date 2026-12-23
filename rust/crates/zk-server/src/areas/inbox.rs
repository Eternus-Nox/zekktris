//! What concerns one person: where they were mentioned, what they have read,
//! kept, and are yet to say (apps/api/src/routes/users.ts).

use crate::lists::{distinct, unless_none};
use crate::messages::{Message, Stored, messages};
use crate::request::{Answer, Cx, ok, ok_with};
use crate::rights::{READ_MESSAGE_HISTORY, places, views};
use crate::routes::{Route, routes};
use crate::signin::person;
use crate::{stored_messages, there};
use serde::Serialize;
use std::collections::HashMap;
use zk_core::db::{Json, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::{js, row, time};

pub const ROUTES: &[Route] = routes![
    GET "/api/v1/users/@me/mentions" => person(mentions),
    GET "/api/v1/users/@me/read-states" => person(read_states),
    GET "/api/v1/users/@me/saved" => person(saved),
    GET "/api/v1/users/@me/saved/members" => person(saved_among),
    GET "/api/v1/users/@me/scheduled-messages" => person(scheduled),
];

// ── Mentions ────────────────────────────────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Spot { guild_id: Option<Id>, channel_name: Option<String> }
}

const MENTIONS: Query = Query {
    name: "mentions",
    sql: stored_messages!(
        concat!(
            "SELECT messages.*, c.guild_id, c.name AS channel_name FROM message_user_mentions mentioned
  JOIN messages ON messages.id = mentioned.message_id JOIN channels c ON c.id = messages.channel_id
  WHERE mentioned.user_id = $1 AND messages.id < $2 AND ",
            there!("messages"),
            " AND CASE WHEN c.guild_id IS NULL THEN EXISTS (SELECT 1 FROM dm_recipients WHERE channel_id = c.id AND user_id = $1)
      ELSE EXISTS (SELECT 1 FROM guild_members WHERE guild_id = c.guild_id AND user_id = $1) END
  ORDER BY messages.id DESC LIMIT $3"
        ),
        "m.id DESC",
        ", m.guild_id, m.channel_name"
    ),
};

row! {
    struct Name { id: Id, display_name: String }
}

const NAMES: Query = Query { name: "names", sql: "SELECT id, display_name FROM users WHERE id = ANY($1)" };

/// With names in place of ids, to be read in a list. What they can't see any
/// more is left out.
async fn mentions(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    struct Mention {
        #[serde(flatten)]
        message: Message,
        #[serde(flatten)]
        spot: Spot,
    }
    let mut query = cx.query();
    let before = query.maybe_id("before").unwrap_or(Id(i64::MAX));
    let limit = query.maybe_number("limit", 1..=50).unwrap_or(25);
    query.done()?;

    // For someone who has left where they were mentioned it looks through all mentions.
    let db = cx.searches.connection().await?;
    let mut rows: Vec<(Stored, Spot)> = db.all(&MENTIONS, [(&me, Type::INT8), (&before, Type::INT8), (&limit, Type::INT8)]).await?;
    let views = views(&db, &distinct(rows.iter().map(|(_, spot)| spot.guild_id)), me, None).await?;
    rows.retain(|(m, spot)| spot.guild_id.is_none_or(|guild| views.get(&guild).is_some_and(|v| v.channels.contains(&m.channel_id))));

    let ids = distinct(rows.iter().flat_map(|(m, _)| pieces(&m.content)).map(|piece| if let Piece::Person(id) = piece { Id::parse(id) } else { None }));
    let names: Vec<Name> = unless_none(&ids, db.all(&NAMES, [(&ids, Type::INT8_ARRAY)])).await?;
    let names: HashMap<String, String> = names.into_iter().map(|n| (n.id.to_string(), n.display_name)).collect();
    for (m, _) in &mut rows {
        m.content = in_words(&m.content, &names);
    }
    let (stored, spots): (Vec<_>, Vec<_>) = rows.into_iter().unzip();
    let messages = messages(cx, &db, stored, me).await?;
    ok_with("mentions", &messages.into_iter().zip(spots).map(|(message, spot)| Mention { message, spot }).collect::<Vec<_>>())
}

/// A text, taken apart at the mentions in it.
enum Piece<'a> {
    Text(&'a str),
    Person(&'a str),
    Role,
    Channel,
}

fn pieces(mut text: &str) -> Vec<Piece<'_>> {
    let mut pieces = Vec::new();
    while let Some(at) = text.find('<') {
        pieces.push(Piece::Text(&text[..at]));
        let (piece, rest) = mention(&text[at..]).unwrap_or((Piece::Text("<"), &text[at + 1..]));
        pieces.push(piece);
        text = rest;
    }
    pieces.push(Piece::Text(text));
    pieces
}

/// The one a text begins with, and what follows: `<@1>` or `<@!1>` is a person,
/// `<@&1>` a role, `<#1>` a channel.
fn mention(text: &str) -> Option<(Piece<'_>, &str)> {
    let (sign, rest) = ["<@!", "<@&", "<@", "<#"].iter().find_map(|sign| Some((*sign, text.strip_prefix(sign)?)))?;
    let id = &rest[..rest.len() - rest.trim_start_matches(|c: char| c.is_ascii_digit()).len()];
    let rest = rest[id.len()..].strip_prefix('>').filter(|_| !id.is_empty())?;
    let piece = match sign {
        "<@&" => Piece::Role,
        "<#" => Piece::Channel,
        _ => Piece::Person(id),
    };
    Some((piece, rest))
}

fn in_words(text: &str, names: &HashMap<String, String>) -> String {
    let word = |piece| match piece {
        Piece::Text(text) => text.to_owned(),
        Piece::Person(id) => format!("@{}", names.get(id).map_or("user", String::as_str)),
        Piece::Role => "@role".into(),
        Piece::Channel => "#channel".into(),
    };
    pieces(text).into_iter().map(word).collect()
}

// ── What was read ───────────────────────────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct ReadState { channel_id: Id, last_message_id: Option<Id>, mention_count: i32 }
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
async fn read_states(cx: &Cx, me: Id) -> Answer {
    let db = cx.db.connection().await?;
    let states: Vec<(Server, ReadState)> = db.all(&READ_STATES, [(&me, Type::INT8)]).await?;
    let views = views(&db, &distinct(states.iter().map(|(server, _)| server.guild_id)), me, None).await?;
    let sees = |server: &Server, channel: Id| server.guild_id.is_none_or(|guild| views.get(&guild).is_some_and(|v| v.channels.contains(&channel)));
    ok_with("readStates", &states.iter().filter(|(server, state)| sees(server, state.channel_id)).map(|(_, state)| state).collect::<Vec<_>>())
}

// ── What was kept ───────────────────────────────────────────────────────────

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
async fn saved(cx: &Cx, me: Id) -> Answer {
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
    let (at, id) = query.maybe_as("cursor", 0..=80, cursor, "Invalid cursor").unzip();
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
async fn saved_among(cx: &Cx, me: Id) -> Answer {
    let mut query = cx.query();
    let ids = query.text("ids", 1..=2000);
    query.done()?;
    let ids: Vec<Id> = ids.split(',').map(js::trim).filter_map(Id::parse).collect();
    let saved: Vec<SavedId> = cx.db.connection().await?.all_anew(&SAVED_AMONG, [(&me, Type::INT8), (&ids, Type::INT8_ARRAY)]).await?;
    ok_with("savedIds", &saved.iter().map(|s| s.id).collect::<Vec<_>>())
}

// ── What is yet to be said ──────────────────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Scheduled {
        id: Id,
        channel_id: Id,
        content: String,
        attachments: Json,
        reply_to_message_id: Option<Id>,
        scheduled_for: Millis,
        attempts: i32,
        last_error: Option<String>,
        created_at: Millis,
    }
}

/// Those that failed, too.
const SCHEDULED: Query = Query {
    name: "scheduled messages",
    sql: "
SELECT id, channel_id, content, attachments_json AS attachments, reply_to_message_id, scheduled_for, attempts, last_error, created_at
FROM scheduled_messages WHERE author_id = $1 ORDER BY scheduled_for, id LIMIT 50",
};

async fn scheduled(cx: &Cx, me: Id) -> Answer {
    let scheduled: Vec<Scheduled> = cx.db.all(&SCHEDULED, [(&me, Type::INT8)]).await?;
    ok_with("items", &scheduled)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn puts_names_in_place_of_mentions() {
        let names = HashMap::from([("7".to_owned(), "Eve <#1> é".to_owned())]);
        for (text, expected) in [
            ("", ""),
            ("hi <@7>, <@!7>!", "hi @Eve <#1> é, @Eve <#1> é!"),
            ("<@8><@07><@123456789012345678901234567890>", "@user@user@user"),
            ("<@&7> in <#7>", "@role in #channel"),
            ("<@<@7>> <@7 <@> <@!> <@&> <#> <@é> <@7é> < <", "<@@Eve <#1> é> <@7 <@> <@!> <@&> <#> <@é> <@7é> < <"),
            ("<@!&7> <#!7> <@7>>", "<@!&7> <#!7> @Eve <#1> é>"),
        ] {
            assert_eq!(in_words(text, &names), expected, "{text}");
        }
    }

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
