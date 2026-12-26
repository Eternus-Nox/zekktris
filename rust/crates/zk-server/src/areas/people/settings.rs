//! How people have set things up for themselves.

use crate::changes::Changes;
use crate::refusal::Refusal;
use crate::request::{Answer, Cx, With, just_ok, ok_with};
use crate::rights::{must_belong, seen};
use crate::rules::{Fields, Given, Notes, list, list_or, object, one_of, or_null, pattern, record, text_as};
use serde::Serialize;
use std::collections::HashSet;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Json, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::{js, row};

/// All of it is in the row of the person.
const SET: Query = Query {
    name: "set up",
    sql: "
UPDATE users u SET (guild_order, guild_folders, voice_prefs, updated_at) =
  (SELECT guild_order, guild_folders, voice_prefs, $3::timestamptz FROM jsonb_populate_record(u, $2))
WHERE id = $1 AND deleted_at IS NULL",
};

async fn set(db: &Connection, me: Id, name: &str, value: &impl Serialize) -> Result<(), Refusal> {
    let mut changes = Changes::default();
    changes.set(name, Some(value));
    Ok(db.run(&SET, [(&me, Type::INT8), (&changes.columns(), Type::JSONB), (&Millis::now(), Type::TIMESTAMPTZ)]).await?)
}

// ── Voice ───────────────────────────────────────────────────────────────────

row! {
    struct VoicePrefs { voice_prefs: Json }
}

const VOICE_PREFS: Query = Query {
    name: "voice prefs",
    sql: "SELECT coalesce((SELECT voice_prefs FROM users WHERE id = $1 AND deleted_at IS NULL), '{}') AS voice_prefs",
};

pub async fn voice_prefs(cx: &Cx, me: Id) -> Answer {
    let found: Vec<VoicePrefs> = cx.db.all(&VOICE_PREFS, [(&me, Type::INT8)]).await?;
    ok_with("voicePrefs", &found.first().map(|f| &f.voice_prefs))
}

/// In units of JavaScript, as JSON.
const LARGEST_VOICE_PREFS: usize = 32_768;

/// Whatever the apps want to find there again.
pub async fn set_voice_prefs(cx: &Cx, me: Id) -> Answer {
    let mut body = cx.body().await?;
    let prefs = body.must("voicePrefs", |value, notes| {
        let prefs = Json::from(&record(value, notes));
        if js::len16(prefs.0.get()) > LARGEST_VOICE_PREFS {
            notes.wrong("custom", "Voice prefs payload too large (max 32 KB)");
        }
        prefs
    });
    body.done()?;
    set(&cx.db.connection().await?, me, "voicePrefs", &prefs).await?;
    ok_with("voicePrefs", &prefs)
}

// ── Notifications ───────────────────────────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct NotificationSetting { target_type: String, target_id: Id, level: String }
}

const NOTIFICATION_SETTINGS: Query = Query {
    name: "notification settings",
    sql: "
SELECT o.target_type::text AS target_type, o.target_id, o.level::text AS level
FROM notification_overrides o WHERE o.user_id = $1 ORDER BY o.target_type, o.target_id",
};

/// Where they want to hear more or less than usual.
pub async fn notifications(cx: &Cx, me: Id) -> Answer {
    let settings: Vec<NotificationSetting> = cx.db.all(&NOTIFICATION_SETTINGS, [(&me, Type::INT8)]).await?;
    ok_with("overrides", &settings)
}

const SET_NOTIFICATIONS: Query = Query {
    name: "set notifications",
    sql: "
INSERT INTO notification_overrides (user_id, target_type, target_id, level) VALUES ($1, $2::notification_target, $3, $4::notification_level)
ON CONFLICT (user_id, target_type, target_id) DO UPDATE SET level = excluded.level, updated_at = $5",
};
const AS_USUAL: Query = Query {
    name: "notifications as usual",
    sql: "DELETE FROM notification_overrides WHERE user_id = $1 AND target_type = $2::notification_target AND target_id = $3",
};

