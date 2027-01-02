//! Messages, as the apps get them (apps/api/src/services/messages.ts
//! hydrateMessages and lib/dto.ts).

pub mod create;
pub mod delete;
pub mod notify;
pub mod previews;

use crate::app::App;
use crate::lists::{distinct, grouped, unless_none};
use crate::mentions::Mentions;
use crate::people::{PublicUser, people};
use crate::pictures::Pictures;
use crate::rights::Place;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::value::{RawValue, to_raw_value};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::try_join;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Json, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    /// What the database says of a message by itself. The fields without a
    /// name in the apps are for us.
    #[derive(Debug, Clone, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Stored {
        pub id: Id,
        pub channel_id: Id,
        pub author_id: Option<Id>,
        #[serde(rename = "type")]
        pub kind: String,
        pub content: String,
        reply_to_id: Option<Id>,
        pinned: bool,
        edited_at: Option<Millis>,
        mentions_everyone: bool,
        pub mentioned_user_ids: Vec<Id>,
        mentioned_role_ids: Vec<Id>,
        embeds: Option<Json>,
        sticker_id: Option<Id>,
        forwarded_from_message_id: Option<Id>,
        webhook_id: Option<Id>,
        author_override_name: Option<String>,
        author_override_avatar: Option<String>,
        delivered_at: Option<Millis>,
        viewed_at: Option<Millis>,
        expire_after_seconds: Option<i32>,
        metadata: Option<Json>,
        pub created_at: Millis,
        #[serde(skip)]
        pub unseen: bool,
        #[serde(skip)]
        expires_at: Option<Millis>,
        /// The token its author sent it with.
        #[serde(skip)]
        client_nonce: Option<String>,
        /// Its reader lets the author know when they got and read it. Never in
        /// a group: nobody could say whose time it is.
        #[serde(skip)]
        tells: bool,
        #[serde(skip)]
        poll_id: Option<Id>,
        #[serde(skip)]
        source_author_id: Option<Id>,
        #[serde(skip)]
        source_channel_id: Option<Id>,
        #[serde(skip)]
        source_channel_name: Option<String>,
        #[serde(skip)]
        source_channel_kind: Option<String>,
        #[serde(skip)]
        source_live: bool,
        #[serde(skip)]
        source_content: Option<String>,
        #[serde(skip)]
        source_created_at: Millis,
    }
}

impl Stored {
    /// For a statement that changes a message: whom it mentions is written after
    /// that.
    pub fn mentioning(self, Mentions { people, roles, .. }: Mentions) -> Stored {
        Stored { mentioned_user_ids: people, mentioned_role_ids: roles, ..self }
    }
}

/// Whether a message is there: not deleted, nor disappeared, though the sweep
/// may not have come by yet.
#[macro_export]
macro_rules! there {
    ($message:literal) => {
        concat!($message, ".deleted_at IS NULL AND (", $message, ".expires_at IS NULL OR ", $message, ".expires_at > now())")
    };
}

/// The statement for [`Stored`] rows, around one that picks some of `messages`,
/// or changes them and returns them; `$more` is what is to come after the
/// columns. What a forward says is the copy taken when it was made (see
/// [`Forward`]).
#[macro_export]
macro_rules! stored_messages {
    ($picked:expr, $order:literal) => {
        $crate::stored_messages!($picked, $order, "")
    };
    ($picked:expr, $order:literal, $more:literal) => {
        concat!(
            "WITH m AS (",
            $picked,
            ")
SELECT m.id, m.channel_id, m.author_id, m.type::text AS kind, m.content, m.reply_to_id, m.pinned, m.edited_at, m.mentions_everyone,
  ARRAY(SELECT user_id FROM message_user_mentions WHERE message_id = m.id ORDER BY user_id) AS mentioned_user_ids,
  ARRAY(SELECT role_id FROM message_role_mentions WHERE message_id = m.id ORDER BY role_id) AS mentioned_role_ids,
  m.embeds, m.sticker_id, m.forwarded_from_message_id, m.webhook_id, m.author_override_name, m.author_override_avatar,
  CASE WHEN reader.tells THEN m.delivered_at END AS delivered_at,
  CASE WHEN reader.tells THEN m.viewed_at END AS viewed_at,
  m.expire_after_seconds, m.metadata, m.created_at, m.viewed_at IS NULL AS unseen, m.expires_at, m.client_nonce, reader.tells, poll.id AS poll_id,
  source.author_id AS source_author_id, source.channel_id AS source_channel_id,
  place.name AS source_channel_name, place.type::text AS source_channel_kind,
  source.id IS NOT NULL AND ",
            $crate::there!("source"),
            " AS source_live,
  coalesce(m.forwarded_content, source.content) AS source_content,
  coalesce(m.forwarded_created_at, source.created_at, m.created_at) AS source_created_at",
            $more,
            "
FROM m
LEFT JOIN polls poll ON poll.message_id = m.id
LEFT JOIN messages source ON source.id = m.forwarded_from_message_id
LEFT JOIN channels place ON place.id = source.channel_id
CROSS JOIN LATERAL (
  SELECT EXISTS (
    SELECT 1 FROM channels c JOIN dm_recipients d ON d.channel_id = c.id JOIN users u ON u.id = d.user_id
    WHERE c.id = m.channel_id AND c.type = 'dm' AND d.user_id IS DISTINCT FROM m.author_id AND u.dm_read_receipts_enabled
  ) AS tells
) reader
ORDER BY ",
            $order
        )
    };
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    #[serde(flatten)]
    stored: Stored,
    author: Option<Arc<PublicUser>>,
    pub attachments: Vec<Attachment>,
    reactions: Vec<Reaction>,
    poll: Option<Poll>,
    sticker: Option<Arc<Sticker>>,
    forwarded_from: Option<Forward>,
    #[serde(skip_serializing_if = "Option::is_none")]
    nonce: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expires_at: Option<Option<Millis>>,
}

