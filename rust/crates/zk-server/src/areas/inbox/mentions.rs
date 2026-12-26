//! Where someone was mentioned.

use crate::lists::{distinct, unless_none};
use crate::messages::{Message, Stored, messages};
use crate::receipts::ReadState;
use crate::request::{Answer, Cx, just_ok, ok_with};
use crate::rights::views;
use crate::{stored_messages, there};
use serde::Serialize;
use std::collections::HashMap;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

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
pub async fn mentions(cx: &Cx, me: Id) -> Answer {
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
    rows.retain(|(m, spot)| spot.guild_id.is_none_or(|guild| views.get(&guild).is_some_and(|v| v.channels.contains_key(&m.channel_id))));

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

/// The badges go, and the inbox is empty. What is unread stays unread.
const CLEAR: Query = Query {
    name: "clear mentions",
    sql: "
WITH gone AS (DELETE FROM message_user_mentions WHERE user_id = $1),
cleared AS (
  UPDATE read_states SET mention_count = 0, updated_at = $2 WHERE user_id = $1 AND mention_count > 0
  RETURNING channel_id, last_message_id, mention_count
)
SELECT channel_id, last_message_id, mention_count FROM cleared ORDER BY channel_id",
};

pub async fn clear(cx: &Cx, me: Id) -> Answer {
    let cleared: Vec<ReadState> = cx.db.all(&CLEAR, [(&me, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    for state in &cleared {
        state.tell(cx, me);
    }
    ok_with("cleared", &cleared.len())
}

const DISMISS: Query = Query { name: "dismiss a mention", sql: "DELETE FROM message_user_mentions WHERE user_id = $1 AND message_id = $2" };

/// Out of the inbox. The badge of its channel goes when that is read.
pub async fn dismiss(cx: &Cx, me: Id) -> Answer {
    let message = cx.path_id("messageId")?;
    cx.db.run(&DISMISS, [(&me, Type::INT8), (&message, Type::INT8)]).await?;
    just_ok()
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
}