/// Null is what is usual there. More or less only where they are: a row for
/// each id that somebody makes up would be without end.
pub async fn set_notifications(cx: &Cx, me: Id) -> Answer {
    let mut body = cx.body().await?;
    let kind = body.must("targetType", one_of(&["guild", "channel"]));
    let target = body.id("targetId");
    let level = body.must("level", or_null(one_of(&["all", "mentions", "nothing"])));
    body.done()?;
    let db = cx.db.connection().await?;
    match (level, kind) {
        (None, _) => {}
        (Some(_), "guild") => must_belong(&db, target, me).await?,
        (Some(_), _) => seen(&db, target, me).await.map(drop)?,
    }
    let (me, kind, target) = ((&me as _, Type::INT8), (&kind as _, Type::TEXT), (&target as _, Type::INT8));
    match level {
        Some(level) => db.run(&SET_NOTIFICATIONS, [me, kind, target, (&level, Type::TEXT), (&Millis::now(), Type::TIMESTAMPTZ)]).await?,
        None => db.run(&AS_USUAL, [me, kind, target]).await?,
    }
    just_ok()
}

// ── The bar with the servers ────────────────────────────────────────────────

const MOST_SERVERS: usize = 500;
const MOST_FOLDERS: usize = 50;

row! {
    struct Own { guild_id: Id }
}

const OWN: Query = Query { name: "own servers", sql: "SELECT guild_id FROM guild_members WHERE user_id = $1" };

async fn own(db: &Connection, me: Id) -> Result<HashSet<Id>, Refusal> {
    let own: Vec<Own> = db.all(&OWN, [(&me, Type::INT8)]).await?;
    Ok(own.into_iter().map(|o| o.guild_id).collect())
}

/// `None` if no server is written like that: with zeros in front.
fn server(value: Given, notes: &mut Notes) -> Option<Id> {
    text_as(0..=usize::MAX, |text| Id::parse(text).map(|id| Some(id).filter(|id| id.to_string() == text)), "guild id must be numeric")(value, notes).flatten()
}

/// To all of their devices.
fn tell(cx: &Cx, me: Id, change: &impl Serialize) {
    cx.publish("SERVER_BAR_UPDATE", &Audience::User { user_id: me }, change);
}

/// Of what was sent only their own servers count, and each once.
pub async fn order_servers(cx: &Cx, me: Id) -> Answer {
    let mut body = cx.body().await?;
    let sent = body.must("guildIds", list_or(MOST_SERVERS, Some("too many guilds in order"), server));
    body.done()?;

    let db = cx.db.connection().await?;
    let mut own = own(&db, me).await?;
    let order: Vec<Id> = sent.into_iter().flatten().filter(|id| own.remove(id)).collect();
    set(&db, me, "guildOrder", &order).await?;
    tell(cx, me, &With("guildOrder", &order));
    ok_with("guildOrder", &order)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Folder {
    id: String,
    name: String,
    color: Option<String>,
    guild_ids: Vec<Id>,
}

fn folder(sent: &mut Fields) -> Folder {
    let is_id = |id: &str| {
        id.strip_prefix("fldr_").is_some_and(|id| (4..=40).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
    };
    let is_color = |color: &str| color.strip_prefix('#').is_some_and(|c| c.len() == 6 && c.bytes().all(|b| b.is_ascii_hexdigit()));
    Folder {
        id: sent.must("id", pattern(0..=usize::MAX, is_id, "folder id must match fldr_…")),
        name: sent.text("name", 1..=40),
        color: sent.maybe("color", or_null(pattern(0..=usize::MAX, is_color, "Invalid string: must match pattern /^#[0-9a-fA-F]{6}$/"))).flatten(),
        guild_ids: sent.must("guildIds", list(MOST_SERVERS, server)).into_iter().flatten().collect(),
    }
}

/// A server is only in the first folder that names it, and a folder without
/// any goes: people would wonder what it is for.
pub async fn sort_into_folders(cx: &Cx, me: Id) -> Answer {
    let mut body = cx.body().await?;
    let sent = body.must("folders", list_or(MOST_FOLDERS, Some("too many folders"), object(folder)));
    body.done()?;

    let db = cx.db.connection().await?;
    let mut own = own(&db, me).await?;
    let mut known = HashSet::new();
    let mut folders = Vec::new();
    for mut folder in sent {
        folder.name = js::trim(&folder.name).to_owned();
        if !known.insert(folder.id.clone()) || folder.name.is_empty() {
            continue;
        }
        folder.guild_ids.retain(|id| own.remove(id));
        if !folder.guild_ids.is_empty() {
            folders.push(folder);
        }
    }
    set(&db, me, "guildFolders", &folders).await?;
    tell(cx, me, &With("guildFolders", &folders));
    ok_with("folders", &folders)
}
