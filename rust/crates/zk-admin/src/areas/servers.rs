//! The servers on this instance, for its staff (apps/api/src/routes/admin.ts).
//!
//! They see what is in one without being in it, also what few of its members
//! may see: what somebody has reported may be just there. Nobody in it notices,
//! but a look leaves a line for the others.

use crate::refusal::not_found;
use crate::removing::server::{Closed, close, finish};
use crate::request::{Answer, Cx, just_ok, ok, ok_with};
use crate::routes::{Route, routes};
use crate::staff::{Staff, said, staff};
use serde::Serialize;
use tokio::try_join;
use zk_app::for_staff::Event;
use zk_app::lists::grouped;
use zk_app::messages::{Attachment, attachments};
use zk_app::there;
use zk_core::db::{Failed, Millis, Query, Type, despite_deadlocks, literal};
use zk_core::id::Id;
use zk_core::{js, row};

pub static ROUTES: &[Route] = routes![
    GET "/api/v1/admin/guilds" => staff(list),
    GET "/api/v1/admin/guilds/:id/peek" => staff(look),
    DELETE "/api/v1/admin/guilds/:id" => staff(remove),
    GET "/api/v1/admin/channels/:id/peek/messages" => staff(messages),
];

// ── All of them ─────────────────────────────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Server {
        id: Id,
        name: String,
        icon_url: Option<String>,
        owner_id: Id,
        created_at: Millis,
        member_count: i64,
    }
}

row! {
    #[derive(Serialize)]
    struct Shared { discoverable: bool }
}

macro_rules! servers {
    ($more:literal) => {
        concat!(
            "SELECT id, name, icon_url, owner_id, created_at, (SELECT count(*) FROM guild_members WHERE guild_id = g.id) AS member_count",
            $more,
            " FROM guilds g WHERE deleted_at IS NULL"
        )
    };
}

const LIST: Query = Query { name: "servers for the staff", sql: concat!(servers!(", discoverable"), " AND ($1::text IS NULL OR name ILIKE $1) ORDER BY id DESC LIMIT $2") };

/// The newest first.
async fn list(cx: &Cx, _: Staff) -> Answer {
    #[derive(Serialize)]
    struct Listed {
        #[serde(flatten)]
        server: Server,
        #[serde(flatten)]
        shared: Shared,
    }
    let mut query = cx.query();
    let words = query.maybe_text("q", 0..=100);
    let limit = query.maybe_number("limit", 1..=500).unwrap_or(50);
    query.done()?;
    let words = words.as_deref().map(js::trim).filter(|w| !w.is_empty()).map(|w| format!("%{}%", literal(w)));
    // For some words it has to look at every one.
    let db = if words.is_some() { &cx.searches } else { &cx.db }.connection().await?;
    let servers: Vec<(Server, Shared)> = db.all(&LIST, [(&words, Type::TEXT), (&limit, Type::INT8)]).await?;
    ok_with("guilds", &servers.into_iter().map(|(server, shared)| Listed { server, shared }).collect::<Vec<_>>())
}

// ── What is in one ──────────────────────────────────────────────────────────

const SERVER: Query = Query { name: "a server for the staff", sql: concat!(servers!(""), " AND id = $1") };

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Channel {
        id: Id,
        guild_id: Id,
        parent_id: Option<Id>,
        #[serde(rename = "type")]
        kind: String,
        name: Option<String>,
        topic: Option<String>,
        position: i32,
        nsfw: bool,
    }
}

const CHANNELS: Query = Query {
    name: "the channels of a server for the staff",
    sql: "SELECT id, guild_id, parent_id, type::text AS kind, name, topic, position, nsfw FROM channels WHERE guild_id = $1 AND deleted_at IS NULL ORDER BY position, id",
};

async fn look(cx: &Cx, me: Staff) -> Answer {
    #[derive(Serialize)]
    struct Inside {
        guild: Server,
        channels: Vec<Channel>,
    }
    let guild = cx.path_id("id")?;
    let db = cx.db.connection().await?;
    let (server, channels) = try_join!(db.one(&SERVER, [(&guild, Type::INT8)]), db.all(&CHANNELS, [(&guild, Type::INT8)]))?;
    let server: Server = server.ok_or_else(|| not_found("Guild"))?;
    if cx.stays_ours() {
        let line = format!("Observed server \"{}\"", server.name);
        said(Event { guild: Some(guild), ..me.did("staff_observe", &line) }.note(cx, &db).await);
    }
    ok(&Inside { guild: server, channels })
}

row! {
    struct Kind { kind: String }
}

/// Nothing between two people or in a group of theirs, and not even that it is
/// there.
const KIND: Query = Query {
    name: "what kind of channel of a server",
    sql: "SELECT type::text AS kind FROM channels WHERE id = $1 AND guild_id IS NOT NULL AND type NOT IN ('dm', 'group_dm') AND deleted_at IS NULL",
};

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
        has_reply: bool,
        has_forward: bool,
        has_sticker: bool,
    }
}

const WRITTEN: Query = Query {
    name: "what was written, for the staff",
    sql: concat!(
        "
SELECT m.id, m.channel_id, m.author_id, u.username AS author_username, u.display_name AS author_display_name, u.avatar_url AS author_avatar_url,
  m.content, m.created_at, m.edited_at, m.reply_to_id IS NOT NULL AS has_reply, m.forwarded_from_message_id IS NOT NULL AS has_forward, m.sticker_id IS NOT NULL AS has_sticker
FROM messages m LEFT JOIN users u ON u.id = m.author_id
WHERE m.channel_id = $1 AND m.id < $2 AND ",
        there!("m"),
        " ORDER BY m.id DESC LIMIT $3"
    ),
};

