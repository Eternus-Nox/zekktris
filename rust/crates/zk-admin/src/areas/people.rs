//! The people on this server, for its staff (apps/api/src/routes/admin.ts).
//!
//! Moderators get to see nobody's address and nobody's birthday, not even by
//! searching for one. And they read what is noted in the log, so nothing of the
//! kind may stand there.

mod changing;
mod known;
mod leaving;
mod notes;
mod perks;
mod stopping;

use crate::minor;
use crate::refusal::not_found;
use crate::request::{Answer, Cx, ok_with};
use crate::routes::{Route, routes};
use crate::staff::{Staff, staff};
use serde::Serialize;
use zk_core::db::{Millis, Query, Type, literal};
use zk_core::id::Id;
use zk_core::{js, row};

/// Whether a moderator gets in is said in one place only, in staff.rs.
pub static ROUTES: &[Route] = routes![
    GET "/api/v1/admin/users" => staff(list),
    GET "/api/v1/admin/users/:id" => staff(account),
    GET "/api/v1/admin/users/:id/contacts" => staff(known::contacts),
    GET "/api/v1/admin/users/:id/dm-peers" => staff(known::chats),
    GET "/api/v1/admin/users/:id/notes" => staff(notes::all),
    POST "/api/v1/admin/users/:id/notes" => staff(notes::add),
    DELETE "/api/v1/admin/users/:id/notes/:noteId" => staff(notes::remove),
    POST "/api/v1/admin/users/:id/ban" => staff(stopping::ban),
    POST "/api/v1/admin/users/:id/unban" => staff(stopping::unban),
    POST "/api/v1/admin/users/:id/mute" => staff(stopping::mute),
    POST "/api/v1/admin/users/:id/unmute" => staff(stopping::unmute),
    POST "/api/v1/admin/users/:id/logout" => staff(stopping::sign_out),
    POST "/api/v1/admin/users/:id/reset-dob-lock" => staff(stopping::unlock_birthday),
    POST "/api/v1/admin/users/:id/role" => staff(stopping::role),
    PATCH "/api/v1/admin/users/:id/username" => staff(changing::username),
    PATCH "/api/v1/admin/users/:id/email" => staff(changing::address),
    PATCH "/api/v1/admin/users/:id/date-of-birth" => staff(changing::birthday),
    POST "/api/v1/admin/users/:id/password-reset" => staff(changing::new_password),
    POST "/api/v1/admin/users/:id/subscription" => staff(perks::give),
    DELETE "/api/v1/admin/users/:id/subscription" => staff(perks::take),
    DELETE "/api/v1/admin/users/:id" => staff(leaving::delete),
];

/// The tier somebody was given themselves, as long as it lasts. What a guardian
/// passes on to them is not for the staff to take away.
macro_rules! their_tier {
    () => {
        "LEFT JOIN subscriptions tier ON tier.user_id = u.id AND (tier.expires_at IS NULL OR tier.expires_at > now())"
    };
}
macro_rules! last_seen {
    () => {
        "(SELECT max(last_used_at) FROM sessions WHERE user_id = u.id) AS last_seen_at"
    };
}

// ── All of them ─────────────────────────────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Listed {
        id: Id,
        username: String,
        display_name: String,
        email: Option<String>,
        avatar_url: Option<String>,
        is_admin: bool,
        is_moderator: bool,
        date_of_birth: Option<String>,
        banned_at: Option<Millis>,
        banned_until: Option<Millis>,
        muted_at: Option<Millis>,
        muted_until: Option<Millis>,
        created_at: Millis,
        last_seen_at: Option<Millis>,
        subscription_tier: Option<String>,
        subscription_expires_at: Option<Millis>,
    }
}

