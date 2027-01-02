//! What a guardian sees of their child: with whom it writes and what, whom it
//! knows, and where it is.
//!
//! The others there have agreed to nothing. Of them it is what the child sees
//! too, and never when they were last here.

use super::{Relative, relative};
use crate::guardians::must_watch_over;
use crate::refusal::{bad_request, not_found};
use crate::request::{Answer, Cx, just_ok, ok_with};
use serde::Serialize;
use zk_app::dms::everyone_in;
use zk_app::guarded;
use zk_app::messages::{Attachment, attachments};
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::{js, row};

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Chat { id: Id, last_message_id: Option<Id> }
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Other { id: Id, username: String, display_name: String, avatar_url: Option<String> }
}

/// Those between two, also with somebody who isn't here any more.
const CHATS: Query = Query {
    name: "a child's chats",
    sql: "
SELECT c.id, c.last_message_id, u.id, u.username, u.display_name, u.avatar_url
FROM dm_recipients mine JOIN channels c ON c.id = mine.channel_id AND c.type = 'dm'
LEFT JOIN LATERAL (SELECT user_id FROM dm_recipients WHERE channel_id = c.id AND user_id <> $1 ORDER BY user_id LIMIT 1) other ON true
LEFT JOIN users u ON u.id = other.user_id
WHERE mine.user_id = $1 ORDER BY c.last_message_id DESC, c.id",
};

pub async fn chats(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    struct Shown {
        #[serde(flatten)]
        chat: Chat,
        recipient: Option<Other>,
    }
    let child = cx.path_id("childId")?;
    let db = cx.db.connection().await?;
    must_watch_over(&db, me, child).await?;
    let chats: Vec<(Chat, Option<Other>)> = db.all(&CHATS, [(&child, Type::INT8)]).await?;
    ok_with("channels", &chats.into_iter().map(|(chat, recipient)| Shown { chat, recipient }).collect::<Vec<_>>())
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Written {
        id: Id,
        channel_id: Id,
        author_id: Option<Id>,
        author_username: Option<String>,
        author_display_name: Option<String>,
        author_avatar_url: Option<String>,
        content: String,
        created_at: Millis,
        edited_at: Option<Millis>,
        deleted: bool,
    }
}

/// Also what was taken back or has disappeared: nothing can be hidden from a
/// guardian that way. What was encrypted before there was one stays so.
const WRITTEN: Query = Query {
    name: "what was written to a child",
    sql: "
SELECT m.id, m.channel_id, m.author_id, u.username AS author_username, u.display_name AS author_display_name, u.avatar_url AS author_avatar_url,
  m.content, m.created_at, m.edited_at, m.deleted_at IS NOT NULL AS deleted
FROM messages m LEFT JOIN users u ON u.id = m.author_id
WHERE m.channel_id = $1 AND m.id < $2 ORDER BY m.id DESC LIMIT $3",
};

