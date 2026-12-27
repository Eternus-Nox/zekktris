//! Putting into a channel what somebody says there (createMessage in
//! apps/api/src/services/messages.ts).

use super::{Stored, has_read, is_newest};
use crate::mentions::Mentions;
use crate::stored_messages;
use zk_core::db::{Connection, Failed, Json, Millis, Query, Type};
use zk_core::id::Id;

/// In a DM where messages disappear it is to do that, too.
const CREATE: Query = Query {
    name: "create a message",
    sql: stored_messages!(
        "
INSERT INTO messages (id, channel_id, author_id, content, mentions_everyone, expire_after_seconds, reply_to_id, sticker_id, client_nonce,
  webhook_id, author_override_name, author_override_avatar, embeds, forwarded_from_message_id, forwarded_content, forwarded_author_name,
  forwarded_author_avatar, forwarded_channel_name, forwarded_created_at, forwarded_attachments)
SELECT $1, $2, $3, $4, $5,
  (SELECT s.ttl_seconds_after_read FROM dm_settings s JOIN channels c ON c.id = s.channel_id WHERE c.id = $2 AND c.type IN ('dm', 'group_dm')),
  reply_to_id, sticker_id, client_nonce, webhook_id, author_override_name, author_override_avatar, embeds, forwarded_from_message_id,
  forwarded_content, forwarded_author_name, forwarded_author_avatar, forwarded_channel_name, forwarded_created_at, forwarded_attachments
FROM jsonb_populate_record(NULL::messages, $6) RETURNING *",
        "m.id"
    ),
};

/// One more is waiting for whoever is mentioned, unless they have read further
/// than this already.
const WAITS: Query = Query {
    name: "mentions that wait",
    sql: "
INSERT INTO read_states AS mark (user_id, channel_id, mention_count) SELECT unnest($1::int8[]), $2, 1
ON CONFLICT (user_id, channel_id) DO UPDATE SET mention_count = mark.mention_count + 1, updated_at = now()
WHERE mark.last_message_id IS NULL OR mark.last_message_id < $3",
};

pub struct New<'a> {
    pub id: Id,
    pub channel: Id,
    pub by: Id,
    pub text: &'a str,
    pub mentions: Mentions,
    /// Columns that few of them have.
    pub more: Json,
    /// Whoever writes has read what is above it, as nearly always.
    pub is_a_read: bool,
}

/// Nobody hears of it yet: that is for after the commit.
pub async fn create(tx: &Connection, new: New<'_>) -> Result<Stored, Failed> {
    let New { id, channel, by, text, mentions, more, is_a_read } = new;
    let written = [
        (&id as _, Type::INT8),
        (&channel as _, Type::INT8),
        (&by as _, Type::INT8),
        (&text as _, Type::TEXT),
        (&mentions.everyone as _, Type::BOOL),
        (&more as _, Type::JSONB),
    ];
    let created: Stored = tx.one(&CREATE, written).await?.expect("an INSERT returns its row");
    mentions.write(tx, id).await?;
    is_newest(tx, channel, id).await?;
    if is_a_read {
        has_read(tx, channel, id, by).await?;
    }
    let others: Vec<Id> = mentions.people.iter().copied().filter(|who| *who != by).collect();
    waits_for(tx, channel, id, &others).await?;
    Ok(created.mentioning(mentions))
}

/// Those who are mentioned in it are to know.
pub async fn waits_for(db: &Connection, channel: Id, message: Id, people: &[Id]) -> Result<(), Failed> {
    if people.is_empty() {
        return Ok(());
    }
    db.run(&WAITS, [(&people, Type::INT8_ARRAY), (&channel, Type::INT8), (&message, Type::INT8)]).await
}

pub struct Poll {
    pub question: String,
    pub options: Vec<String>,
    pub multiple_choice: bool,
    pub ends_at: Millis,
}

const ASK: Query = Query {
    name: "create a poll",
    sql: "
WITH poll AS (INSERT INTO polls (id, message_id, question, multiple_choice, expires_at) VALUES ($1, $2, $3, $4, $5))
INSERT INTO poll_options (id, poll_id, text, position)
SELECT option.id, $1, option.text, option.place - 1 FROM unnest($6::int8[], $7::text[]) WITH ORDINALITY AS option (id, text, place)",
};

impl Poll {
    /// To a message that was just created. `ids`: one for the poll, and one for
    /// each answer.
    pub async fn write(&self, tx: &Connection, message: Stored, ids: &[Id]) -> Result<Stored, Failed> {
        let (id, options) = ids.split_first().expect("one for the poll");
        let poll = [
            (id as _, Type::INT8),
            (&message.id as _, Type::INT8),
            (&self.question as _, Type::TEXT),
            (&self.multiple_choice as _, Type::BOOL),
            (&self.ends_at as _, Type::TIMESTAMPTZ),
            (&options as _, Type::INT8_ARRAY),
            (&self.options as _, Type::TEXT_ARRAY),
        ];
        tx.run(&ASK, poll).await?;
        Ok(Stored { poll_id: Some(*id), ..message })
    }
}
