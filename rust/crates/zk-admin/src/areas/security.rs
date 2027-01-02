//! What the staff read in their log, and what admins set for everybody: words
//! that nobody may write, and how fast people may (apps/api/src/routes/admin.ts).
//!
//! What is changed here counts from the next message on. Node looks again after
//! 15 seconds at the latest, as the other programs of it do when one changes
//! something.

mod preset;

use crate::refusal::bad_request;
use crate::request::{Answer, Cx, created, ok_with};
use crate::routes::{Route, routes};
use crate::rules::{as_whole, flag};
use crate::staff::{Staff, staff};
use serde::Serialize;
use serde_json::json;
use zk_app::house_rules::Settings;
use zk_core::db::{Connection, Db, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::{js, row};

pub static ROUTES: &[Route] = routes![
    GET "/api/v1/admin/security/events" => staff(log),
    GET "/api/v1/admin/security/words" => staff(words),
    POST "/api/v1/admin/security/words" => staff(add),
    DELETE "/api/v1/admin/security/words/*word" => staff(remove),
    GET "/api/v1/admin/security/words/preset" => staff(suggested),
    POST "/api/v1/admin/security/words/preset" => staff(add_suggested),
    GET "/api/v1/admin/security/config" => staff(settings),
    PATCH "/api/v1/admin/security/config" => staff(set),
];

// ── The log ─────────────────────────────────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Line {
        id: Id,
        kind: String,
        /// Whom it is about.
        user_id: Option<Id>,
        username: Option<String>,
        display_name: Option<String>,
        /// Who of the staff did it.
        actor_id: Option<Id>,
        actor_username: Option<String>,
        actor_display_name: Option<String>,
        guild_id: Option<Id>,
        /// Of a server that is gone, which has no id any more.
        guild_name: Option<String>,
        channel_id: Option<Id>,
        detail: String,
        content_snapshot: Option<String>,
        created_at: Millis,
    }
}

macro_rules! lines {
    ($of_which_kind:literal) => {
        concat!(
            "
SELECT e.id, e.kind, e.user_id, u.username, u.display_name, e.actor_id, a.username AS actor_username, a.display_name AS actor_display_name,
  e.guild_id, e.guild_name, e.channel_id, e.detail, e.content_snapshot, e.created_at
FROM security_events e LEFT JOIN users u ON u.id = e.user_id LEFT JOIN users a ON a.id = e.actor_id
WHERE e.id < $1",
            $of_which_kind,
            " ORDER BY e.id DESC LIMIT $2"
        )
    };
}

/// Each kind has a statement of its own, or Postgres wouldn't know how many
/// lines there are of it, and couldn't tell which index is the better one.
fn lines_of(kind: Option<&str>) -> Query {
    let (name, sql) = match kind {
        None => ("the staff's log", lines!("")),
        Some("staff") => ("what the staff did", lines!(r" AND e.kind LIKE 'staff\_%'")),
        Some("spam_limited") => ("who wrote too fast", lines!(" AND e.kind = 'spam_limited'")),
        Some("banned_word") => ("who wrote a forbidden word", lines!(" AND e.kind = 'banned_word'")),
        Some(_) => ("who wrote a watched word", lines!(" AND e.kind = 'watch_word'")),
    };
    Query { name, sql }
}

async fn log(cx: &Cx, _: Staff) -> Answer {
    let mut query = cx.query();
    let kind = query.maybe_one_of("kind", &["spam_limited", "banned_word", "watch_word", "staff"]);
    // Before 0 there is everything.
    let before = query.maybe_id("before").filter(|id| *id != Id(0)).unwrap_or(Id(i64::MAX));
    let limit = query.maybe_number("limit", 1..=100).unwrap_or(50);
    query.done()?;
    let lines: Vec<Line> = cx.db.all(&lines_of(kind), [(&before, Type::INT8), (&limit, Type::INT8)]).await?;
    ok_with("events", &lines)
}

// ── Words that nobody may write ─────────────────────────────────────────────

row! {
    #[derive(Serialize)]
    struct Listed { word: String, severity: String }
}

/// What isn't only watched is forbidden, whatever it says there.
const LISTED: Query = Query {
    name: "words for no message, for the admins",
    sql: "SELECT word, CASE severity WHEN 'watch' THEN 'watch' ELSE 'blocked' END AS severity FROM security_banned_words ORDER BY word",
};

async fn listed(db: &Connection) -> Result<Vec<Listed>, Failed> {
    db.all(&LISTED, []).await
}

async fn words(cx: &Cx, _: Staff) -> Answer {
    ok_with("words", &listed(&cx.db.connection().await?).await?)
}

/// As it is on the list.
fn plain(word: &str) -> String {
    js::trim(word).to_lowercase()
}

/// A word that is there already may become watched or forbidden.
const ADD: Query = Query {
    name: "a word for no message",
    sql: "INSERT INTO security_banned_words (word, severity, added_by) VALUES ($1, $2, $3) ON CONFLICT (word) DO UPDATE SET severity = excluded.severity",
};

async fn add(cx: &Cx, me: Staff) -> Answer {
    let mut body = cx.body().await?;
    let word = body.text("word", 1..=64);
    let severity = body.maybe_one_of("severity", &["blocked", "watch"]).unwrap_or("blocked");
    body.done()?;
    me.must_still_be_admin(cx).await?;
    let word = plain(&word);
    if word.is_empty() {
        return Err(bad_request("Word is empty"));
    }
    if js::len16(&word) > 64 {
        return Err(bad_request("Word too long"));
    }
    let db = cx.db.connection().await?;
    db.run(&ADD, [(&word as _, Type::TEXT), (&severity as _, Type::TEXT), (&me.who as _, Type::INT8)]).await?;
    cx.house_rules.forget();
    created(&json!({ "words": listed(&db).await? }))
}

