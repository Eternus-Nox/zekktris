//! Whom a text mentions: `<@1>` (`<@!1>` in older apps), `<@&2>` for a role,
//! `@everyone` and `@here` (apps/api/src/services/mentions.ts).

use crate::lists::distinct;
use crate::refusal::Refusal;
use crate::rights::{MENTION_EVERYONE, Rights, who_sees};
use tokio::try_join;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;
use zk_core::js;

pub struct Mentions {
    pub people: Vec<Id>,
    pub roles: Vec<Id>,
    pub everyone: bool,
}

/// Those that can be there, so nobody who isn't: whoever is mentioned hears of
/// it, and gets to read the message.
const PEOPLE: Query = Query {
    name: "mentioned people",
    sql: "
SELECT id FROM users WHERE id = ANY($1) AND banned_at IS NULL AND deleted_at IS NULL
  AND ($2 OR EXISTS (SELECT 1 FROM dm_recipients WHERE channel_id = $3 AND user_id = users.id)) ORDER BY id",
};

const ROLES: Query = Query { name: "mentioned roles", sql: "SELECT id FROM roles WHERE id = ANY($1) AND guild_id = $2 ORDER BY id" };

/// Those who stay on are left as they are.
const WRITE: Query = Query {
    name: "write mentions",
    sql: "
WITH gone AS (DELETE FROM message_user_mentions WHERE message_id = $1 AND user_id <> ALL($2)),
gone_roles AS (DELETE FROM message_role_mentions WHERE message_id = $1 AND role_id <> ALL($3)),
people AS (INSERT INTO message_user_mentions (message_id, user_id) SELECT $1, unnest($2) ON CONFLICT DO NOTHING)
INSERT INTO message_role_mentions (message_id, role_id) SELECT $1, unnest($3) ON CONFLICT DO NOTHING",
};

impl Mentions {
    /// `rights`: of whoever writes that, in the channel.
    pub async fn of(db: &Connection, text: &str, channel: Id, guild: Option<Id>, rights: Rights) -> Result<Mentions, Refusal> {
        let everyone = everyone(text);
        if everyone {
            rights.must(MENTION_EVERYONE)?;
        }
        let [people, roles] = [false, true].map(|roles| distinct(marks(text).filter(|mark| mark.is_role == roles).map(|mark| Id::parse(mark.number))));
        let people = async {
            if people.is_empty() {
                return Ok(people);
            }
            let there: Vec<Id> = db.all(&PEOPLE, [(&people, Type::INT8_ARRAY), (&guild.is_some(), Type::BOOL), (&channel, Type::INT8)]).await?;
            if guild.is_some() { who_sees(db, channel, &there).await } else { Ok(there) }
        };
        let roles = async {
            if roles.is_empty() || guild.is_none() { Ok(Vec::new()) } else { db.all(&ROLES, [(&roles, Type::INT8_ARRAY), (&guild, Type::INT8)]).await }
        };
        let (people, roles) = try_join!(people, roles)?;
        Ok(Mentions { people, roles, everyone })
    }

    /// Instead of those the message has.
    pub async fn write(&self, tx: &Connection, message: Id) -> Result<(), Failed> {
        tx.run(&WRITE, [(&message, Type::INT8), (&self.people, Type::INT8_ARRAY), (&self.roles, Type::INT8_ARRAY)]).await
    }
}

struct Mark<'a> {
    number: &'a str,
    is_role: bool,
}

fn marks(text: &str) -> impl Iterator<Item = Mark<'_>> {
    text.split("<@").skip(1).filter_map(|rest| {
        let inside = rest.split_once('>')?.0;
        let number = inside.strip_prefix(['!', '&']).unwrap_or(inside);
        let is_number = !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit());
        is_number.then_some(Mark { number, is_role: inside.starts_with('&') })
    })
}

const ALL: [&str; 2] = ["@everyone", "@here"];

/// Whether it calls everyone. `me@here.example` doesn't.
fn everyone(text: &str) -> bool {
    let calls = |(at, word): (usize, &str)| {
        let goes_on = |c: char| c.is_ascii_alphanumeric() || c == '_';
        text[..at].chars().next_back().is_none_or(js::is_space) && !text[at + word.len()..].starts_with(goes_on)
    };
    ALL.iter().any(|word| text.match_indices(word).any(calls))
}

/// How many there are, whoever they are, for a rule about too many.
pub fn how_many(text: &str) -> usize {
    marks(text).count() + ALL.iter().map(|word| text.matches(word).count()).sum::<usize>()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn finds_the_mentions_that_node_finds() {
        let vectors: Value = serde_json::from_str(include_str!("../tests/vectors/texts.json")).unwrap();
        for case in vectors["mentions"].as_array().unwrap() {
            let text = case[0].as_str().unwrap();
            for (is_role, expected) in [(false, &case[1]), (true, &case[2])] {
                let found = distinct(marks(text).filter(|mark| mark.is_role == is_role).map(|mark| Id::parse(mark.number)));
                assert_eq!(serde_json::to_value(found).unwrap(), *expected, "{text:?}");
            }
            assert_eq!((everyone(text), how_many(text) as u64), (case[3].as_bool().unwrap(), case[4].as_u64().unwrap()), "{text:?}");
        }
    }
}
