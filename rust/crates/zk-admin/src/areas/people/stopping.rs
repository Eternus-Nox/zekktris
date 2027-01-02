//! Stopping somebody, and letting them go on: bans, mutes, signing them out
//! everywhere. And which role somebody has here.

use crate::calls;
use crate::refusal::{bad_request, not_found};
use crate::request::{Answer, Cx, just_ok, ok};
use crate::rules::one_of;
use crate::sessions::end_all_in;
use crate::staff::Staff;
use serde::Serialize;
use zk_core::db::{Day, Millis, Query, Type};
use zk_core::time;

const HOUR: i64 = 60 * 60 * 1000;

/// So many months later, as JavaScript counts them in UTC. A month after 31
/// January is in March: February has no such day.
fn months_later(from: Millis, months: i64) -> Millis {
    let begins = |year: i64, month: i64| time::from_iso(&format!("{year:04}-{month:02}-01T00:00:00.000Z")).expect("every month has a first day");
    let day = Day::of(from).to_string();
    let (year, month) = (day[..4].parse::<i64>().expect("a year"), day[5..7].parse::<i64>().expect("a month"));
    let then = year * 12 + month - 1 + months;
    Millis(begins(then / 12, then % 12 + 1) + from.0 - begins(year, month))
}

// ── Bans ────────────────────────────────────────────────────────────────────

const BAN: Query = Query { name: "ban", sql: "UPDATE users SET banned_at = $2, banned_until = $3, updated_at = $2 WHERE id = $1 AND deleted_at IS NULL" };
const UNBAN: Query = Query { name: "unban", sql: "UPDATE users SET banned_at = NULL, banned_until = NULL, updated_at = $2 WHERE id = $1 AND deleted_at IS NULL" };

/// Nothing of theirs goes on: they are signed out everywhere, out of their
/// calls, and so are their bots. What they wanted to send later stays. It isn't
/// sent as long as they are banned.
pub async fn ban(cx: &Cx, me: Staff) -> Answer {
    let who = cx.path_id("id")?;
    let mut body = cx.body().await?;
    let how_long = body.maybe("duration", one_of(&["1m", "3m", "6m", "perm"])).unwrap_or("perm");
    body.done()?;
    if who == me.who {
        return Err(bad_request("You cannot ban yourself"));
    }
    let now = Millis::now();
    let until = match how_long {
        "1m" => Some(months_later(now, 1)),
        "3m" => Some(months_later(now, 3)),
        "6m" => Some(months_later(now, 6)),
        _ => None,
    };
    let said = until.map_or_else(|| "permanent".to_owned(), |until| format!("{how_long}, until {}", time::iso(until.0)));

    let (tx, me) = me.begin(cx, who).await?;
    tx.run(&BAN, [(&who as _, Type::INT8), (&now as _, Type::TIMESTAMPTZ), (&until as _, Type::TIMESTAMPTZ)]).await?;
    let ended = end_all_in(&tx, who, None).await?;
    me.note_in(cx, &tx, "staff_ban", who, &format!("Banned account ({said})")).await;
    tx.commit().await?;
    ended.tell(cx).await;
    calls::silence(&cx.app(), who).await?;
    just_ok()
}

