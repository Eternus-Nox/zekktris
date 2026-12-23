//! The signed-in person's own account, as READY shows it to their devices.
//!
//! The columns are named one by one: the row also holds the password hash and
//! the two-factor secret, which have no business in this process.

use zk_core::db::{Millis, Query};
use zk_core::json::{Object, compact};
use zk_core::time::iso;
use tokio_postgres::Row;

pub const ACCOUNT: Query = Query {
    name: "account",
    sql: "SELECT id, email, email_verified, username, display_name, avatar_url, banner_url, bio, avatar_decoration, \
          status::text, chosen_status::text, chosen_status_auto, custom_status, custom_status_emoji, \
          custom_status_expires_at, is_admin, is_moderator, locale, guild_order::text, guild_folders::text, \
          dm_read_receipts_enabled, achievements_public, notify_achievements, notify_reactions, \
          allow_dms_from_server_members, public_key, tag_label, tag_color, staff_color, staff_glow, \
          show_subscription_tier, date_of_birth::text, dob_locked, created_at, updated_at, \
          banned_at, banned_until, deleted_at IS NOT NULL AS deleted \
          FROM users WHERE id = $1",
};

pub struct Account {
    pub id: i64,
    pub email: String,
    pub email_verified: bool,
    pub username: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub banner_url: Option<String>,
    pub bio: Option<String>,
    pub avatar_decoration: Option<String>,
    pub status: String,
    pub chosen_status: String,
    pub chosen_status_auto: bool,
    pub custom_status: Option<String>,
    pub custom_status_emoji: Option<String>,
    pub custom_status_expires_at: Option<Millis>,
    pub is_admin: bool,
    pub is_moderator: bool,
    pub locale: String,
    pub guild_order: Option<String>,
    pub guild_folders: Option<String>,
    pub dm_read_receipts_enabled: bool,
    pub achievements_public: bool,
    pub notify_achievements: bool,
    pub notify_reactions: bool,
    pub allow_dms_from_server_members: bool,
    pub public_key: Option<String>,
    pub tag_label: Option<String>,
    pub tag_color: Option<String>,
    pub staff_color: Option<String>,
    pub staff_glow: bool,
    pub show_subscription_tier: bool,
    pub date_of_birth: Option<String>,
    pub dob_locked: bool,
    pub created_at: Millis,
    pub updated_at: Millis,
    pub standing: Standing,
}

/// Whether an account may connect at all.
#[derive(Debug, Clone, Copy, Default)]
pub struct Standing {
    pub banned_at: Option<Millis>,
    pub banned_until: Option<Millis>,
    pub deleted: bool,
}

impl Standing {
    /// A ban that ran out is none, even while its columns are still set.
    pub fn refused(&self, now_ms: i64) -> bool {
        self.deleted || self.banned_at.is_some() && self.banned_until.is_none_or(|until| until.0 > now_ms)
    }
}

