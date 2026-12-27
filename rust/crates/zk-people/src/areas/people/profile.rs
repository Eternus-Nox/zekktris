//! How somebody shows themselves.

use super::pictures::{BEFORE, Before};
use crate::badges::look_over;
use crate::changes::Changes;
use crate::files;
use crate::myself::{Me, with_perks};
use crate::names::{about, display_name, tag};
use crate::of_me;
use crate::people::profile_changed;
use crate::presence;
use crate::refusal::not_found;
use crate::request::{Answer, Cx, header, ok_with};
use crate::rules::{colour, date, flag, key, or_null, text, text_or_null, uploaded};
use crate::words::must_be_decent;
use zk_core::db::{Json, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::status::may_set_away;

/// `$2` are the changes, `$3` those that only the staff may make. `$4` is a
/// picked status. An app that has gone away by itself is shown as Online by
/// newer ones, so to pick that there (`$5`) changes nothing; and `$6` may be
/// such an app, as long as it believed in Online before.
const CHANGE: Query = Query {
    name: "change a profile",
    sql: concat!(
        "
UPDATE users u SET (
  display_name, bio, custom_status, custom_status_emoji, custom_status_expires_at, locale, avatar_decoration, avatar_url, banner_url, achievements_public,
  notify_achievements, notify_reactions, show_subscription_tier, dm_read_receipts_enabled, allow_dms_from_server_members, public_key, tag_label, tag_color,
  staff_color, staff_glow, updated_at
) = (
  SELECT display_name, bio, custom_status, custom_status_emoji, custom_status_expires_at, locale, avatar_decoration, avatar_url, banner_url, achievements_public,
    notify_achievements, notify_reactions, show_subscription_tier, dm_read_receipts_enabled, allow_dms_from_server_members, public_key, tag_label, tag_color,
    staff_color, staff_glow, updated_at
  FROM jsonb_populate_record(u, $2 || CASE WHEN u.is_admin OR u.is_moderator THEN $3 ELSE '{}' END)
),
chosen_status = CASE WHEN $4::text IS NULL OR $5 AND u.chosen_status_auto THEN u.chosen_status ELSE $4::text::user_status END,
chosen_status_auto = CASE WHEN $4::text IS NULL OR $5 THEN u.chosen_status_auto ELSE $6 AND (u.chosen_status = 'online' OR u.chosen_status_auto) END
WHERE id = $1 AND deleted_at IS NULL RETURNING ",
        of_me!()
    ),
};

pub async fn change(cx: &Cx, me: Id) -> Answer {
    let mut body = cx.body().await?;
    let (mut changes, mut of_staff) = (Changes::default(), Changes::default());
    let name = body.maybe("displayName", display_name);
    changes.set("bio", body.maybe("bio", or_null(about(200))));
    let status = body.maybe_one_of("status", &["online", "idle", "dnd", "invisible"]);
    let by_hand = body.maybe_one_of("statusSource", &["manual", "auto"]) == Some("manual");
    changes.set("customStatus", body.maybe("customStatus", or_null(about(128))));
    changes.set("customStatusEmoji", body.maybe("customStatusEmoji", text_or_null(text(0..=32))));
    changes.set("customStatusExpiresAt", body.maybe("customStatusExpiresAt", or_null(date)));
    changes.set("locale", body.maybe_text("locale", 2..=35));
    let decoration = body.maybe("avatarDecoration", text_or_null(text(0..=32)));
    changes.set("avatarDecoration", decoration.map(|which| which.filter(|which| !which.is_empty() && which != "none")));
    changes.set("avatarUrl", body.maybe("avatarUrl", or_null(uploaded)));
    changes.set("bannerUrl", body.maybe("bannerUrl", or_null(uploaded)));
    for setting in ["achievementsPublic", "notifyAchievements", "notifyReactions", "showSubscriptionTier", "dmReadReceiptsEnabled", "allowDmsFromServerMembers"] {
        changes.set(setting, body.maybe(setting, flag));
    }
    changes.set("publicKey", body.maybe("publicKey", text_or_null(key)));
    let tag = body.maybe("tagLabel", tag);
    changes.set("tagColor", body.maybe("tagColor", text_or_null(colour)));
    // Anybody can take the colour of the staff off, whoever was with them once.
    match body.maybe("staffColor", text_or_null(colour)) {
        Some(None) => changes.set("staffColor", Some(None::<String>)),
        colour => of_staff.set("staffColor", colour),
    }
    of_staff.set("staffGlow", body.maybe("staffGlow", flag));
    if body.nothing_given() {
        body.refuse("At least one field is required");
    }
    body.done()?;

    let db = cx.db.connection().await?;
    if let Some(name) = &name {
        must_be_decent(&db, name, "That display name contains a word that isn’t allowed.").await?;
    }
    if let Some(Some(tag)) = &tag {
        must_be_decent(&db, tag, "That name tag contains a word that isn’t allowed.").await?;
    }
    changes.set("displayName", name);
    changes.set("tagLabel", tag);
    let shows_more = ["displayName", "avatarUrl", "bannerUrl", "bio", "customStatus"].iter().any(|field| changes.has(field));
    let may_earn_a_badge = ["tagLabel", "avatarDecoration", "avatarUrl", "bannerUrl", "bio"].iter().any(|field| changes.has(field));
    changes.set("updatedAt", Some(Millis::now()));

    let (columns, staffs): (Json, Json) = (changes.columns(), of_staff.columns());
    let as_shown = status == Some("online") && by_hand;
    let by_itself = status == Some("idle") && !by_hand && may_set_away(header(&cx.head.headers, "user-agent").as_deref());
    let changed = [
        (&me as _, Type::INT8),
        (&columns as _, Type::JSONB),
        (&staffs as _, Type::JSONB),
        (&status as _, Type::TEXT),
        (&as_shown as _, Type::BOOL),
        (&by_itself as _, Type::BOOL),
    ];
    let mut before = Before { avatar_url: None, banner_url: None };
    let now: Option<Me> = if changes.has("avatarUrl") || changes.has("bannerUrl") {
        // Two at once would each find the same picture, and leave the other's.
        let tx = cx.db.begin().await?;
        before = tx.one(&BEFORE, [(&me, Type::INT8)]).await?.ok_or_else(|| not_found("User"))?;
        let now = tx.one(&CHANGE, changed).await?;
        tx.commit().await?;
        now
    } else {
        db.one(&CHANGE, changed).await?
    };
    let mut now = now.ok_or_else(|| not_found("User"))?;

    files::replaced(&cx.app(), &changes, [("avatarUrl", before.avatar_url), ("bannerUrl", before.banner_url)]);
    if status.is_some() {
        // What was picked stays in the answer, even if an Away is over again
        // already: the older app that set it would set it once more, and again.
        now = now.now_seen_as(presence::picked(cx, me).await);
    }
    if shows_more {
        profile_changed(cx, &db, me).await?;
    }
    if may_earn_a_badge {
        look_over(cx.app(), me);
    }
    ok_with("user", &with_perks(&db, now).await?)
}