/// Only of a chat in which the child is now.
pub async fn messages(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    struct Shown {
        #[serde(flatten)]
        message: Written,
        attachments: Vec<Attachment>,
    }
    let mut path = cx.path();
    let (child, chat) = (path.id("childId"), path.id("channelId"));
    path.done()?;
    let mut query = cx.query();
    let before = query.maybe_id("before").unwrap_or(Id(i64::MAX));
    let limit = query.maybe_number("limit", 1..=100).unwrap_or(50);
    query.done()?;

    let db = cx.db.connection().await?;
    must_watch_over(&db, me, child).await?;
    if !everyone_in(&db, chat).await?.contains(&child) {
        return Err(not_found("Channel"));
    }
    let messages: Vec<Written> = db.all(&WRITTEN, [(&chat, Type::INT8), (&before, Type::INT8), (&limit, Type::INT8)]).await?;
    let ids: Vec<Id> = messages.iter().map(|m| m.id).collect();
    let mut files = attachments(&db, &ids).await?;
    let shown = messages.into_iter().map(|message| Shown { attachments: files.remove(&message.id).unwrap_or_default(), message });
    ok_with("messages", &shown.collect::<Vec<_>>())
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Tie { #[serde(rename = "type")] kind: String, created_at: Millis }
}

/// Friends, those who asked or were asked, and those the child has blocked.
const TIES: Query = Query {
    name: "whom a child knows",
    sql: concat!(
        "
SELECT r.type::text AS kind, r.created_at, ",
        relative!(),
        "
FROM relationships r JOIN users u ON u.id = r.target_id AND u.deleted_at IS NULL
WHERE r.user_id = $1 ORDER BY r.created_at DESC, u.id"
    ),
};

pub async fn ties(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    struct Shown {
        #[serde(flatten)]
        tie: Tie,
        user: Relative,
    }
    let child = cx.path_id("childId")?;
    let db = cx.db.connection().await?;
    must_watch_over(&db, me, child).await?;
    let ties: Vec<(Tie, Relative)> = db.all(&TIES, [(&child, Type::INT8)]).await?;
    ok_with("relationships", &ties.into_iter().map(|(tie, user)| Shown { tie, user }).collect::<Vec<_>>())
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Server { id: Id, name: String, icon_url: Option<String>, blocked: bool }
}

/// Those they are in, and then those that they are kept out of: somebody has to
/// be able to lift that.
const SERVERS: Query = Query {
    name: "the servers of a child",
    sql: "
SELECT g.id, g.name, g.icon_url, b.guild_id IS NOT NULL AS blocked
FROM (SELECT guild_id, joined_at FROM guild_members WHERE user_id = $1) m
FULL JOIN (SELECT guild_id FROM child_blocked_guilds WHERE child_id = $1) b USING (guild_id)
JOIN guilds g ON g.id = guild_id AND g.deleted_at IS NULL
ORDER BY m.joined_at NULLS LAST, g.id",
};

pub async fn servers(cx: &Cx, me: Id) -> Answer {
    let child = cx.path_id("childId")?;
    let db = cx.db.connection().await?;
    must_watch_over(&db, me, child).await?;
    let servers: Vec<Server> = db.all(&SERVERS, [(&child, Type::INT8)]).await?;
    ok_with("guilds", &servers)
}

// ── Messages with a watched word in them ────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Flag {
        id: Id,
        message_id: Id,
        channel_id: Id,
        matched_word: String,
        direction: String,
        created_at: Millis,
        reviewed: bool,
        by_child: bool,
        snippet: Option<String>,
    }
}

/// Those that no guardian has seen yet.
const FLAGS: Query = Query {
    name: "flagged messages",
    sql: "
SELECT f.id, f.message_id, f.channel_id, f.matched_word, f.direction::text AS direction, f.created_at, false AS reviewed,
  m.author_id IS NOT DISTINCT FROM f.child_id AS by_child, nullif(m.content, '') AS snippet
FROM flagged_messages f JOIN messages m ON m.id = f.message_id
WHERE f.child_id = $1 AND f.reviewed_at IS NULL ORDER BY f.created_at DESC, f.id DESC LIMIT 100",
};

/// Of a snippet, as JavaScript counts.
const LONGEST: usize = 280;

pub async fn flags(cx: &Cx, me: Id) -> Answer {
    let child = cx.path_id("childId")?;
    let db = cx.db.connection().await?;
    must_watch_over(&db, me, child).await?;
    let mut flags: Vec<Flag> = db.all(&FLAGS, [(&child, Type::INT8)]).await?;
    for text in flags.iter_mut().filter_map(|f| f.snippet.as_mut()) {
        text.truncate(js::cut16(text, LONGEST).len());
    }
    ok_with("flags", &flags)
}

/// Somebody else's is no different from none: which messages are flagged is for
/// the guardians alone.
const SEEN: Query = Query {
    name: "a flag was seen",
    sql: concat!(
        "
UPDATE flagged_messages f SET reviewed_at = $3 FROM parent_child_links l JOIN users u ON u.id = l.child_id
WHERE f.id = $1 AND l.parent_id = $2 AND l.child_id = f.child_id AND ",
        guarded!("l", "u"),
        " RETURNING 1"
    ),
};

/// For all guardians of that child.
pub async fn seen(cx: &Cx, me: Id) -> Answer {
    let flag = cx.path_id("id")?;
    if cx.db.any(&SEEN, [(&flag, Type::INT8), (&me, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ)]).await? { just_ok() } else { Err(bad_request("Flag not found")) }
}
