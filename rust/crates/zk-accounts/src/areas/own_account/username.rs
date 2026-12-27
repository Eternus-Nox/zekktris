//! What somebody is found by. A new one only every now and then: others go by it.

use crate::myself::Me;
use crate::names::username;
use crate::of_me;
use crate::passwords;
use crate::people::profile_changed;
use crate::refusal::{bad_request, forbidden, not_found};
use crate::request::{Answer, Cx, ok, ok_with};
use crate::step_up;
use crate::words::must_be_decent;
use serde::Serialize;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

const DAY: i64 = 24 * 60 * 60 * 1000;
const LASTS: i64 = 90 * DAY;

/// How much of that is left. The first time, nothing.
fn left(since: Option<Millis>, now: Millis) -> i64 {
    since.map_or(0, |since| (since.0 + LASTS - now.0).max(0))
}

row! {
    struct Named { username: String, username_changed_at: Option<Millis>, password_hash: String }
}

const NAMED: Query = Query { name: "a name, and since when", sql: "SELECT username, username_changed_at, password_hash FROM users WHERE id = $1" };

pub async fn may_be_changed(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Shown {
        eligible: bool,
        remaining_ms: i64,
        next_eligible_at: Option<Millis>,
    }
    let named: Option<Named> = cx.db.one(&NAMED, [(&me, Type::INT8)]).await?;
    let now = Millis::now();
    let remaining_ms = left(named.ok_or_else(|| not_found("User not found"))?.username_changed_at, now);
    let next_eligible_at = (remaining_ms > 0).then(|| Millis(now.0 + remaining_ms));
    ok(&Shown { eligible: next_eligible_at.is_none(), remaining_ms, next_eligible_at })
}

/// Asks once more since when: of two at once only one may.
const RENAME: Query = Query {
    name: "change a username",
    sql: concat!(
        "UPDATE users u SET username = $2, username_changed_at = $3, updated_at = $3 WHERE id = $1 AND (username_changed_at IS NULL OR username_changed_at <= $4) RETURNING ",
        of_me!()
    ),
};

pub async fn change(cx: &Cx, me: Id) -> Answer {
    let mut body = cx.body().await?;
    let (name, password) = (body.must("username", username), body.text("currentPassword", 1..=200));
    body.done()?;
    let db = cx.db.connection().await?;
    must_be_decent(&db, &name, "That username contains a word that isn’t allowed.").await?;
    step_up::count(cx, me).await?;
    let named: Option<Named> = db.one(&NAMED, [(&me, Type::INT8)]).await?;
    let named = named.ok_or_else(|| not_found("User not found"))?;
    if !passwords::fits(&password, &named.password_hash).await {
        return Err(forbidden("Wrong password"));
    }
    let now = Millis::now();
    let days = (left(named.username_changed_at, now) as u64).div_ceil(DAY as u64);
    if days > 0 {
        return Err(bad_request(&format!("You can change your username again in {days} day{}.", if days == 1 { "" } else { "s" })));
    }
    if name == named.username {
        return Err(bad_request("That's already your username."));
    }
    let since = Millis(now.0 - LASTS);
    let renamed = db.one(&RENAME, [(&me as _, Type::INT8), (&name, Type::TEXT), (&now, Type::TIMESTAMPTZ), (&since, Type::TIMESTAMPTZ)]).await;
    let renamed: Option<Me> = match renamed {
        Err(why) if why.is_taken() => return Err(bad_request("That username is taken.")),
        renamed => renamed?,
    };
    let renamed = renamed.ok_or_else(|| bad_request("Username change rejected — try again."))?;
    profile_changed(cx, &db, me).await?;
    ok_with("user", &renamed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_lasts_ninety_days() {
        let now = Millis(1_800_000_000_000);
        assert_eq!(left(None, now), 0);
        assert_eq!(left(Some(Millis(now.0 - LASTS)), now), 0);
        assert_eq!(left(Some(Millis(now.0 - LASTS + 1)), now), 1);
        assert_eq!(left(Some(now), now), LASTS);
    }
}
