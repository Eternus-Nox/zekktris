//! Whoever runs a server can say by which address its first admin is known. Its
//! owner becomes that as soon as the address counts as confirmed, if there is
//! no other admin (apps/api/src/bootstrap-admin.ts). Where no mail is sent, that
//! is whoever signs up with it first.

use crate::app::App;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;

const MAKE: Query = Query {
    name: "make the first admin",
    sql: "
UPDATE users SET is_admin = true, updated_at = $3
WHERE id = $1 AND email = $2 AND email_verified AND deleted_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM users WHERE is_admin AND deleted_at IS NULL) RETURNING 1",
};

/// Whether that has just happened. Whatever they have done otherwise stands if
/// this goes wrong: the next start of the server makes up for it.
pub async fn made(app: &App, who: Id) -> bool {
    let Some(address) = &app.first_admin else { return false };
    match app.db.any(&MAKE, [(&who as _, Type::INT8), (address, Type::TEXT), (&Millis::now(), Type::TIMESTAMPTZ)]).await {
        Ok(is_made) => {
            if is_made {
                log!(Info, "bootstrap admin: promoted the new account to instance admin at signup", userId = who);
            }
            is_made
        }
        Err(why) => {
            log!(Error, "bootstrap admin: signup promotion failed", err = why.to_string());
            false
        }
    }
}
