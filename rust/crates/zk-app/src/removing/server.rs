//! A server is gone for everyone in one short step, and what was in it goes
//! after that in many small ones: a big server takes minutes, and nobody else
//! is to wait for it. If the program has to stop in between, a job finishes what
//! is left.

use super::{AT_ONCE, take_some};
use crate::app::App;
use crate::calls::{end_all_in_server, has_left};
use crate::files;
use crate::refusal::Refusal;
use crate::servers::deleted;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;
use tokio::time::timeout;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Millis, Query, Type, despite_deadlocks};
use zk_core::id::Id;
use zk_core::row;

/// So long somebody waits for it to be empty.
const SOON: Duration = Duration::from_secs(5);

row! {
    struct Picture { url: String }
}

/// Nobody can come in any more. Not empty yet.
pub struct Closed {
    guild: Id,
    /// Those that its members had there.
    pictures: Vec<Picture>,
}

// ── Gone for everyone ───────────────────────────────────────────────────────

/// Whoever is reported could otherwise make that go away together with the
/// server.
const REMEMBER: Query = Query {
    name: "remember a server",
    sql: "
WITH reported AS (UPDATE reports SET guild_name = $2 WHERE guild_id = $1)
UPDATE security_events SET guild_name = $2 WHERE guild_id = $1",
};

/// The channels too: a webhook writes without being a member.
const CLOSE: Query = Query {
    name: "close a server for good",
    sql: "
WITH server AS (UPDATE guilds SET deleted_at = coalesce(deleted_at, $2) WHERE id = $1),
begun AS (INSERT INTO guild_removals (guild_id) VALUES ($1) ON CONFLICT DO NOTHING)
UPDATE channels SET deleted_at = $2 WHERE guild_id = $1 AND deleted_at IS NULL",
};

/// Every right in a server comes from being in it.
const LET_EVERYONE_GO: Query = Query {
    name: "let everyone go",
    sql: "WITH gone AS (DELETE FROM guild_members WHERE guild_id = $1 RETURNING avatar_url) SELECT DISTINCT avatar_url AS url FROM gone WHERE avatar_url IS NOT NULL",
};

/// In a transaction that holds its row, before anything else: whoever comes in
/// at this moment looks at that at the end (joining.rs), and one waits for the
/// other.
pub async fn close(tx: &Connection, guild: Id, name: &str) -> Result<Closed, Failed> {
    tx.run(&REMEMBER, [(&guild, Type::INT8), (&name, Type::TEXT)]).await?;
    tx.run(&CLOSE, [(&guild, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    Ok(Closed { guild, pictures: tx.all_long(&LET_EVERYONE_GO, [(&guild, Type::INT8)]).await? })
}

/// Tells everyone, and empties it. A big one goes on by itself after a while.
pub async fn finish(app: &Arc<App>, closed: Closed) {
    end_calls(app, closed.guild).await;
    deleted(app, closed.guild);
    empty_soon(app, vec![closed]).await;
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

pub async fn empty_soon(app: &Arc<App>, closed: Vec<Closed>) {
    let all = app.clone();
    let emptied = app.tasks.run(async move {
        for Closed { guild, pictures } in closed {
            let _turn = IN_LINE.lock().await;
            if let Err(why) = take_out(&all, guild, pictures).await {
                log!(Warn, "a deleted server is not empty yet", guildId = guild, err = why.to_string());
            }
        }
    });
    timeout(SOON, emptied).await.ok();
}

const LEFT: Query = Query {
    name: "servers that should be empty by now",
    sql: "SELECT guild_id AS id FROM guild_removals WHERE begun_at < now() - interval '1 hour' ORDER BY begun_at, guild_id",
};

/// Those whose program ended before they were.
pub async fn empty_all(app: &Arc<App>) -> Result<(), Refusal> {
    let left: Vec<Id> = app.db.all(&LEFT, []).await?;
    for guild in left {
        let _turn = IN_LINE.lock().await;
        // None is in the way of the others.
        if let Err(why) = take_out(app, guild, Vec::new()).await {
            log!(Warn, "a deleted server is still not empty", guildId = guild, err = why.to_string());
        }
    }
    Ok(())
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
const NEWEST: Query =
    Query { name: "newest messages of a channel", sql: "SELECT id FROM messages WHERE channel_id = $1 AND id < $2 ORDER BY id DESC LIMIT $3" };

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
            let some = || take_some(app, &NEWEST, [(&channel, Type::INT8), (&before, Type::INT8), (&AT_ONCE, Type::INT8)]);
            let (gone, their_files) = despite_deadlocks(some).await?;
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

async fn take_one(app: &App, query: &Query, id: Id) -> Result<(), Failed> {
    let tx = app.db.begin().await?;
    tx.run_long(query, [(&id, Type::INT8)]).await?;
    tx.commit().await
}