impl Message {
    /// What only the one asking is told: on their own message, the token they
    /// sent it with, by which an app that never heard back from a send knows it
    /// has arrived; and when it disappears. That tells its author when it was
    /// read, so they hear it only from a reader who lets them know.
    pub fn asked_by(mut self, me: Id) -> Message {
        let own = self.stored.author_id == Some(me);
        self.nonce = self.stored.client_nonce.take().filter(|_| own);
        self.expires_at = (!own || self.stored.tells).then_some(self.stored.expires_at);
        self
    }
}

row! {
    #[derive(Debug, Clone, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Attachment {
        #[serde(skip)]
        message_id: Id,
        id: Id,
        filename: String,
        pub content_type: String,
        size: i64,
        url: String,
        width: Option<i32>,
        height: Option<i32>,
        pub is_voice_message: bool,
        duration_seconds: Option<i32>,
        waveform: Option<String>,
        thumbnail_url: Option<String>,
        blob_expired_at: Option<Millis>,
    }
}

/// The statement for [`Attachment`] rows. A thumbnail is one, too, but nothing
/// to show by itself.
#[macro_export]
macro_rules! attachments {
    ($which:expr, $more:literal) => {
        concat!(
            "SELECT f.message_id, f.id, f.filename, f.content_type, f.size, f.url, f.width, f.height, f.is_voice_message, f.duration_seconds, f.waveform,
  f.thumbnail_url, f.blob_expired_at",
            $more,
            " FROM attachments f ",
            $which
        )
    };
}

/// In the order they were sent.
const ATTACHMENTS: Query = Query { name: "attachments", sql: attachments!("WHERE f.message_id = ANY($1) AND NOT f.is_thumbnail ORDER BY f.id", "") };

/// What was sent with some messages, by message.
pub async fn attachments(db: &Connection, messages: &[Id]) -> Result<HashMap<Id, Vec<Attachment>>, Failed> {
    Ok(grouped(db.all(&ATTACHMENTS, [(&messages, Type::INT8_ARRAY)]).await?, |a: &Attachment| a.message_id))
}

row! {
    #[derive(Debug, Serialize)]
    struct Reaction {
        #[serde(skip)]
        message_id: Id,
        emoji: String,
        count: i32,
        me: bool,
    }
}

/// In the order in which each emoji was first used.
const REACTIONS: Query = Query {
    name: "reactions",
    sql: "
SELECT message_id, emoji, count(*)::int4 AS count, bool_or(user_id = $2) AS me
FROM reactions WHERE message_id = ANY($1) GROUP BY message_id, emoji
ORDER BY min(created_at), (array_agg(user_id ORDER BY created_at, user_id))[1], emoji",
};

row! {
    #[derive(Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct PollRow {
        id: Id,
        #[serde(skip)]
        message_id: Id,
        question: String,
        multiple_choice: bool,
        total_voters: i32,
        my_votes: Vec<Id>,
        expires_at: Option<Millis>,
        closed_at: Option<Millis>,
    }
}

