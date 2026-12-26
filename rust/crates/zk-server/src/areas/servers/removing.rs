//! A server is deleted. It is gone for everyone in one short step, and what was
//! in it goes after that in many small ones: a big server takes minutes, and
//! nobody else is to wait for it. apps/api/src/services/purge.ts does the same,
//! and finishes what is left when this program has to stop.

use super::changes::{HOLD, must_be_theirs};
use crate::app::App;
use crate::calls::{end_all_in_server, has_left};
use crate::files;
use crate::refusal::Refusal;
use crate::request::{Answer, Cx, just_ok};
use crate::servers::deleted;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;
use tokio::time::timeout;
use zk_core::bus::Audience;
use zk_core::db::{Failed, Millis, Query, Type, despite_deadlocks};
use zk_core::id::Id;
use zk_core::row;

/// So long its owner waits for it to be empty.
const SOON: Duration = Duration::from_secs(5);
/// So many messages go in one step.
const AT_ONCE: i64 = 500;

row! {
    struct Picture { url: String }
}

pub async fn remove(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let pictures = despite_deadlocks(|| close(cx, guild, me)).await??;
    let app = cx.app();
    end_calls(&app, guild).await;
    deleted(cx, guild);
    timeout(SOON, cx.tasks.run(empty(app, guild, pictures))).await.ok();
    just_ok()
}

// ── Gone for everyone ───────────────────────────────────────────────────────

/// Whoever is reported could otherwise make that go away together with the
/// server.
const REMEMBER: Query = Query {
    name: "remember a server",
    sql: "
WITH note AS (INSERT INTO security_events (id, kind, actor_id, guild_id, guild_name, detail) VALUES ($1, 'guild_self_delete', $2, $3, $4, $5)),
reported AS (UPDATE reports SET guild_name = $4 WHERE guild_id = $3)
UPDATE security_events SET guild_name = $4 WHERE guild_id = $3",
};

/// The channels too: a webhook writes without being a member.
const CLOSE: Query = Query {
    name: "close a server for good",
    sql: "
WITH server AS (UPDATE guilds SET deleted_at = $2 WHERE id = $1),
begun AS (INSERT INTO guild_removals (guild_id) VALUES ($1) ON CONFLICT DO NOTHING)
UPDATE channels SET deleted_at = $2 WHERE guild_id = $1 AND deleted_at IS NULL",
};

/// Every right in a server comes from being in it.
const LET_EVERYONE_GO: Query = Query {
    name: "let everyone go",
    sql: "WITH gone AS (DELETE FROM guild_members WHERE guild_id = $1 RETURNING avatar_url) SELECT DISTINCT avatar_url AS url FROM gone WHERE avatar_url IS NOT NULL",
};