impl Account {
    /// From a row of [`ACCOUNT`].
    pub fn read(r: &Row) -> Result<Account, tokio_postgres::Error> {
        Ok(Account {
            id: r.try_get("id")?,
            email: r.try_get("email")?,
            email_verified: r.try_get("email_verified")?,
            username: r.try_get("username")?,
            display_name: r.try_get("display_name")?,
            avatar_url: r.try_get("avatar_url")?,
            banner_url: r.try_get("banner_url")?,
            bio: r.try_get("bio")?,
            avatar_decoration: r.try_get("avatar_decoration")?,
            status: r.try_get("status")?,
            chosen_status: r.try_get("chosen_status")?,
            chosen_status_auto: r.try_get("chosen_status_auto")?,
            custom_status: r.try_get("custom_status")?,
            custom_status_emoji: r.try_get("custom_status_emoji")?,
            custom_status_expires_at: r.try_get("custom_status_expires_at")?,
            is_admin: r.try_get("is_admin")?,
            is_moderator: r.try_get("is_moderator")?,
            locale: r.try_get("locale")?,
            guild_order: r.try_get("guild_order")?,
            guild_folders: r.try_get("guild_folders")?,
            dm_read_receipts_enabled: r.try_get("dm_read_receipts_enabled")?,
            achievements_public: r.try_get("achievements_public")?,
            notify_achievements: r.try_get("notify_achievements")?,
            notify_reactions: r.try_get("notify_reactions")?,
            allow_dms_from_server_members: r.try_get("allow_dms_from_server_members")?,
            public_key: r.try_get("public_key")?,
            tag_label: r.try_get("tag_label")?,
            tag_color: r.try_get("tag_color")?,
            staff_color: r.try_get("staff_color")?,
            staff_glow: r.try_get("staff_glow")?,
            show_subscription_tier: r.try_get("show_subscription_tier")?,
            date_of_birth: r.try_get("date_of_birth")?,
            dob_locked: r.try_get("dob_locked")?,
            created_at: r.try_get("created_at")?,
            updated_at: r.try_get("updated_at")?,
            standing: Standing {
                banned_at: r.try_get("banned_at")?,
                banned_until: r.try_get("banned_until")?,
                deleted: r.try_get("deleted")?,
            },
        })
    }

    /// The API's `toSelfUser` (lib/dto.ts), key for key.
    pub fn write(&self, out: &mut String) {
        let mut o = Object::new(out);
        o.id("id", self.id)
            .text("email", &self.email)
            .raw("emailVerified", self.email_verified)
            .text("username", &self.username)
            .text("displayName", &self.display_name)
            .maybe_text("avatarUrl", self.avatar_url.as_deref())
            .maybe_text("bannerUrl", self.banner_url.as_deref())
            .maybe_text("bio", self.bio.as_deref())
            .maybe_text("avatarDecoration", self.avatar_decoration.as_deref())
            // Old phone builds read `status` as what they picked themselves.
            .text("status", &self.chosen_status)
            .text("chosenStatus", shown_pick(&self.chosen_status, self.chosen_status_auto))
            .text("effectiveStatus", &self.status)
            .maybe_text("customStatus", self.custom_status.as_deref())
            .maybe_text("customStatusEmoji", self.custom_status_emoji.as_deref())
            .maybe_text("customStatusExpiresAt", self.custom_status_expires_at.map(|t| iso(t.0)).as_deref())
            .raw("isAdmin", self.is_admin)
            .raw("isModerator", self.is_moderator)
            .text("locale", &self.locale)
            .raw("guildOrder", stored_json(self.guild_order.as_deref()).as_deref().unwrap_or("null"))
            .raw("guildFolders", stored_json(self.guild_folders.as_deref()).filter(|v| v != "null").as_deref().unwrap_or("[]"))
            .raw("dmReadReceiptsEnabled", self.dm_read_receipts_enabled)
            .raw("achievementsPublic", self.achievements_public)
            .raw("notifyAchievements", self.notify_achievements)
            .raw("notifyReactions", self.notify_reactions)
            .raw("allowDmsFromServerMembers", self.allow_dms_from_server_members)
            .maybe_text("publicKey", self.public_key.as_deref())
            .maybe_text("tagLabel", self.tag_label.as_deref())
            .maybe_text("tagColor", self.tag_color.as_deref())
            .maybe_text("staffColor", self.staff_color.as_deref())
            .raw("staffGlow", self.staff_glow)
            .raw("showSubscriptionTier", self.show_subscription_tier)
            .maybe_text("dateOfBirth", self.date_of_birth.as_deref())
            .raw("canChangeDob", !self.dob_locked)
            .text("createdAt", &iso(self.created_at.0))
            .text("updatedAt", &iso(self.updated_at.0));
        o.end();
    }
}

/// The status someone picked, as their own apps show it. Away that an old app
/// set by itself is not a pick.
pub fn shown_pick(chosen: &str, auto: bool) -> &str {
    if auto && chosen == "idle" { "online" } else { chosen }
}