const REMOVE: Query = Query { name: "a word for every message", sql: "DELETE FROM security_banned_words WHERE word = $1" };

async fn remove(cx: &Cx, _: Staff) -> Answer {
    let mut path = cx.path();
    let word = path.text("word", 1..=usize::MAX);
    path.done()?;
    let db = cx.db.connection().await?;
    db.run(&REMOVE, [(&plain(&js::decoded_again(word)), Type::TEXT)]).await?;
    cx.house_rules.forget();
    ok_with("words", &listed(&db).await?)
}

/// For admins to choose from.
async fn suggested(_: &Cx, _: Staff) -> Answer {
    ok_with("words", &[preset::BLOCKED, preset::WATCHED].concat())
}

/// What is on the list already stays as it is. In the same order as in Node, or
/// two who do this at once could each wait for the other.
const ADD_ALL: Query = Query {
    name: "all suggested words",
    sql: "
INSERT INTO security_banned_words (word, severity, added_by)
SELECT word, 'blocked', $3 FROM unnest($1::text[]) word UNION ALL SELECT word, 'watch', $3 FROM unnest($2::text[]) word
ON CONFLICT DO NOTHING RETURNING word",
};

/// How many of them weren't there.
async fn add_all(db: &Connection, by: Option<Id>) -> Result<usize, Failed> {
    Ok(db.rows(&ADD_ALL, &[(&preset::BLOCKED as _, Type::TEXT_ARRAY), (&preset::WATCHED as _, Type::TEXT_ARRAY), (&by as _, Type::INT8)]).await?.len())
}

async fn add_suggested(cx: &Cx, me: Staff) -> Answer {
    let db = cx.db.connection().await?;
    let added = add_all(&db, Some(me.who)).await?;
    cx.house_rules.forget();
    created(&json!({ "added": added, "words": listed(&db).await? }))
}

const ANY: Query = Query { name: "is there a word for no message", sql: "SELECT 1 FROM security_banned_words LIMIT 1" };

/// A new server looks for words from its first day, and would find none. Once there
/// is one on the list it is the admins', and stays as they have made it. Whoever takes
/// the last one away has all of these again after the next start: to look for none
/// there is a switch.
pub async fn words_to_begin_with(db: &Db) -> Result<usize, Failed> {
    let db = db.connection().await?;
    if db.any(&ANY, []).await? { Ok(0) } else { add_all(&db, None).await }
}

// ── How fast people may write ───────────────────────────────────────────────

async fn settings(cx: &Cx, _: Staff) -> Answer {
    ok_with("config", &Settings::read(&cx.db.connection().await?).await?)
}

/// What isn't given stays as it is, or becomes what it is at first.
const SET: Query = Query {
    name: "set the house rules",
    sql: "
INSERT INTO security_config AS was (id, spam_enabled, spam_max_messages, spam_window_seconds, spam_cooldown_seconds, word_filter_enabled)
VALUES (1, coalesce($1, true), coalesce($2, 8), coalesce($3, 10), coalesce($4, 600), coalesce($5, true))
ON CONFLICT (id) DO UPDATE SET spam_enabled = coalesce($1, was.spam_enabled), spam_max_messages = coalesce($2, was.spam_max_messages),
  spam_window_seconds = coalesce($3, was.spam_window_seconds), spam_cooldown_seconds = coalesce($4, was.spam_cooldown_seconds),
  word_filter_enabled = coalesce($5, was.word_filter_enabled)
RETURNING id, spam_enabled, spam_max_messages, spam_window_seconds, spam_cooldown_seconds, word_filter_enabled",
};

async fn set(cx: &Cx, me: Staff) -> Answer {
    let mut body = cx.body().await?;
    let slows_down = body.maybe("spamEnabled", flag);
    let most = body.maybe("spamMaxMessages", as_whole(2..=100));
    let within = body.maybe("spamWindowSeconds", as_whole(2..=300));
    let slowed_for = body.maybe("spamCooldownSeconds", as_whole(60..=86_400));
    let looks_for_words = body.maybe("wordFilterEnabled", flag);
    body.done()?;
    me.must_still_be_admin(cx).await?;
    let set = [(&slows_down as _, Type::BOOL), (&most as _, Type::INT8), (&within as _, Type::INT8), (&slowed_for as _, Type::INT8), (&looks_for_words as _, Type::BOOL)];
    let now: Option<Settings> = cx.db.one(&SET, set).await?;
    cx.house_rules.forget();
    ok_with("config", &now)
}

#[cfg(test)]
mod tests {
    use super::*;
    use zk_core::db::for_tests;

    #[tokio::test]
    async fn only_a_new_list_begins_with_words() {
        let Some(address) = for_tests() else { return };
        // With a table of its own, in which nobody else writes.
        let db = Db::start(&address, 1);
        let all = preset::BLOCKED.len() + preset::WATCHED.len();
        for (sql, added, there) in [
            ("CREATE TEMP TABLE security_banned_words (LIKE public.security_banned_words INCLUDING ALL)", all, all),
            ("DELETE FROM security_banned_words WHERE severity = 'watch'", 0, preset::BLOCKED.len()),
            ("DELETE FROM security_banned_words WHERE word > (SELECT min(word) FROM security_banned_words)", 0, 1),
            ("DELETE FROM security_banned_words", all, all),
        ] {
            db.run(&Query { name: "test", sql }, []).await.unwrap();
            assert_eq!(words_to_begin_with(&db).await.unwrap(), added, "{sql}");
            assert_eq!(listed(&db.connection().await.unwrap()).await.unwrap().len(), there, "{sql}");
        }
    }
}