const POLLS: Query = Query {
    name: "polls",
    sql: "
SELECT id, message_id, question, multiple_choice,
  (SELECT count(DISTINCT user_id)::int4 FROM poll_votes WHERE poll_id = polls.id) AS total_voters,
  ARRAY(SELECT option_id FROM poll_votes WHERE poll_id = polls.id AND user_id = $2 ORDER BY option_id) AS my_votes,
  expires_at, closed_at
FROM polls WHERE id = ANY($1)",
};

row! {
    #[derive(Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct PollOption {
        #[serde(skip)]
        poll_id: Id,
        id: Id,
        text: String,
        position: i32,
        vote_count: i32,
    }
}

const POLL_OPTIONS: Query = Query {
    name: "poll options",
    sql: "
SELECT poll_id, id, text, position,
  (SELECT count(*)::int4 FROM poll_votes v WHERE v.poll_id = poll_options.poll_id AND v.option_id = poll_options.id) AS vote_count
FROM poll_options WHERE poll_id = ANY($1) ORDER BY position",
};

#[derive(Debug, Serialize)]
struct Poll {
    #[serde(flatten)]
    row: PollRow,
    options: Vec<PollOption>,
}

row! {
    #[derive(Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Sticker {
        id: Id,
        guild_id: Id,
        name: String,
        description: Option<String>,
        url: String,
        animated: bool,
        uploaded_by: Option<Id>,
        created_at: Millis,
    }
}

const STICKERS: Query = Query {
    name: "stickers",
    sql: "SELECT id, guild_id, name, description, url, animated, uploaded_by, created_at FROM stickers WHERE id = ANY($1)",
};

/// What a forward passes on.
///
/// Its text is the copy taken when it was forwarded. Whoever reads the forward
/// may have no right to read the source, so what is written there later is not
/// for them. Its files are the source's: an edit can't change those. Who wrote
/// it, and where, is read live: the line above the quote is there to say that.
/// Of a source that was deleted, has disappeared, or is gone with its account,
/// nothing is shown.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Forward {
    message_id: Id,
    channel: Option<ForwardChannel>,
    author: Option<Arc<PublicUser>>,
    content: String,
    attachments: Vec<Attachment>,
    created_at: Millis,
    deleted: bool,
}

#[derive(Debug, Serialize)]
struct ForwardChannel {
    id: Id,
    name: Option<String>,
    #[serde(rename = "type")]
    kind: String,
}

/// All that hangs on the rows, for `me`: their own reactions and votes are
/// marked. `Id(0)` for what goes out to everybody.
pub async fn messages(app: &App, db: &Connection, rows: Vec<Stored>, me: Id) -> Result<Vec<Message>, Failed> {
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let ids = distinct(rows.iter().map(|m| Some(m.id)));
    let with_sources = distinct(rows.iter().flat_map(|m| [Some(m.id), m.forwarded_from_message_id.filter(|_| m.source_live)]));
    let authors = distinct(rows.iter().flat_map(|m| [m.author_id, m.source_author_id]));
    let polls = distinct(rows.iter().map(|m| m.poll_id));
    let stickers = distinct(rows.iter().map(|m| m.sticker_id));
    let (people, attachments, reactions, polls, options, stickers) = try_join!(
        people(db, &authors),
        attachments(db, &with_sources),
        db.all(&REACTIONS, [(&ids, Type::INT8_ARRAY), (&me, Type::INT8)]),
        unless_none(&polls, db.all(&POLLS, [(&polls, Type::INT8_ARRAY), (&me, Type::INT8)])),
        unless_none(&polls, db.all(&POLL_OPTIONS, [(&polls, Type::INT8_ARRAY)])),
        unless_none(&stickers, db.all(&STICKERS, [(&stickers, Type::INT8_ARRAY)])),
    )?;
    let mut reactions = grouped(reactions, |r: &Reaction| r.message_id);
    let mut options = grouped(options, |o: &PollOption| o.poll_id);
    let mut polls: HashMap<Id, PollRow> = polls.into_iter().map(|p: PollRow| (p.message_id, p)).collect();
    let stickers: HashMap<Id, Arc<Sticker>> = stickers.into_iter().map(|s: Sticker| (s.id, Arc::new(s))).collect();
    let person = |id: Option<Id>| id.and_then(|id| people.get(&id).cloned());
    let files = |id: Id| attachments.get(&id).cloned().unwrap_or_default();
    rows.into_iter()
        .map(|mut m| {
            let pictures = &app.pictures;
            m.author_override_avatar = m.author_override_avatar.and_then(|a| pictures.address(&a));
            m.embeds = m.embeds.map(|e| embeds(&e, pictures)).transpose().map_err(|_| Failed { query: "embeds", code: "of another shape".into() })?;
            Ok(Message {
                author: person(m.author_id),
                attachments: files(m.id),
                reactions: reactions.remove(&m.id).unwrap_or_default(),
                poll: polls.remove(&m.id).map(|row| Poll { options: options.remove(&row.id).unwrap_or_default(), row }),
                sticker: m.sticker_id.and_then(|id| stickers.get(&id).cloned()),
                forwarded_from: m.forwarded_from_message_id.map(|id| Forward {
                    message_id: id,
                    channel: m.source_channel_id.zip(m.source_channel_kind.take()).map(|(id, kind)| ForwardChannel { id, name: m.source_channel_name.take(), kind }),
                    author: person(m.source_author_id),
                    content: m.source_content.take().filter(|_| m.source_live).unwrap_or_default(),
                    attachments: if m.source_live { files(id) } else { Vec::new() },
                    created_at: m.source_created_at,
                    deleted: !m.source_live,
                }),
                nonce: None,
                expires_at: None,
                stored: m,
            })
        })
        .collect()
}

