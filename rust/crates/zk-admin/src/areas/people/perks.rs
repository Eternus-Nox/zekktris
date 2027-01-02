//! What the staff gives somebody to have more than others: a tier, for a while
//! or for good.

use crate::refusal::{bad_request, not_found};
use crate::request::{Answer, Cx, just_ok, ok};
use crate::rules::one_of;
use crate::staff::Staff;
use serde::Serialize;
use zk_core::db::{Millis, Query, Type};
use zk_core::row;

/// Thirty days, whatever month it is.
const MONTH: i64 = 30 * 24 * 60 * 60 * 1000;

row! {
    struct Holder { is_bot: bool }
}

const HOLDER: Query = Query { name: "who gets a tier", sql: "SELECT is_bot FROM users WHERE id = $1 AND deleted_at IS NULL" };
/// Whatever they had, it is this one from now on, also if that ends sooner.
const GIVE: Query = Query {
    name: "give a tier",
    sql: "
INSERT INTO subscriptions (user_id, tier, source, gifted_by, expires_at) VALUES ($1, $2, 'gift', $3, $4)
ON CONFLICT (user_id) DO UPDATE SET tier = $2, source = 'gift', gifted_by = $3, expires_at = $4, updated_at = $5",
};
const TAKE: Query = Query { name: "take a tier back", sql: "DELETE FROM subscriptions WHERE user_id = $1" };

pub async fn give(cx: &Cx, me: Staff) -> Answer {
    #[derive(Serialize)]
    struct Given {
        ok: bool,
        subscription: Tier,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Tier {
        tier: &'static str,
        expires_at: Option<Millis>,
    }
    let who = cx.path_id("id")?;
    let mut body = cx.body().await?;
    let tier = body.must("tier", one_of(&["scout", "guardian", "legend"]));
    let how_long = body.must("duration", one_of(&["1m", "3m", "6m", "forever"]));
    body.done()?;
    let now = Millis::now();
    let expires_at = match how_long {
        "1m" => Some(1),
        "3m" => Some(3),
        "6m" => Some(6),
        _ => None,
    };
    let expires_at = expires_at.map(|months| Millis(now.0 + months * MONTH));

    let (tx, me) = me.begin(cx, who).await?;
    let holder: Option<Holder> = tx.one(&HOLDER, [(&who, Type::INT8)]).await?;
    if holder.ok_or_else(|| not_found("User"))?.is_bot {
        return Err(bad_request("Bots cannot hold memberships"));
    }
    let given = [(&who as _, Type::INT8), (&tier as _, Type::TEXT), (&me.who as _, Type::INT8), (&expires_at as _, Type::TIMESTAMPTZ), (&now as _, Type::TIMESTAMPTZ)];
    tx.run(&GIVE, given).await?;
    me.note_in(cx, &tx, "staff_gift", who, &format!("Gave {tier} perk tier ({how_long})")).await;
    tx.commit().await?;
    ok(&Given { ok: true, subscription: Tier { tier, expires_at } })
}

pub async fn take(cx: &Cx, me: Staff) -> Answer {
    let who = cx.path_id("id")?;
    let (tx, me) = me.begin(cx, who).await?;
    tx.run(&TAKE, [(&who, Type::INT8)]).await?;
    me.note_in(cx, &tx, "staff_membership_reset", who, "Removed perk tier").await;
    tx.commit().await?;
    just_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::somebody::{gone, somebody, there_is};
    use serde_json::json;
    use zk_app::scene::Scene;
    use zk_core::id::Id;

    #[tokio::test]
    async fn nobody_gets_a_tier_who_goes_in_this_moment() {
        let Some(scene) = Scene::with(&[gone!(7353, 7354)], &[somebody!(7353, "is_admin" "true"), somebody!(7354)]).await else { return };
        let cx = scene.asked(&[("id", Id(7354))], &json!({ "tier": "scout", "duration": "3m" }));
        let me = Staff { who: Id(7353), is_admin: true };
        assert!(give(&cx, me).await.is_ok());
        assert!(there_is(&scene, "SELECT FROM subscriptions WHERE user_id = 7354 AND expires_at - created_at BETWEEN interval '90 days' - interval '9 seconds' AND interval '90 days' + interval '9 seconds'").await);
        let goes = ["UPDATE users SET deleted_at = now() WHERE id = 7354", "DELETE FROM subscriptions WHERE user_id = 7354"];
        let cx = scene.asked(&[("id", Id(7354))], &json!({ "tier": "scout", "duration": "3m" }));
        assert_eq!(scene.meanwhile(&goes, give(&cx, me)).await.err().unwrap().status, 404);
        assert!(!there_is(&scene, "SELECT FROM subscriptions WHERE user_id = 7354").await);
        scene.ends().await;
    }
}
