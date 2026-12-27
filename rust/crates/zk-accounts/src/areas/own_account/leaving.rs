//! Somebody deletes their account.

use crate::for_staff::Event;
use crate::refusal::{bad_request, invalid_credentials, not_found};
use crate::removing::account::{owns_a_server, remove};
use crate::request::{Answer, Cx, ok_with};
use crate::rules::trimmed;
use crate::{second_factor, step_up};
use serde_json::json;
use zk_core::db::{Failed, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    struct Leaving { username: String, totp_enabled: bool }
}

const LEAVING: Query = Query { name: "who leaves", sql: "SELECT username, totp_enabled FROM users WHERE id = $1 AND deleted_at IS NULL" };

pub async fn leave(cx: &Cx, me: Id) -> Answer {
    let mut body = cx.body().await?;
    let (password, code) = (body.text("password", 1..=usize::MAX), body.maybe("totpCode", trimmed(6..=32)));
    body.done()?;
    step_up::password_of(cx, me, &password).await?;
    let leaving: Option<Leaving> = cx.db.one(&LEAVING, [(&me, Type::INT8)]).await?;
    let Leaving { username, totp_enabled } = leaving.ok_or_else(|| not_found("User"))?;
    if totp_enabled {
        let code = code.ok_or_else(|| bad_request("A two-factor code is required").with(json!({ "requires2FA": true })))?;
        if !second_factor::fits(cx, me, &code).await? {
            return Err(invalid_credentials());
        }
    }
    if owns_a_server(cx, me).await? {
        return Err(bad_request("You own one or more servers. Transfer ownership or delete those servers first."));
    }
    remove(&cx.app(), me).await?;

    // The account says nothing any more, so its name stands in the text.
    let detail = format!("Account @{username} ({me}) deleted by its owner");
    let noted = async { Event { kind: "user_self_delete", detail: &detail, ..Event::default() }.note(cx, &cx.db.connection().await?).await };
    if let Err(why) = noted.await {
        let why: Failed = why;
        log!(Error, "self-delete audit log failed", err = why.to_string());
    }
    cx.set_cookie(cx.cookies.without());
    ok_with("deleted", &true)
}
