//! What somebody changes about the account itself (apps/api/src/routes/users.ts
//! and services/accountChanges.ts).

mod birthday;
mod factor;
mod leaving;
mod username;

use crate::refusal::{bad_request, invalid_credentials};
use crate::request::{Answer, Cx, just_ok};
use crate::routes::{Route, routes};
use crate::rules::{flag, new_password};
use crate::sessions::{self, Kept};
use crate::signin::{SignIn, account, person, sign_in};
use crate::{passwords, step_up};
use zk_core::db::{Millis, Query, Type};

pub static ROUTES: &[Route] = routes![
    GET "/api/v1/users/@me/totp" => account(factor::stands),
    POST "/api/v1/users/@me/totp/begin" => account(factor::begin),
    POST "/api/v1/users/@me/totp/confirm" => account(factor::confirm),
    POST "/api/v1/users/@me/totp/disable" => account(factor::disable),
    POST "/api/v1/users/@me/password" => sign_in(another_password),
    GET "/api/v1/users/@me/username-change-eligibility" => account(username::may_be_changed),
    PATCH "/api/v1/users/@me/username" => account(username::change),
    PATCH "/api/v1/users/@me/date-of-birth" => account(birthday::set),
    DELETE "/api/v1/users/@me" => person(leaving::leave),
];

/// Only over the one that was checked. Another change, or a reset, that was
/// quicker stays: whoever locks a stranger out must not be locked out by them.
const CHANGE_PASSWORD: Query = Query {
    name: "change a password",
    sql: "UPDATE users SET password_hash = $3, updated_at = $4 WHERE id = $1 AND password_hash = $2 RETURNING 1",
};

/// Often because somebody else knows the old one. So everybody is signed out
/// but the one who asks, unless they say otherwise.
async fn another_password(cx: &Cx, me: SignIn) -> Answer {
    let mut body = cx.body().await?;
    let (current, new) = (body.text("currentPassword", 1..=1024), body.must("newPassword", new_password));
    let ends_others = body.maybe("revokeOtherSessions", flag).unwrap_or(true);
    let signs_up_again = body.maybe("registersPushAgain", flag).unwrap_or(false);
    body.done()?;
    let checked = step_up::password_of(cx, me.who, &current).await?;
    if current == new {
        return Err(bad_request("New password must differ from current password"));
    }
    let hash = passwords::hash(&new).await;
    let tx = cx.db.begin().await?;
    if !tx.any(&CHANGE_PASSWORD, [(&me.who as _, Type::INT8), (&checked, Type::TEXT), (&hash, Type::TEXT), (&Millis::now(), Type::TIMESTAMPTZ)]).await? {
        return Err(invalid_credentials());
    }
    // One that was asked for with the old password goes with it.
    sessions::cancel_changes_of_address(&tx, me.who).await?;
    let ended = if ends_others { Some(sessions::end_all_in(&tx, me.who, Some(Kept { session: me.id, signs_up_again })).await?) } else { None };
    tx.commit().await?;
    if let Some(ended) = ended {
        ended.tell(cx).await;
    }
    log!(Info, "password changed", userId = me.who);
    just_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::somebody::{LETS_GO, gone, somebody, stuck, there_is};
    use serde_json::json;
    use zk_app::scene::Scene;
    use zk_core::id::Id;

    #[tokio::test]
    async fn a_password_that_was_changed_in_this_moment_stays() {
        let Some(scene) = Scene::with(&[gone!(7211)], &[somebody!(7211)]).await else { return };
        let cx = scene.asked(&[], &json!({ "currentPassword": "correct horse", "newPassword": "another one" }));
        let me = SignIn { who: Id(7211), id: Id(1) };
        let told = scene.meanwhile(&["UPDATE users SET password_hash = 'theirs' WHERE id = 7211"], another_password(&cx, me)).await;
        assert_eq!(told.map(|reply| reply.body), Err(invalid_credentials()));
        assert!(there_is(&scene, "SELECT 1 FROM users WHERE id = 7211 AND password_hash = 'theirs'").await);
        scene.ends().await;
    }

    #[tokio::test]
    async fn no_other_password_while_somebody_stays_signed_in() {
        let Some(scene) = Scene::with(&[gone!(7211)], &[somebody!(7211)]).await else { return };
        for (first, is_changed) in [(&stuck!(7211)[..], false), (&[LETS_GO], true)] {
            scene.run(first).await;
            let cx = scene.asked(&[], &json!({ "currentPassword": "correct horse", "newPassword": "another one" }));
            let told = another_password(&cx, SignIn { who: Id(7211), id: Id(1) }).await;
            assert_eq!(told.is_ok(), is_changed);
            assert_eq!(there_is(&scene, "SELECT 1 FROM sessions WHERE id = 7211 AND revoked_at IS NULL").await, !is_changed);
        }
        scene.ends().await;
    }
}
