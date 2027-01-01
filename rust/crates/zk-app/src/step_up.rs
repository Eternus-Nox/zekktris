//! Before something that a stranger at a device left open could do harm with,
//! somebody shows once more that it is them (apps/api/src/auth/stepUp.ts).

use crate::app::App;
use crate::refusal::{Refusal, bad_request, invalid_credentials, too_often, unauthenticated};
use crate::{passwords, second_factor};
use serde_json::json;
use std::time::Duration;
use zk_core::db::{Failed, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::row;

/// One for all of these, or each would be another ten guesses.
const TRIES: Limit = Limit { name: "step-up-verify", most: 10, within: Duration::from_secs(15 * 60) };

pub async fn count(app: &App, who: Id) -> Result<(), Refusal> {
    TRIES.count(&app.redis, &who.to_string()).await.map_err(too_often)
}

row! {
    struct Kept { password_hash: String }
}

const KEPT: Query = Query { name: "a password", sql: "SELECT password_hash FROM users WHERE id = $1 AND deleted_at IS NULL" };

/// What is kept of somebody's password, if this is the one.
pub async fn password_of(app: &App, who: Id, password: &str) -> Result<String, Refusal> {
    count(app, who).await?;
    let kept: Option<Kept> = app.db.one(&KEPT, [(&who, Type::INT8)]).await?;
    let Kept { password_hash } = kept.ok_or_else(|| unauthenticated("Account no longer exists"))?;
    if passwords::fits(password, &password_hash).await { Ok(password_hash) } else { Err(invalid_credentials()) }
}

const HAS_FACTOR: Query = Query { name: "has somebody a second factor", sql: "SELECT 1 FROM users WHERE id = $1 AND totp_enabled" };

pub async fn has_factor(app: &App, who: Id) -> Result<bool, Failed> {
    app.db.any(&HAS_FACTOR, [(&who, Type::INT8)]).await
}

/// What is kept of their password, if it is the one, and so is a code of the
/// second factor if they have one. Whoever has the password wrong doesn't hear
/// whether they do.
pub async fn password_and_code(app: &App, who: Id, password: &str, code: Option<&str>) -> Result<String, Refusal> {
    let kept = password_of(app, who, password).await?;
    if !has_factor(app, who).await? {
        return Ok(kept);
    }
    let code = code.ok_or_else(|| bad_request("A two-factor code is required").with(json!({ "requires2FA": true })))?;
    if second_factor::fits(app, who, code).await? { Ok(kept) } else { Err(invalid_credentials()) }
}