/// Only one of them.
pub async fn message(app: &App, db: &Connection, row: Stored, me: Id) -> Result<Message, Failed> {
    Ok(messages(app, db, vec![row], me).await?.pop().expect("one for each row"))
}

const ONE: Query = Query {
    name: "one message",
    sql: stored_messages!(concat!("SELECT * FROM messages WHERE channel_id = $1 AND id = $2 AND ", there!("messages")), "m.id"),
};

pub async fn stored(db: &Connection, channel: Id, message: Id) -> Result<Option<Stored>, Failed> {
    db.one(&ONE, [(&channel, Type::INT8), (&message, Type::INT8)]).await
}

/// A message that we write, about something its author did.
pub struct Notice<'a> {
    pub channel: Id,
    pub author: Id,
    pub kind: &'a str,
    /// Apps that don't know the kind show this.
    pub text: &'a str,
    /// From this the others make a text of their own.
    pub about: Option<Json>,
}

const WRITE: Query = Query {
    name: "write a notice",
    sql: stored_messages!(
        "INSERT INTO messages (id, channel_id, author_id, type, content, metadata) VALUES ($1, $2, $3, $4::text::message_type, $5, $6) RETURNING *",
        "m.id"
    ),
};

/// Nobody hears of it until it was [`posted`], after the commit.
pub async fn write(app: &App, tx: &Connection, n: &Notice<'_>) -> Result<Stored, Failed> {
    let id = app.ids.next();
    let written = [
        (&id as _, Type::INT8),
        (&n.channel as _, Type::INT8),
        (&n.author as _, Type::INT8),
        (&n.kind as _, Type::TEXT),
        (&n.text as _, Type::TEXT),
        (&n.about as _, Type::JSONB),
    ];
    Ok(tx.one(&WRITE, written).await?.expect("an INSERT returns its row"))
}

/// Tells whoever sees its channel.
pub async fn posted(app: &App, db: &Connection, to: &Audience, stored: Stored) -> Result<(), Failed> {
    app.publish("MESSAGE_CREATE", to, &message(app, db, stored, Id(0)).await?);
    Ok(())
}

const LAST: Query =
    Query { name: "move on the last message", sql: "UPDATE channels SET last_message_id = greatest(coalesce(last_message_id, 0), $2) WHERE id = $1" };

const READ: Query = Query {
    name: "whoever writes has read",
    sql: "
INSERT INTO read_states AS mark (user_id, channel_id, last_message_id, mention_count) VALUES ($1, $2, $3, 0)
ON CONFLICT (user_id, channel_id) DO UPDATE SET
  last_message_id = greatest(mark.last_message_id, excluded.last_message_id), mention_count = 0, updated_at = $4",
};

/// The newest one of its channel, and its author has read up to there.
pub async fn is_last(tx: &Connection, channel: Id, message: Id, author: Id) -> Result<(), Failed> {
    is_newest(tx, channel, message).await?;
    has_read(tx, channel, message, author).await
}

/// Never back: of two who write at once, the later one may be here first.
pub async fn is_newest(tx: &Connection, channel: Id, message: Id) -> Result<(), Failed> {
    tx.run(&LAST, [(&channel, Type::INT8), (&message, Type::INT8)]).await
}

async fn has_read(tx: &Connection, channel: Id, message: Id, author: Id) -> Result<(), Failed> {
    tx.run(&READ, [(&author, Type::INT8), (&channel, Type::INT8), (&message, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ)]).await
}

