//! An account is deleted. Its name stays, with what was written in direct
//! chats: those are the other's as well. All the rest goes, and the staff's
//! papers stay with them.

use super::server::{Closed, close, empty_soon};
use super::{AT_ONCE, take_some};
use crate::app::App;
use crate::calls::silence;
use crate::refusal::{Refusal, bad_request};
use crate::sessions::Ended;
use crate::{files, pets, sessions};
use std::sync::Arc;
use zk_core::db::{Failed, Millis, Query, Type, despite_deadlocks};
use zk_core::id::Id;
use zk_core::{hex, random, row};

const OWNS_A_SERVER: Query = Query { name: "owns a server", sql: "SELECT 1 FROM guilds WHERE owner_id = $1 AND deleted_at IS NULL LIMIT 1" };

/// Then they can't go yet: nobody could look after it. `remove` asks once more
/// at the end.
pub async fn owns_a_server(app: &App, who: Id) -> Result<bool, Failed> {
    app.db.any(&OWNS_A_SERVER, [(&who, Type::INT8)]).await
}

/// For good. Whoever asks for it has looked whether it may be.
pub async fn remove(app: &Arc<App>, who: Id) -> Result<(), Refusal> {
    empty_old_servers(app, who).await?;
    sessions::end_all(app, who, None).await?;
    silence(app, who).await?;
    let pictures = app.db.all(&PICTURES, [(&who, Type::INT8)]).await?;
    take_out_messages(app, who).await?;
    let since = despite_deadlocks(|| scrub(app, who)).await?.ok_or_else(|| bad_request("This account owns a server by now. Transfer or delete it first."))?;
    if !since.is_none() {
        since.tell(app).await;
    }
    drop_pets(app, who).await;
    files::remove(app, Vec::new(), pictures.into_iter().map(|Picture { url }| url).collect());
    // Until now, the token of a bot that wanted back in still worked.
    silence(app, who).await?;
    // What was on its way when it began has come in behind us.
    if let Err(why) = take_out_messages(app, who).await {
        log!(Warn, "purge: the last messages of an account were not looked for", userId = who, err = why.to_string());
    }
    Ok(())
}

row! {
    struct Picture { url: String }
}

const PICTURES: Query = Query {
    name: "pictures of a person",
    sql: "
SELECT url FROM (SELECT avatar_url FROM users WHERE id = $1 UNION ALL SELECT banner_url FROM users WHERE id = $1) pictures (url) WHERE url IS NOT NULL",
};

// ── Servers from before they were emptied ───────────────────────────────────

row! {
    struct Old { id: Id, name: String }
}

const OLD_SERVERS: Query = Query {
    name: "servers that were only marked as deleted",
    sql: "SELECT id, name FROM guilds g WHERE owner_id = $1 AND deleted_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM guild_removals WHERE guild_id = g.id)",
};
const HOLD_SERVER: Query = Query { name: "hold a deleted server", sql: "SELECT 1 FROM guilds WHERE id = $1 FOR NO KEY UPDATE" };

async fn empty_old_servers(app: &Arc<App>, who: Id) -> Result<(), Failed> {
    let old: Vec<Old> = app.db.all(&OLD_SERVERS, [(&who, Type::INT8)]).await?;
    let mut closed = Vec::new();
    for server in &old {
        closed.extend(despite_deadlocks(|| close_old(app, server)).await?);
    }
    if !closed.is_empty() {
        empty_soon(app, closed).await;
    }
    Ok(())
}

async fn close_old(app: &App, server: &Old) -> Result<Option<Closed>, Failed> {
    let tx = app.db.begin().await?;
    if !tx.any(&HOLD_SERVER, [(&server.id, Type::INT8)]).await? {
        return Ok(None);
    }
    let closed = close(&tx, server.id, &server.name).await?;
    tx.commit().await?;
    Ok(Some(closed))
}

// ── What they did in servers ────────────────────────────────────────────────