/// A `jsonb` column. Old versions stored some as a string holding JSON; those
/// give what is in the string, or the string itself if that isn't JSON.
fn stored_json(text: Option<&str>) -> Option<String> {
    let text = text?;
    let inner = serde_json::from_str::<String>(text).ok();
    let unpacked = inner.filter(|i| serde_json::from_str::<serde::de::IgnoredAny>(i).is_ok());
    Some(compact(unpacked.as_deref().unwrap_or(text)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    /// `2026-01-02 03:04:05.999999+00`
    fn time(text: &str) -> Millis {
        let n = |r: std::ops::Range<usize>| text[r].parse::<i64>().unwrap();
        let days = (0..40_000).find(|d| iso(d * 86_400_000).starts_with(&text[..10])).unwrap();
        let fraction = text.strip_suffix("+00").unwrap()[19..].trim_start_matches('.');
        let ms: i64 = format!("{fraction:0<3}")[..3].parse().unwrap();
        Millis(((days * 24 + n(11..13)) * 60 + n(14..16)) * 60_000 + n(17..19) * 1000 + ms)
    }

    #[test]
    fn writes_an_account_as_the_api_does() {
        let all: Value = serde_json::from_str(include_str!("../tests/vectors/self-user.json")).unwrap();
        let all = all.as_array().unwrap();
        assert_eq!(all.len(), 12);
        for v in all {
            let r = &v["row"];
            let maybe = |k: &str| r[k].as_str().map(str::to_owned);
            let text = |k: &str| maybe(k).unwrap();
            let flag = |k: &str| text(k) == "true";
            let account = Account {
                id: text("id").parse().unwrap(),
                email: text("email"),
                email_verified: flag("email_verified"),
                username: text("username"),
                display_name: text("display_name"),
                avatar_url: maybe("avatar_url"),
                banner_url: maybe("banner_url"),
                bio: maybe("bio"),
                avatar_decoration: maybe("avatar_decoration"),
                status: text("status"),
                chosen_status: text("chosen_status"),
                chosen_status_auto: flag("chosen_status_auto"),
                custom_status: maybe("custom_status"),
                custom_status_emoji: maybe("custom_status_emoji"),
                custom_status_expires_at: maybe("custom_status_expires_at").map(|t| time(&t)),
                is_admin: flag("is_admin"),
                is_moderator: flag("is_moderator"),
                locale: text("locale"),
                guild_order: maybe("guild_order"),
                guild_folders: maybe("guild_folders"),
                dm_read_receipts_enabled: flag("dm_read_receipts_enabled"),
                achievements_public: flag("achievements_public"),
                notify_achievements: flag("notify_achievements"),
                notify_reactions: flag("notify_reactions"),
                allow_dms_from_server_members: flag("allow_dms_from_server_members"),
                public_key: maybe("public_key"),
                tag_label: maybe("tag_label"),
                tag_color: maybe("tag_color"),
                staff_color: maybe("staff_color"),
                staff_glow: flag("staff_glow"),
                show_subscription_tier: flag("show_subscription_tier"),
                date_of_birth: maybe("date_of_birth"),
                dob_locked: flag("dob_locked"),
                created_at: time(&text("created_at")),
                updated_at: time(&text("updated_at")),
                standing: Standing::default(),
            };
            let mut out = String::new();
            account.write(&mut out);
            assert_eq!(out, v["json"].as_str().unwrap(), "{}", v["name"]);
        }
    }

    #[test]
    fn a_ban_ends_when_it_says() {
        let s = |at: Option<i64>, until: Option<i64>, deleted| Standing {
            banned_at: at.map(Millis),
            banned_until: until.map(Millis),
            deleted,
        };
        assert!(!s(None, None, false).refused(10));
        assert!(!s(None, Some(99), false).refused(10)); // an end without a ban
        assert!(s(Some(1), None, false).refused(10));
        assert!(s(Some(1), Some(11), false).refused(10));
        assert!(!s(Some(1), Some(10), false).refused(10));
        assert!(s(None, None, true).refused(10));
    }
}