/// Tells everyone in its channel that something about a message has changed.
/// Not if it is gone meanwhile: the apps would show it again.
pub async fn tell_how_it_looks(app: &App, db: &Connection, place: &Place, id: Id) -> Result<(), Failed> {
    if let Some(stored) = stored(db, place.id, id).await? {
        app.publish("MESSAGE_UPDATE", &place.audience(), &message(app, db, stored, Id(0)).await?);
    }
    Ok(())
}

/// A preview of a link, or what a webhook made. Whatever isn't there becomes
/// `null`, but for the first two.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Embed<'a> {
    #[serde(borrow, default, deserialize_with = "as_it_is", skip_serializing_if = "Option::is_none")]
    url: Option<&'a RawValue>,
    #[serde(borrow, default, deserialize_with = "as_it_is", skip_serializing_if = "Option::is_none")]
    kind: Option<&'a RawValue>,
    #[serde(borrow)]
    title: Option<&'a RawValue>,
    #[serde(borrow)]
    description: Option<&'a RawValue>,
    image_url: Option<String>,
    #[serde(borrow)]
    site_name: Option<&'a RawValue>,
    favicon_url: Option<String>,
    #[serde(borrow)]
    color: Option<&'a RawValue>,
    #[serde(borrow)]
    author_name: Option<&'a RawValue>,
    author_icon_url: Option<String>,
    thumbnail_url: Option<String>,
    #[serde(borrow)]
    fields: Option<Vec<EmbedField<'a>>>,
    #[serde(borrow)]
    footer_text: Option<&'a RawValue>,
    footer_icon_url: Option<String>,
    #[serde(borrow)]
    timestamp: Option<&'a RawValue>,
}

#[derive(Serialize, Deserialize)]
struct EmbedField<'a> {
    #[serde(borrow, default, deserialize_with = "as_it_is", skip_serializing_if = "Option::is_none")]
    name: Option<&'a RawValue>,
    #[serde(borrow, default, deserialize_with = "as_it_is", skip_serializing_if = "Option::is_none")]
    value: Option<&'a RawValue>,
    #[serde(default, deserialize_with = "or_false")]
    inline: bool,
}

/// `null` counts as something here.
fn as_it_is<'de: 'a, 'a, D: Deserializer<'de>>(d: D) -> Result<Option<&'a RawValue>, D::Error> {
    <&RawValue>::deserialize(d).map(Some)
}

fn or_false<'de, D: Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    Ok(Option::deserialize(d)?.unwrap_or(false))
}

fn embeds(stored: &Json, pictures: &Pictures) -> Result<Json, serde_json::Error> {
    let mut embeds: Vec<Embed> = serde_json::from_str(stored.0.get())?;
    for e in &mut embeds {
        for address in [&mut e.image_url, &mut e.favicon_url, &mut e.author_icon_url, &mut e.thumbnail_url, &mut e.footer_icon_url] {
            *address = address.take().and_then(|a| pictures.address(&a));
        }
    }
    to_raw_value(&embeds).map(Json)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embeds_have_every_key_and_no_foreign_picture() {
        let shown = |stored: &str| {
            let pictures = Pictures::new("secret", "https://chat.example");
            embeds(&Json(RawValue::from_string(stored.into()).unwrap()), &pictures).unwrap().0.get().to_owned()
        };
        assert_eq!(shown("[]"), "[]");
        let nothing = r#""description":null,"imageUrl":null,"siteName":null,"faviconUrl":null,"color":null,"authorName":null,"authorIconUrl":null,"thumbnailUrl":null"#;
        assert_eq!(
            shown(r#"[{"url":"","kind":"rich","title":"a\"b","fields":[{"name":"n","value":"v"},{"name":"n","value":null,"inline":true}]},{"url":null,"footerIconUrl":"/cdn/1"}]"#),
            format!(
                r#"[{{"url":"","kind":"rich","title":"a\"b",{nothing},"fields":[{{"name":"n","value":"v","inline":false}},{{"name":"n","value":null,"inline":true}}],"footerText":null,"footerIconUrl":null,"timestamp":null}},{{"url":null,"title":null,{nothing},"fields":null,"footerText":null,"footerIconUrl":"/cdn/1","timestamp":null}}]"#
            )
        );
        let elsewhere = shown(r#"[{"imageUrl":"https://spy.example/i.png","authorIconUrl":"javascript:x"}]"#);
        assert!(elsewhere.contains(r#""imageUrl":"/api/v1/media-proxy?u=https%3A%2F%2Fspy.example%2Fi.png&s="#), "{elsewhere}");
        assert!(elsewhere.contains(r#""authorIconUrl":null"#), "{elsewhere}");
    }
}
