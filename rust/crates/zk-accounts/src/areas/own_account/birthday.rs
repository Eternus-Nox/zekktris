//! When somebody was born. They say it once. It decides what a child may do, so
//! after that only the staff can change it.

use crate::age::date_of_birth;
use crate::guardians::tell_child;
use crate::myself::{Me, with_perks};
use crate::of_me;
use crate::refusal::{Refusal, forbidden, not_found};
use crate::request::{Answer, Cx, ok_with};
use serde_json::json;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    struct Birthday { dob_locked: bool }
}

const IS_SAID: Query = Query { name: "is a birthday said", sql: "SELECT dob_locked FROM users WHERE id = $1" };
/// Of two at once only one counts, too.
const SAY: Query = Query {
    name: "say a birthday",
    sql: concat!(
        "UPDATE users u SET date_of_birth = $2::text::date, dob_locked = true, updated_at = $3 WHERE id = $1 AND NOT dob_locked RETURNING ",
        of_me!()
    ),
};

fn is_locked() -> Refusal {
    forbidden("Your date of birth is locked. Ask an admin to reset it if you need to change it.").with(json!({ "dobLocked": true }))
}

pub async fn set(cx: &Cx, me: Id) -> Answer {
    let mut body = cx.body().await?;
    let born = body.must("dateOfBirth", date_of_birth);
    body.done()?;
    let db = cx.db.connection().await?;
    let birthday: Option<Birthday> = db.one(&IS_SAID, [(&me, Type::INT8)]).await?;
    if birthday.ok_or_else(|| not_found("User"))?.dob_locked {
        return Err(is_locked());
    }
    let said: Option<Me> = db.one(&SAY, [(&me as _, Type::INT8), (&born, Type::TEXT), (&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    let said = said.ok_or_else(is_locked)?;
    // Their other devices, too, go by what they may do now.
    tell_child(cx, me).await;
    ok_with("user", &with_perks(&db, said).await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::somebody::{gone, somebody};
    use tokio::join;
    use zk_app::scene::Scene;

    #[tokio::test]
    async fn of_two_at_once_one_counts() {
        let Some(scene) = Scene::with(&[gone!(7220)], &[somebody!(7220), "UPDATE users SET dob_locked = false WHERE id = 7220"]).await else { return };
        let (one, other) = (scene.asked(&[], &json!({ "dateOfBirth": "1990-01-02" })), scene.asked(&[], &json!({ "dateOfBirth": "1991-01-02" })));
        let (one, other) = join!(set(&one, Id(7220)), set(&other, Id(7220)));
        let mut said = [one, other].map(|answer| answer.map_or_else(|refusal| refusal.status.as_u16(), |reply| reply.status.as_u16()));
        said.sort_unstable();
        assert_eq!(said, [200, 403]);
        scene.ends().await;
    }
}