pub async fn unban(cx: &Cx, me: Staff) -> Answer {
    let who = cx.path_id("id")?;
    let (tx, me) = me.begin(cx, who).await?;
    tx.run(&UNBAN, [(&who as _, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    me.note_in(cx, &tx, "staff_unban", who, "Unbanned account").await;
    tx.commit().await?;
    just_ok()
}

// ── Mutes ───────────────────────────────────────────────────────────────────

const MUTE: Query =
    Query { name: "mute", sql: "UPDATE users SET muted_at = $2, muted_until = $3, updated_at = $2 WHERE id = $1 AND deleted_at IS NULL RETURNING 1" };
const UNMUTE: Query = Query { name: "unmute", sql: "UPDATE users SET muted_at = NULL, muted_until = NULL, updated_at = $2 WHERE id = $1 AND deleted_at IS NULL" };

/// They can still sign in and read, and listen: when they come back into a call,
/// their pass is for that only.
pub async fn mute(cx: &Cx, me: Staff) -> Answer {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Muted {
        ok: bool,
        muted_until: Option<Millis>,
    }
    let who = cx.path_id("id")?;
    let mut body = cx.body().await?;
    let how_long = body.must("duration", one_of(&["1h", "1d", "1w", "perm"]));
    body.done()?;
    if who == me.who {
        return Err(bad_request("You cannot mute yourself"));
    }
    let (said, hours) = match how_long {
        "1h" => ("1 hour", Some(1)),
        "1d" => ("1 day", Some(24)),
        "1w" => ("1 week", Some(7 * 24)),
        _ => ("permanently", None),
    };
    let now = Millis::now();
    let muted_until = hours.map(|hours| Millis(now.0 + hours * HOUR));

    let (tx, me) = me.begin(cx, who).await?;
    if !tx.any(&MUTE, [(&who as _, Type::INT8), (&now as _, Type::TIMESTAMPTZ), (&muted_until as _, Type::TIMESTAMPTZ)]).await? {
        return Err(not_found("User"));
    }
    me.note_in(cx, &tx, "staff_mute", who, &format!("Muted {said}")).await;
    tx.commit().await?;
    calls::silence(&cx.app(), who).await?;
    ok(&Muted { ok: true, muted_until })
}

pub async fn unmute(cx: &Cx, me: Staff) -> Answer {
    let who = cx.path_id("id")?;
    let (tx, me) = me.begin(cx, who).await?;
    tx.run(&UNMUTE, [(&who as _, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    me.note_in(cx, &tx, "staff_unmute", who, "Unmuted account").await;
    tx.commit().await?;
    just_ok()
}

// ── Without anything lasting ────────────────────────────────────────────────

pub async fn sign_out(cx: &Cx, me: Staff) -> Answer {
    let who = cx.path_id("id")?;
    let (tx, me) = me.begin(cx, who).await?;
    let ended = end_all_in(&tx, who, None).await?;
    me.note_in(cx, &tx, "staff_logout", who, "Signed out all sessions").await;
    tx.commit().await?;
    ended.tell(cx).await;
    just_ok()
}

const UNLOCK: Query = Query { name: "let a birthday be changed", sql: "UPDATE users SET dob_locked = false, updated_at = $2 WHERE id = $1 AND deleted_at IS NULL" };

/// They may give another birthday themselves, once.
pub async fn unlock_birthday(cx: &Cx, me: Staff) -> Answer {
    let who = cx.path_id("id")?;
    let (tx, me) = me.begin(cx, who).await?;
    tx.run(&UNLOCK, [(&who as _, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    me.note_in(cx, &tx, "staff_dob_reset", who, "Unlocked date of birth for one change").await;
    tx.commit().await?;
    just_ok()
}

// ── Roles ───────────────────────────────────────────────────────────────────

const ROLE: Query =
    Query { name: "a role on the staff", sql: "UPDATE users SET is_admin = $2, is_moderator = $3, updated_at = $4 WHERE id = $1 AND deleted_at IS NULL" };

/// One or the other. No admin takes that from themselves: they could be the last.
pub async fn role(cx: &Cx, me: Staff) -> Answer {
    let who = cx.path_id("id")?;
    let mut body = cx.body().await?;
    let role = body.must("role", one_of(&["administrator", "moderator", "none"]));
    body.done()?;
    let is_admin = role == "administrator";
    if who == me.who && !is_admin {
        return Err(bad_request("You cannot demote yourself"));
    }
    let (tx, me) = me.begin(cx, who).await?;
    let (is_moderator, now) = (role == "moderator", Millis::now());
    tx.run(&ROLE, [(&who as _, Type::INT8), (&is_admin as _, Type::BOOL), (&is_moderator as _, Type::BOOL), (&now as _, Type::TIMESTAMPTZ)]).await?;
    me.note_in(cx, &tx, "staff_role_change", who, &format!("Set instance role to {role}")).await;
    tx.commit().await?;
    just_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::somebody::{gone, somebody, there_is};
    use serde_json::json;
    use tokio::join;
    use zk_app::scene::Scene;
    use zk_core::id::Id;

    /// What Node says.
    #[test]
    fn counts_months_as_javascript_does() {
        for (from, ends) in [
            ("2027-01-31T23:59:59.999Z", ["2027-03-03T23:59:59.999Z", "2027-05-01T23:59:59.999Z", "2027-07-31T23:59:59.999Z"]),
            ("2028-01-31T00:00:00.000Z", ["2028-03-02T00:00:00.000Z", "2028-05-01T00:00:00.000Z", "2028-07-31T00:00:00.000Z"]),
            ("2027-01-29T12:00:00.001Z", ["2027-03-01T12:00:00.001Z", "2027-04-29T12:00:00.001Z", "2027-07-29T12:00:00.001Z"]),
            ("2026-08-31T07:05:09.040Z", ["2026-10-01T07:05:09.040Z", "2026-12-01T07:05:09.040Z", "2027-03-03T07:05:09.040Z"]),
            ("2026-11-30T01:02:03.004Z", ["2026-12-30T01:02:03.004Z", "2027-03-02T01:02:03.004Z", "2027-05-30T01:02:03.004Z"]),
            ("2026-12-31T23:59:59.999Z", ["2027-01-31T23:59:59.999Z", "2027-03-31T23:59:59.999Z", "2027-07-01T23:59:59.999Z"]),
            ("2026-12-27T05:02:50.910Z", ["2027-01-27T05:02:50.910Z", "2027-03-27T05:02:50.910Z", "2027-06-27T05:02:50.910Z"]),
            ("2027-03-28T01:30:00.000Z", ["2027-04-28T01:30:00.000Z", "2027-06-28T01:30:00.000Z", "2027-09-28T01:30:00.000Z"]),
            ("2028-02-29T10:00:00.000Z", ["2028-03-29T10:00:00.000Z", "2028-05-29T10:00:00.000Z", "2028-08-29T10:00:00.000Z"]),
            ("2099-12-31T00:00:00.000Z", ["2100-01-31T00:00:00.000Z", "2100-03-31T00:00:00.000Z", "2100-07-01T00:00:00.000Z"]),
        ] {
            let at = Millis(time::from_iso(from).unwrap());
            assert_eq!([1, 3, 6].map(|months| time::iso(months_later(at, months).0)), ends, "{from}");
        }
    }

    const fn admin(who: i64) -> Staff {
        Staff { who: Id(who), is_admin: true }
    }

    /// Or nobody could run this any more.
    #[tokio::test]
    async fn one_of_two_admins_stays() {
        let Some(scene) = Scene::with(&[gone!(7340, 7341)], &[somebody!(7340), somebody!(7341)]).await else { return };
        for is_ban in [true, false] {
            scene.run(&["UPDATE users SET is_admin = true, banned_at = NULL WHERE id IN (7340, 7341)"]).await;
            let act = async |me, whom| {
                let cx = scene.asked(&[("id", Id(whom))], &if is_ban { json!({}) } else { json!({ "role": "none" }) });
                let did = if is_ban { ban(&cx, admin(me)).await } else { role(&cx, admin(me)).await };
                did.map_or_else(|no| no.status.as_u16(), |_| 200)
            };
            let both = async { join!(act(7340, 7341), act(7341, 7340)) };
            let (one, other) = scene.meanwhile(&["SELECT 1 FROM users WHERE id IN (7340, 7341) FOR UPDATE"], both).await;
            assert_eq!([one.min(other), one.max(other)], [200, 403], "{is_ban}");
            assert!(there_is(&scene, "SELECT FROM users WHERE id IN (7340, 7341) AND is_admin AND banned_at IS NULL HAVING count(*) = 1").await);
            assert!(there_is(&scene, "SELECT FROM security_events WHERE actor_id IN (7340, 7341) HAVING count(*) = 1").await);
            scene.run(&["DELETE FROM security_events WHERE actor_id IN (7340, 7341)"]).await;
        }
        scene.ends().await;
    }

    /// They aren't there yet when it begins. (Those who come after it look once
    /// more whether they may: signing_in, voice.)
    #[tokio::test]
    async fn whoever_comes_in_at_this_moment_is_out_again() {
        const COMES_IN: [&str; 4] = [
            "INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at) VALUES (7345, 7343, '7345', now() + interval '1 day')",
            "INSERT INTO voice_states (user_id, channel_id, guild_id, session_id) VALUES (7343, 7346, 7344, 'a')",
            "INSERT INTO stage_participants (channel_id, user_id, is_speaker) VALUES (7347, 7343, true)",
            "INSERT INTO push_subscriptions (id, user_id, session_id, endpoint, p256dh, auth) VALUES (7345, 7343, 7345, 'https://push.test/7345', 'x', 'x')",
        ];
        const THERE: [&str; 4] = [
            somebody!(7342, "is_admin" "true"),
            somebody!(7343),
            "INSERT INTO guilds (id, name, owner_id) VALUES (7344, 'g', 7342)",
            "INSERT INTO channels (id, guild_id, type) VALUES (7346, 7344, 'guild_voice'), (7347, 7344, 'guild_stage')",
        ];
        const SIGNED_IN: &str = "SELECT FROM sessions WHERE id = 7345 AND revoked_at IS NULL";
        for (stop, how_long, stays) in [("ban", "1m", false), ("mute", "1h", true)] {
            let Some(scene) = Scene::with(&["DELETE FROM guilds WHERE id = 7344", gone!(7342, 7343)], &THERE).await else { return };
            let cx = scene.asked(&[("id", Id(7343))], &json!({ "duration": how_long }));
            let stopped = scene.meanwhile(&COMES_IN, async { if stop == "ban" { ban(&cx, admin(7342)).await } else { mute(&cx, admin(7342)).await } }).await;
            assert!(stopped.is_ok(), "{stop}");
            assert_eq!(there_is(&scene, SIGNED_IN).await, stays, "{stop}");
            assert_eq!(there_is(&scene, "SELECT FROM push_subscriptions WHERE user_id = 7343").await, stays, "{stop}");
            assert!(!there_is(&scene, "SELECT user_id FROM voice_states WHERE user_id = 7343 UNION SELECT user_id FROM stage_participants WHERE user_id = 7343").await, "{stop}");
            scene.ends().await;
        }
    }

    #[tokio::test]
    async fn nobody_is_muted_who_goes_in_this_moment() {
        let Some(scene) = Scene::with(&[gone!(7348, 7349)], &[somebody!(7348, "is_admin" "true"), somebody!(7349)]).await else { return };
        let cx = scene.asked(&[("id", Id(7349))], &json!({ "duration": "perm" }));
        let muted = scene.meanwhile(&["UPDATE users SET deleted_at = now() WHERE id = 7349"], mute(&cx, admin(7348))).await;
        assert_eq!(muted.err().unwrap().status, 404);
        assert!(there_is(&scene, "SELECT FROM users WHERE id = 7349 AND muted_at IS NULL").await);
        assert!(!there_is(&scene, "SELECT FROM security_events WHERE user_id = 7349").await);
        scene.ends().await;
    }
}
