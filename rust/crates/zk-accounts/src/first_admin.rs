//! Whoever runs a server can say by which address its first admin is known. Its
//! owner becomes that as soon as the address counts as confirmed, if there is
//! no other admin (apps/api/src/bootstrap-admin.ts). Where no mail is sent, that
//! is whoever signs up with it first.

use crate::app::App;
use crate::by_hand::{They, WHOSE, has_admin};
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
                log!(Info, "bootstrap admin: this account is the first admin", userId = who);
            }
            is_made
        }
        Err(why) => {
            log!(Error, "bootstrap admin: it could not be made one", err = why.to_string());
            false
        }
    }
}

/// When the server starts. As soon as there is an admin, nothing of it counts any more.
pub async fn at_start(app: &App) {
    let warn = |why: &str| log!(Warn, "bootstrap admin: there is none yet", hint = why);
    let Some(address) = &app.first_admin else { return };
    let they = match has_admin(&app.db).await {
        Ok(true) => return,
        Ok(false) => app.db.one::<They, 1>(&WHOSE, [(address, Type::TEXT)]).await.map_err(|why| why.to_string()),
        Err(why) => Err(why),
    };
    match they {
        Ok(None) => warn("Sign up with the address in BOOTSTRAP_ADMIN_EMAIL, then restart the server."),
        Ok(Some(They { is_confirmed: false, .. })) => {
            warn("Open the link that was mailed to the address in BOOTSTRAP_ADMIN_EMAIL, or run create-admin in the container.");
        }
        Ok(Some(They { id, is_banned, .. })) => {
            if made(app, id).await && is_banned {
                log!(Warn, "bootstrap admin: this account is banned, and has to be let in again", userId = id);
            }
        }
        Err(why) => log!(Error, "bootstrap admin: it could not be looked for", err = why),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::somebody::somebody;
    use std::sync::Arc;
    use zk_core::db::{Db, for_tests};
    use zk_core::row;

    row! {
        struct Admin { id: Id }
    }

    #[tokio::test]
    async fn at_the_start_it_is_whoever_has_confirmed_the_address() {
        let Some(app) = App::for_tests() else { return };
        let mut app = Arc::into_inner(app).unwrap();
        // With a table of its own, in which there is nobody else.
        app.db = Db::start(&for_tests().unwrap(), 1);
        for sql in ["CREATE TEMP TABLE users (LIKE public.users INCLUDING ALL)", somebody!(7), somebody!(8)] {
            app.db.run(&Query { name: "test", sql }, []).await.unwrap();
        }
        let steps: [(Option<&str>, &'static str, &[i64]); 7] = [
            (None, "UPDATE users SET email_verified = true WHERE id = 8", &[]),
            (Some("9@example.test"), "UPDATE users SET email_verified = true WHERE id = 8", &[]),
            (Some("7@example.test"), "UPDATE users SET email_verified = false WHERE id = 7", &[]),
            (Some("7@example.test"), "UPDATE users SET email_verified = true, deleted_at = now() WHERE id = 7", &[]),
            (Some("7@example.test"), "UPDATE users SET deleted_at = NULL, banned_at = now() WHERE id = 7", &[7]),
            (Some("8@example.test"), "UPDATE users SET banned_at = NULL", &[7]),
            (Some("8@example.test"), "UPDATE users SET deleted_at = now() WHERE id = 7", &[7, 8]),
        ];
        for (address, sql, admins) in steps {
            app.db.run(&Query { name: "test", sql }, []).await.unwrap();
            app.first_admin = address.map(str::to_owned);
            assert!(!admins.is_empty() || !made(&app, Id(7)).await, "{sql}");
            at_start(&app).await;
            let now: Vec<Admin> = app.db.all(&Query { name: "test", sql: "SELECT id FROM users WHERE is_admin ORDER BY id" }, []).await.unwrap();
            assert_eq!(now.iter().map(|one| one.id.0).collect::<Vec<_>>(), admins, "{sql}");
        }
    }
}