row! {
    #[derive(Serialize)]
    struct Reaction {
        #[serde(skip)]
        message_id: Id,
        emoji: String,
        count: i64,
    }
}

/// As in the chat, in the order in which each emoji was first used. But not by
/// whom.
const REACTIONS: Query = Query {
    name: "reactions for the staff",
    sql: "
SELECT message_id, emoji, count(*) AS count FROM reactions WHERE message_id = ANY($1) GROUP BY message_id, emoji
ORDER BY min(created_at), (array_agg(user_id ORDER BY created_at, user_id))[1], emoji",
};

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Page {
    messages: Vec<Shown>,
    voice_channel: bool,
}

#[derive(Serialize)]
struct Shown {
    #[serde(flatten)]
    message: Written,
    attachments: Vec<Attachment>,
    reactions: Vec<Reaction>,
}

/// Leaves no line: the one for the server says it, and there would be one for
/// each channel somebody clicks on.
async fn messages(cx: &Cx, _: Staff) -> Answer {
    let channel = cx.path_id("id")?;
    let mut query = cx.query();
    let before = query.maybe_id("before").unwrap_or(Id(i64::MAX));
    let limit = query.maybe_number("limit", 1..=100).unwrap_or(50);
    query.done()?;
    let db = cx.db.connection().await?;
    let Some(Kind { kind }) = db.one(&KIND, [(&channel, Type::INT8)]).await? else { return Err(not_found("Channel")) };
    if ["guild_voice", "guild_stage"].contains(&kind.as_str()) {
        return ok(&Page { voice_channel: true, ..Page::default() });
    }
    let messages: Vec<Written> = db.all(&WRITTEN, [(&channel, Type::INT8), (&before, Type::INT8), (&limit, Type::INT8)]).await?;
    let ids: Vec<Id> = messages.iter().map(|m| m.id).collect();
    let (mut files, reactions) = try_join!(attachments(&db, &ids), db.all(&REACTIONS, [(&ids, Type::INT8_ARRAY)]))?;
    let mut reactions = grouped(reactions, |r: &Reaction| r.message_id);
    let messages = messages.into_iter().map(|message| Shown {
        attachments: files.remove(&message.id).unwrap_or_default(),
        reactions: reactions.remove(&message.id).unwrap_or_default(),
        message,
    });
    ok(&Page { messages: messages.collect(), ..Page::default() })
}

// ── One is deleted ──────────────────────────────────────────────────────────

row! {
    struct Name { name: String }
}

const HOLD: Query = Query { name: "hold a server for the staff", sql: "SELECT name FROM guilds WHERE id = $1 AND deleted_at IS NULL FOR NO KEY UPDATE" };

async fn remove(cx: &Cx, me: Staff) -> Answer {
    let guild = cx.path_id("id")?;
    let closed = despite_deadlocks(|| close_it(cx, me, guild)).await?;
    finish(&cx.app(), closed.ok_or_else(|| not_found("Guild"))?).await;
    just_ok()
}

async fn close_it(cx: &Cx, me: Staff, guild: Id) -> Result<Option<Closed>, Failed> {
    let tx = cx.db.begin().await?;
    let Some(Name { name }) = tx.one(&HOLD, [(&guild, Type::INT8)]).await? else { return Ok(None) };
    // First: every line about the server gets its name when it is closed.
    let line = format!("Deleted server \"{name}\"");
    said(tx.attempt(Event { guild: Some(guild), ..me.did("staff_guild_delete", &line) }.note(cx, &tx)).await);
    let closed = close(&tx, guild, &name).await?;
    tx.commit().await?;
    Ok(Some(closed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::somebody::{gone, somebody, there_is};
    use serde_json::json;
    use zk_app::scene::Scene;

    const GONE: [&str; 2] = ["DELETE FROM guilds WHERE id = 7361", gone!(7360, 7360)];
    const THERE: [&str; 2] = [somebody!(7360, "is_admin" "true"), "INSERT INTO guilds (id, name, owner_id) VALUES (7361, 'x', 7360)"];
    const ME: Staff = Staff { who: Id(7360), is_admin: true };

    #[tokio::test]
    async fn a_look_leaves_no_line_if_node_answers() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        for is_left_to_node in [true, false] {
            let cx = scene.asked(&[("id", Id(7361))], &json!({}));
            if is_left_to_node {
                assert!(cx.leave_to_node());
            }
            assert!(look(&cx, ME).await.is_ok());
            let line = "SELECT FROM security_events WHERE actor_id = 7360 AND guild_id = 7361 AND kind = 'staff_observe' HAVING count(*) = 1";
            assert_eq!(there_is(&scene, line).await, !is_left_to_node);
        }
        scene.ends().await;
    }

    /// Somebody else was a moment faster. Nobody is to read that both did it.
    #[tokio::test]
    async fn only_one_of_two_has_deleted_it() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let cx = scene.asked(&[("id", Id(7361))], &json!({}));
        let refused = scene.meanwhile(&["UPDATE guilds SET deleted_at = now() WHERE id = 7361"], remove(&cx, ME)).await.err().unwrap();
        assert_eq!(refused.status, 404);
        assert!(!there_is(&scene, "SELECT 1 FROM security_events WHERE actor_id = 7360").await);
        scene.ends().await;
    }
}