/// The pictures that its members had there.
async fn close(cx: &Cx, guild: Id, me: Id) -> Result<Result<Vec<Picture>, Refusal>, Failed> {
    let tx = cx.db.begin().await?;
    // Before the members: whoever comes in at this moment looks at this row at
    // the end (joining.rs), and one waits for the other.
    let server = match must_be_theirs(tx.one(&HOLD, [(&guild, Type::INT8)]).await?, me, "Only the owner can delete a guild") {
        Ok(server) => server,
        Err(refusal) => return Ok(Err(refusal)),
    };
    let detail = format!("Server \"{}\" ({guild}) deleted by its owner", server.name);
    let note = [
        (&cx.ids.next() as _, Type::INT8),
        (&me as _, Type::INT8),
        (&guild as _, Type::INT8),
        (&server.name as _, Type::TEXT),
        (&detail as _, Type::TEXT),
    ];
    tx.run(&REMEMBER, note).await?;
    tx.run(&CLOSE, [(&guild, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    let pictures = tx.all_long(&LET_EVERYONE_GO, [(&guild, Type::INT8)]).await?;
    tx.commit().await?;
    Ok(Ok(pictures))
}

/// Only now, when nobody can come in any more. With the event each app ends its
/// call: people would go on talking in a server that is no more.
async fn end_calls(app: &Arc<App>, guild: Id) {
    let seats = async { end_all_in_server(app, &app.db.connection().await?, guild).await };
    match seats.await {
        Ok(seats) => {
            for seat in seats {
                let whoever_sees_it = Audience::Channel { channel_id: seat.channel_id, guild_id: Some(guild), but_not: None };
                app.publish("VOICE_STATE_UPDATE", &whoever_sees_it, &has_left(seat));
            }
        }
        Err(why) => log!(Error, "cannot end the calls of a deleted server", guildId = guild, err = why.to_string()),
    }
}

// ── And then its content ────────────────────────────────────────────────────

/// One server at a time, however many are deleted.
static IN_LINE: Mutex<()> = Mutex::const_new(());

async fn empty(app: Arc<App>, guild: Id, pictures: Vec<Picture>) {
    let _turn = IN_LINE.lock().await;
    if let Err(why) = take_out(&app, guild, pictures).await {
        log!(Warn, "a deleted server is not empty yet", guildId = guild, err = why.to_string());
    }
}

const PICTURES: Query = Query {
    name: "all pictures of a server",
    sql: "
SELECT url FROM (
  SELECT icon_url FROM guilds WHERE id = $1 UNION ALL SELECT banner_url FROM guilds WHERE id = $1
  UNION ALL SELECT url FROM guild_emojis WHERE guild_id = $1 UNION ALL SELECT url FROM stickers WHERE guild_id = $1
  UNION ALL SELECT avatar_url FROM webhooks WHERE guild_id = $1
) pictures (url) WHERE url IS NOT NULL",
};

const CHANNELS: Query = Query { name: "all channels of a server", sql: "SELECT id FROM channels WHERE guild_id = $1 ORDER BY id DESC" };
const REMOVE_CHANNEL: Query = Query { name: "remove a channel", sql: "DELETE FROM channels WHERE id = $1" };
/// With all that is left of it: its roles, its log and so on.
const REMOVE: Query = Query { name: "remove a server", sql: "DELETE FROM guilds WHERE id = $1" };

async fn take_out(app: &Arc<App>, guild: Id, mut pictures: Vec<Picture>) -> Result<(), Failed> {
    // Before the channels: a webhook goes with its own.
    pictures.extend(app.db.all(&PICTURES, [(&guild, Type::INT8)]).await?);
    let (mut messages, mut files) = (0, 0);
    // The newest first: a thread goes before its channel, and a reply before
    // what it answers. The other way round each would first be made to point
    // nowhere.
    let channels: Vec<Id> = app.db.all(&CHANNELS, [(&guild, Type::INT8)]).await?;
    for channel in channels {
        // Else each step would first go past all that is deleted already.
        let mut before = Id(i64::MAX);
        loop {
            if app.tasks.are_to_end() {
                return Ok(());
            }
            let (gone, their_files) = despite_deadlocks(|| take_some(app, channel, before)).await?;
            messages += gone.len();
            files += their_files.len();
            files::delete(app, their_files).await;
            let Some(last) = gone.last() else { break };
            before = *last;
        }
        despite_deadlocks(|| take_one(app, &REMOVE_CHANNEL, channel)).await?;
    }
    despite_deadlocks(|| take_one(app, &REMOVE, guild)).await?;
    log!(Info, "guild purged", guildId = guild, messages = messages, files = files);
    files::remove(app, Vec::new(), pictures.into_iter().map(|p| p.url).collect());
    Ok(())
}

const SOME: Query = Query { name: "some messages of a channel", sql: "SELECT id FROM messages WHERE channel_id = $1 AND id < $2 ORDER BY id DESC LIMIT $3" };
const THEIR_FILES: Query = Query { name: "files of messages", sql: "SELECT id FROM attachments WHERE message_id = ANY($1)" };
const REMOVE_THEM: Query = Query { name: "remove messages", sql: "DELETE FROM messages WHERE id = ANY($1)" };

/// The newest messages from before `before`, and the files that were with them.
async fn take_some(app: &App, channel: Id, before: Id) -> Result<(Vec<Id>, Vec<Id>), Failed> {
    let tx = app.db.begin().await?;
    let messages: Vec<Id> = tx.all(&SOME, [(&channel, Type::INT8), (&before, Type::INT8), (&AT_ONCE, Type::INT8)]).await?;
    if messages.is_empty() {
        return Ok((messages, Vec::new()));
    }
    let files = tx.all(&THEIR_FILES, [(&messages, Type::INT8_ARRAY)]).await?;
    tx.run_long(&REMOVE_THEM, [(&messages, Type::INT8_ARRAY)]).await?;
    tx.commit().await?;
    Ok((messages, files))
}

async fn take_one(app: &App, query: &Query, id: Id) -> Result<(), Failed> {
    let tx = app.db.begin().await?;
    tx.run_long(query, [(&id, Type::INT8)]).await?;
    tx.commit().await
}
