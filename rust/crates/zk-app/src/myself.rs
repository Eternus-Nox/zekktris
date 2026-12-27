//! Whoever is signed in, as they see themselves (`toSelfUser` in
//! apps/api/src/lib/dto.ts).

use serde::Serialize;
use zk_core::db::{Connection, Failed, Json, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;
use zk_core::status::Status;

row! {
    /// With what is nobody else's business.
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Me {
        pub id: Id,
        email: String,
        email_verified: bool,
        username: String,
        display_name: String,
        avatar_url: Option<String>,
        banner_url: Option<String>,
        bio: Option<String>,
        avatar_decoration: Option<String>,
        status: String,
        chosen_status: String,
        effective_status: String,
        custom_status: Option<String>,
        custom_status_emoji: Option<String>,
        custom_status_expires_at: Option<Millis>,
        pub is_admin: bool,
        is_moderator: bool,
        locale: String,
        guild_order: Option<Json>,
        guild_folders: Json,
        dm_read_receipts_enabled: bool,
        achievements_public: bool,
        notify_achievements: bool,
        notify_reactions: bool,
        allow_dms_from_server_members: bool,
        public_key: Option<String>,
        tag_label: Option<String>,
        tag_color: Option<String>,
        staff_color: Option<String>,
        staff_glow: bool,
        show_subscription_tier: bool,
        date_of_birth: Option<String>,
        can_change_dob: bool,
        created_at: Millis,
        updated_at: Millis,
    }
}

/// The columns of [`Me`], of the row `u` of `users`. Older apps say `idle` for
/// someone who is only away from the keyboard. That isn't what they chose.
#[macro_export]
macro_rules! of_me {
    () => {
        "u.id, u.email, u.email_verified, u.username, u.display_name, u.avatar_url, u.banner_url, u.bio, u.avatar_decoration, u.chosen_status::text AS status,
  CASE WHEN u.chosen_status_auto THEN 'online' ELSE u.chosen_status::text END AS chosen_status,
  u.status::text AS effective_status, u.custom_status, u.custom_status_emoji, u.custom_status_expires_at, u.is_admin, u.is_moderator, u.locale,
  u.guild_order, u.guild_folders, u.dm_read_receipts_enabled, u.achievements_public, u.notify_achievements, u.notify_reactions,
  u.allow_dms_from_server_members, u.public_key, u.tag_label, u.tag_color, u.staff_color, u.staff_glow, u.show_subscription_tier,
  to_char(u.date_of_birth, 'YYYY-MM-DD') AS date_of_birth, NOT u.dob_locked AS can_change_dob, u.created_at, u.updated_at"
    };
}

impl Me {
    /// What the others see of the status has been worked out anew since.
    pub fn now_seen_as(self, status: Option<Status>) -> Me {
        Me { effective_status: status.map_or(self.effective_status, |status| status.name().into()), ..self }
    }
}

row! {
    /// What the staff has given them, or their guardian has.
    #[derive(Serialize, Default)]
    #[serde(rename_all = "camelCase")]
    pub struct Perks {
        subscription_tier: Option<String>,
        subscription_expires_at: Option<Millis>,
        subscription_inherited: bool,
        subscription_titled: bool,
        subscription_source: Option<String>,
    }
}

/// The columns of [`Perks`], next to `perks!()`.
#[macro_export]
macro_rules! of_perks {
    () => {
        "perks.tier AS subscription_tier, perks.expires_at AS subscription_expires_at, coalesce(perks.inherited, false) AS subscription_inherited,
  coalesce(perks.titled, false) AS subscription_titled, perks.source AS subscription_source"
    };
}

/// Their app keeps this instead of what it had.
#[derive(Serialize)]
pub struct WithPerks {
    #[serde(flatten)]
    pub perks: Perks,
    #[serde(flatten)]
    pub me: Me,
}

const PERKS: Query = Query { name: "one's perks", sql: concat!("SELECT ", of_perks!(), " FROM users u ", crate::perks!(), " WHERE u.id = $1") };

pub async fn with_perks(db: &Connection, me: Me) -> Result<WithPerks, Failed> {
    let perks: Option<Perks> = db.one(&PERKS, [(&me.id, Type::INT8)]).await?;
    Ok(WithPerks { perks: perks.unwrap_or_default(), me })
}