const WHERE_THEY_WROTE: Query = Query {
    name: "channels somebody wrote in",
    sql: "SELECT id FROM channels c WHERE guild_id IS NOT NULL AND EXISTS (SELECT 1 FROM messages WHERE channel_id = c.id AND author_id = $1) ORDER BY id",
};
const THEIR_NEWEST: Query = Query {
    name: "newest messages of somebody in a channel",
    sql: "SELECT id FROM messages WHERE channel_id = $1 AND author_id = $2 AND id < $3 ORDER BY id DESC LIMIT $4",
};
/// If theirs was the last one, it is the one before. The channel would stay
/// unread for good otherwise.
const STEP_BACK: Query = Query {
    name: "last message without somebody's",
    sql: "
UPDATE channels SET last_message_id = (
  SELECT max(id) FROM messages WHERE channel_id = $1 AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > now()) AND type <> 'system_pet'
) WHERE id = $1 AND last_message_id = $2",
};
const REMOVE_REACTIONS: Query = Query {
    name: "remove somebody's reactions",
    sql: "
DELETE FROM reactions r USING messages m, channels c
WHERE r.user_id = $1 AND m.id = r.message_id AND c.id = m.channel_id AND c.guild_id IS NOT NULL",
};
const REMOVE_VOTES: Query = Query { name: "remove somebody's votes", sql: "DELETE FROM poll_votes WHERE user_id = $1" };

async fn take_out_messages(app: &App, who: Id) -> Result<(), Failed> {
    let db = app.db.connection().await?;
    let channels: Vec<Id> = db.all_long(&WHERE_THEY_WROTE, [(&who, Type::INT8)]).await?;
    for channel in channels {
        let (mut newest, mut before) = (None, Id(i64::MAX));
        loop {
            let of = || [(&channel as _, Type::INT8), (&who as _, Type::INT8), (&before as _, Type::INT8), (&AT_ONCE as _, Type::INT8)];
            let (gone, their_files) = despite_deadlocks(|| take_some(app, &THEIR_NEWEST, of())).await?;
            files::delete(app, their_files).await;
            newest = newest.or(gone.first().copied());
            let Some(last) = gone.last() else { break };
            before = *last;
        }
        // The next message puts it right as well.
        if let Err(why) = db.run(&STEP_BACK, [(&channel, Type::INT8), (&newest, Type::INT8)]).await {
            log!(Warn, "purge: channel watermark rollback failed", err = why.to_string());
        }
    }
    for query in [&REMOVE_REACTIONS, &REMOVE_VOTES] {
        db.run_long(query, [(&who, Type::INT8)]).await?;
    }
    Ok(())
}

// ── Themselves ──────────────────────────────────────────────────────────────

/// What others change about somebody. They take the row they find here first,
/// and then write one that names the account, which waits for whoever holds
/// that. Of a friendship they take their own row first.
const TIES: [Query; 4] = [
    Query { name: "remove what others think of somebody", sql: "DELETE FROM relationships WHERE target_id = $1" },
    Query { name: "remove what somebody thinks of others", sql: "DELETE FROM relationships WHERE user_id = $1" },
    Query { name: "remove somebody from all servers", sql: "DELETE FROM guild_members WHERE user_id = $1" },
    Query { name: "remove all of somebody's roles", sql: "DELETE FROM member_roles WHERE user_id = $1" },
];
const HOLD: Query = Query { name: "hold an account that goes", sql: "SELECT 1 FROM users WHERE id = $1 FOR UPDATE" };

macro_rules! without {
    ($first:literal $whose:literal $(, $table:literal $theirs:literal)+ $(,)? ; $then:literal) => {
        concat!("WITH _", $first, " AS (DELETE FROM ", $first, " WHERE ", $whose, ")" $(, ", _", $table, " AS (DELETE FROM ", $table, " WHERE ", $theirs, ")")+, $then)
    };
}