const LIST: Query = Query {
    name: "people for the staff",
    sql: concat!(
        "
SELECT u.id, username, display_name, CASE WHEN $1 THEN email END AS email, avatar_url, is_admin, is_moderator, CASE WHEN $1 THEN date_of_birth::text END AS date_of_birth,
  banned_at, banned_until, muted_at, muted_until, u.created_at, ",
        last_seen!(),
        ", tier.tier AS subscription_tier, tier.expires_at AS subscription_expires_at
FROM (
  SELECT * FROM users WHERE deleted_at IS NULL AND ($2::int8 IS NULL OR id < $2) AND (NOT $3 OR banned_at IS NOT NULL)
    AND ($4::text IS NULL OR username ILIKE $4 OR display_name ILIKE $4 OR $1 AND email ILIKE $4)
  ORDER BY id DESC LIMIT $5
) u ",
        their_tier!(),
        " ORDER BY u.id DESC"
    ),
};

/// The newest first. What is searched for may stand anywhere in a name, for
/// admins in an address as well.
pub async fn list(cx: &Cx, me: Staff) -> Answer {
    let mut query = cx.query();
    let words = query.maybe_text("q", 0..=100);
    let before = query.maybe_id("before");
    let limit = query.maybe_number("limit", 1..=50).unwrap_or(25);
    let only_banned = query.maybe_one_of("bannedOnly", &["true", "false"]) == Some("true");
    query.done()?;
    let words = words.as_deref().map(js::trim).filter(|w| !w.is_empty()).map(|w| format!("%{}%", literal(w)));
    // For some words it has to look at everybody.
    let db = if words.is_some() { &cx.searches } else { &cx.db }.connection().await?;
    let found = [(&me.is_admin as _, Type::BOOL), (&before as _, Type::INT8), (&only_banned as _, Type::BOOL), (&words as _, Type::TEXT), (&limit as _, Type::INT8)];
    let found: Vec<Listed> = db.all_anew(&LIST, found).await?;
    ok_with("users", &found)
}

// ── One of them ─────────────────────────────────────────────────────────────

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Account {
        id: Id,
        username: String,
        display_name: String,
        email: String,
        email_verified: bool,
        avatar_url: Option<String>,
        banner_url: Option<String>,
        bio: Option<String>,
        date_of_birth: Option<String>,
        dob_locked: bool,
        is_minor: bool,
        is_admin: bool,
        is_moderator: bool,
        is_bot: bool,
        two_factor_enabled: bool,
        created_at: Millis,
        username_changed_at: Option<Millis>,
        last_seen_at: Option<Millis>,
        banned: bool,
        banned_at: Option<Millis>,
        banned_until: Option<Millis>,
        muted: bool,
        muted_at: Option<Millis>,
        muted_until: Option<Millis>,
        subscription_tier: Option<String>,
        subscription_expires_at: Option<Millis>,
        active_sessions: i64,
        guild_count: i64,
        friend_count: i64,
    }
}

const ACCOUNT: Query = Query {
    name: "an account for the staff",
    sql: concat!(
        "
SELECT u.id, username, display_name, email, email_verified, avatar_url, banner_url, bio, date_of_birth::text AS date_of_birth, dob_locked, ",
        minor!("u"),
        " AS is_minor, is_admin, is_moderator, is_bot, totp_enabled AS two_factor_enabled, u.created_at, username_changed_at, ",
        last_seen!(),
        ",
  banned_at IS NOT NULL AND (banned_until IS NULL OR banned_until > now()) AS banned, banned_at, banned_until,
  muted_at IS NOT NULL AND (muted_until IS NULL OR muted_until > now()) AS muted, muted_at, muted_until,
  tier.tier AS subscription_tier, tier.expires_at AS subscription_expires_at,
  (SELECT count(*) FROM sessions WHERE user_id = u.id AND revoked_at IS NULL AND expires_at > now()) AS active_sessions,
  (SELECT count(*) FROM guild_members WHERE user_id = u.id) AS guild_count,
  (SELECT count(*) FROM relationships WHERE user_id = u.id AND type = 'friend') AS friend_count
FROM users u ",
        their_tier!(),
        " WHERE u.id = $1 AND u.deleted_at IS NULL"
    ),
};

pub async fn account(cx: &Cx, _: Staff) -> Answer {
    let who = cx.path_id("id")?;
    let account: Option<Account> = cx.db.one(&ACCOUNT, [(&who, Type::INT8)]).await?;
    ok_with("account", &account.ok_or_else(|| not_found("User"))?)
}