/// All that is only theirs, and all that says who they were. Whoever deletes
/// one of two accounts deletes what is between them, too.
const SCRUB: Query = Query {
    name: "scrub an account",
    sql: without!(
        // How they sign in, and where they get notifications.
        "sessions" "user_id = $1",
        "apns_device_tokens" "user_id = $1",
        "push_subscriptions" "user_id = $1",
        "dropped_push_endpoints" "user_id = $1",
        "webauthn_credentials" "user_id = $1",
        "user_recovery_codes" "user_id = $1",
        "email_verifications" "user_id = $1",
        "email_change_requests" "user_id = $1",
        "password_resets" "user_id = $1",
        // What they had set, and did.
        "read_states" "user_id = $1",
        "saved_messages" "user_id = $1",
        "notification_overrides" "user_id = $1",
        "dm_notification_prefs" "user_id = $1",
        "dm_nicknames" "owner_id = $1",
        "user_achievements" "user_id = $1",
        "user_voice_stats" "user_id = $1",
        "pokes" "initiator_id = $1 OR recipient_id = $1",
        "poke_tallies" "initiator_id = $1 OR recipient_id = $1",
        "message_user_mentions" "user_id = $1",
        "subscriptions" "user_id = $1",
        "event_rsvps" "user_id = $1",
        "scheduled_messages" "author_id = $1",
        "voice_states" "user_id = $1",
        "stage_participants" "user_id = $1",
        // Guardians and children.
        "parent_child_links" "child_id = $1 OR parent_id = $1",
        "child_restrictions" "child_id = $1",
        "child_watch_words" "child_id = $1",
        "child_blocked_guilds" "child_id = $1",
        "child_requests" "child_id = $1 OR target_user_id = $1",
        "flagged_messages" "child_id = $1",
        "kept_restrictions" "user_id = $1",
        ; "
UPDATE users SET deleted_at = $2, updated_at = $2, email = $3, email_verified = false, email_proven_at = NULL, password_hash = '', date_of_birth = NULL,
  avatar_url = NULL, banner_url = NULL, bio = NULL, avatar_decoration = NULL, custom_status = NULL, custom_status_emoji = NULL, custom_status_expires_at = NULL,
  last_seen_at = NULL, locale = 'en-US', is_admin = false, is_moderator = false, staff_color = NULL, staff_glow = false, tag_label = NULL, tag_color = NULL,
  banned_at = NULL, banned_until = NULL,
  totp_secret = NULL, totp_enabled = false, totp_verified_at = NULL, totp_last_step = NULL, bot_token_hash = NULL, bot_event_url = NULL, bot_event_secret = NULL,
  guild_order = NULL, guild_folders = '[]', voice_prefs = '{}', mentions_cleared_message_id = NULL, public_key = NULL
WHERE id = $1"
    ),
};

/// Returns the sessions from after all had been ended. `None` if they have got a
/// server meanwhile: then nothing is done.
async fn scrub(app: &App, who: Id) -> Result<Option<Ended>, Failed> {
    let tx = app.db.begin().await?;
    for query in &TIES {
        tx.run(query, [(&who, Type::INT8)]).await?;
    }
    // Before everything of the account's own: that is the order in which the
    // two are taken everywhere else.
    tx.run(&HOLD, [(&who, Type::INT8)]).await?;
    // What was added in between. Whatever comes after this waits for us.
    for query in &TIES {
        tx.run(query, [(&who, Type::INT8)]).await?;
    }
    if tx.any(&OWNS_A_SERVER, [(&who, Type::INT8)]).await? {
        return Ok(None);
    }
    let since = sessions::end_all_in(&tx, who, None).await?;
    // Nobody can have two accounts with one address. If this one could be
    // foreseen, somebody could take it, and the account couldn't be deleted.
    let address = format!("deleted-{who}-{}@deleted.invalid", hex::of(&random::bytes::<12>()));
    tx.run_long(&SCRUB, [(&who as _, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ), (&address, Type::TEXT)]).await?;
    tx.commit().await?;
    Ok(Some(since))
}

// ── The pets of their chats ─────────────────────────────────────────────────

const PETS: Query = Query { name: "pets of somebody", sql: "SELECT channel_id AS id FROM dm_pets WHERE user_a_id = $1 OR user_b_id = $1" };

/// It would go on falling asleep, and run away in the end. Only now: an
/// invitation that was sent at the same moment is there, or was refused.
async fn drop_pets(app: &App, who: Id) {
    let dropped = async {
        let dms: Vec<Id> = app.db.all(&PETS, [(&who, Type::INT8)]).await?;
        for dm in dms {
            let gone = async { pets::clear_away(app, pets::begin(app, dm).await?, dm).await };
            if let Err(why) = gone.await {
                log!(Warn, "pet drop on account deletion failed", channelId = dm, err = why.to_string());
            }
        }
        Ok::<_, Failed>(())
    };
    if let Err(why) = dropped.await {
        log!(Warn, "pet cleanup on account deletion failed", userId = who, err = why.to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scene::Scene;
    use std::collections::BTreeSet;
    use tokio::join;

    /// What names an account and stays: the papers of the staff, what belongs to
    /// a server or to others as well, and the pets, which go last.
    const STAYS: [&str; 29] = [
        "audit_log_entries.actor_id",
        "bans.moderator_id",
        "bans.user_id",
        "bot_commands.bot_id",
        "channels.dm_owner_id",
        "dm_nicknames.target_id",
        "dm_pets.user_a_id",
        "dm_pets.user_b_id",
        "dm_recipients.user_id",
        "guild_emojis.uploaded_by",
        "guilds.owner_id",
        "invites.inviter_id",
        "messages.author_id",
        "reaction_roles.created_by",
        "reports.handled_by_id",
        "reports.reporter_id",
        "reports.target_user_id",
        "scheduled_events.creator_id",
        "security_banned_words.added_by",
        "security_events.actor_id",
        "security_events.user_id",
        "signup_codes.issuer_id",
        "staff_notes.author_id",
        "staff_notes.user_id",
        "stickers.uploaded_by",
        "subscriptions.gifted_by",
        "users.bot_owner_id",
        "webhooks.created_by",
        // Those in direct chats.
        "reactions.user_id",
    ];

    const REFERENCES: Query = Query {
        name: "all that names an account",
        sql: "
SELECT format('%s.%s', t.relname, a.attname) AS place FROM pg_constraint c
JOIN pg_class t ON t.oid = c.conrelid JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY (c.conkey)
WHERE c.contype = 'f' AND c.confrelid = 'users'::regclass",
    };

    row! {
        struct Reference { place: String }
    }

    /// Whoever adds a table has to say what becomes of it.
    #[tokio::test]
    async fn nothing_is_forgotten() {
        let Some(app) = App::for_tests() else { return };
        let all: Vec<Reference> = app.db.all(&REFERENCES, []).await.unwrap();
        assert!(all.len() > 60);
        let ours: Vec<&str> = TIES.iter().chain([&REMOVE_VOTES, &SCRUB]).flat_map(|query| query.sql.split("DELETE FROM ").skip(1)).collect();
        let goes = |place: &str| {
            let (table, column) = place.split_once('.').unwrap();
            ours.iter().any(|which| which.strip_prefix(table).is_some_and(|whose| whose.starts_with(" WHERE ") && whose.contains(&format!("{column} = $1"))))
        };
        let stays: BTreeSet<&str> = all.iter().map(|one| &*one.place).filter(|place| !goes(place)).collect();
        assert_eq!(stays, BTreeSet::from(STAYS));
    }

    const GONE: [&str; 2] = ["DELETE FROM relationships WHERE user_id IN (7801, 7802)", "DELETE FROM users WHERE id IN (7801, 7802)"];
    const THERE: [&str; 1] =
        ["INSERT INTO users (id, username, display_name, email, password_hash) VALUES (7801, 'zk_goes', 'G', 'zk7801@zk.invalid', 'x'), (7802, 'zk_asks', 'A', 'zk7802@zk.invalid', 'x')"];
    const LEFT: Query = Query {
        name: "test",
        sql: "
SELECT username || ' ' || (email LIKE 'deleted-7801-%') || ' ' || (deleted_at IS NOT NULL) || ' ' || (SELECT count(*) FROM relationships WHERE 7801 IN (user_id, target_id)) AS place
FROM users WHERE id = 7801",
    };

    /// Whoever adds something to an account has a lock on it, and we don't see
    /// that before they are done.
    #[tokio::test]
    async fn what_comes_in_that_moment_goes_too() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let asks = "INSERT INTO relationships (user_id, target_id, type) VALUES (7802, 7801, 'outgoing_request'), (7801, 7802, 'incoming_request')";
        let both = async { join!(scrub(&scene.app, Id(7801)), scrub(&scene.app, Id(7801))) };
        let (one, other) = scene.meanwhile(&[asks], both).await;
        assert!([one, other].into_iter().all(|since| since.unwrap().unwrap().is_none()));
        let left: Option<Reference> = scene.app.db.one(&LEFT, []).await.unwrap();
        assert_eq!(left.unwrap().place, "zk_goes true true 0");
        scene.ends().await;
    }

    const SERVER_GONE: [&str; 2] = ["DELETE FROM guilds WHERE id = 7811", "DELETE FROM users WHERE id IN (7803, 7804)"];
    const SERVER: [&str; 4] = [
        "INSERT INTO users (id, username, display_name, email, password_hash) SELECT n, 'zk' || n, 'P', n || '@zk.invalid', 'x' FROM (VALUES (7803), (7804)) people (n)",
        "INSERT INTO guilds (id, name, owner_id) VALUES (7811, 'g', 7804)",
        "INSERT INTO channels (id, guild_id, type, name) VALUES (7812, 7811, 'guild_text', 'c')",
        "INSERT INTO guild_members (guild_id, user_id) VALUES (7811, 7803)",
    ];
    const SAYS: &str = "INSERT INTO messages (id, channel_id, author_id, content) VALUES (7831, 7812, 7803, 'late')";
    const SAID: Query = Query { name: "test", sql: "SELECT 1 FROM messages WHERE id = 7831" };

    /// Their messages are gone by then, and the account is still there.
    #[tokio::test]
    async fn what_they_say_before_the_end_goes_too() {
        let Some(scene) = Scene::with(&SERVER_GONE, &SERVER).await else { return };
        scene.run(&["BEGIN", "SELECT 1 FROM guild_members WHERE user_id = 7803 FOR UPDATE"]).await;
        let speaks = async {
            scene.waited_for().await;
            scene.run(&[SAYS, "COMMIT"]).await;
        };
        join!(remove(&scene.app, Id(7803)), speaks).0.unwrap();
        assert!(!scene.app.db.any(&SAID, []).await.unwrap());
        scene.ends().await;
    }

    const SIGNED_IN: [&str; 2] = [
        "INSERT INTO users (id, username, display_name, email, password_hash) VALUES (7805, 'zk7805', 'P', '7805@zk.invalid', 'x')",
        "INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at) VALUES (7821, 7805, 'zk7821', now() + interval '1 day')",
    ];

    #[tokio::test]
    async fn a_new_session_is_ended_too() {
        let Some(scene) = Scene::with(&["DELETE FROM users WHERE id = 7805"], &SIGNED_IN).await else { return };
        assert!(!scrub(&scene.app, Id(7805)).await.unwrap().unwrap().is_none());
        assert!(scrub(&scene.app, Id(7805)).await.unwrap().unwrap().is_none());
        scene.ends().await;
    }

    const OWNER_GONE: [&str; 2] = ["DELETE FROM guilds WHERE id = 7813", "DELETE FROM users WHERE id = 7806"];
    const OWNER: &str = "INSERT INTO users (id, username, display_name, email, password_hash) VALUES (7806, 'zk7806', 'P', '7806@zk.invalid', 'x')";
    const THEIR_SERVER: &str = "INSERT INTO guilds (id, name, owner_id) VALUES (7813, 'g', 7806)";
    const STAYED: Query = Query { name: "test", sql: "SELECT 1 FROM users WHERE id = 7806 AND deleted_at IS NULL" };

    #[tokio::test]
    async fn whoever_got_a_server_meanwhile_stays() {
        let Some(scene) = Scene::with(&OWNER_GONE, &[OWNER]).await else { return };
        let refused = scene.meanwhile(&[THEIR_SERVER], remove(&scene.app, Id(7806))).await.unwrap_err();
        assert_eq!(refused.status.as_u16(), 400);
        assert!(scene.app.db.any(&STAYED, []).await.unwrap());
        scene.ends().await;
    }
}
