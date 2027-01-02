//! Ending what somebody is signed in with, and whatever goes with it
//! (apps/api/src/auth/sessions.ts, services/push.ts and accountChanges.ts).

use crate::app::App;
use crate::locks::hold_account;
use crate::quick_login;
use serde::Serialize;
use std::time::Duration;
use zk_core::bus::Audience;
use zk_core::db::{Failed, Millis, Query, Transaction, Type};
use zk_core::id::Id;
use zk_core::redis::Commands;

const END: Query = Query { name: "end a session", sql: "UPDATE sessions SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL" };
const END_ALL: Query = Query {
    name: "end all sessions",
    sql: "UPDATE sessions SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL AND id IS DISTINCT FROM $3 RETURNING id",
};

/// Also one that has ended: something may have gone wrong the first time.
pub async fn end(app: &App, session: Id) -> Result<(), Failed> {
    app.db.run(&END, [(&session as _, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    refuse_tokens_of(app, &[session]).await;
    let tx = app.db.begin().await?;
    // Otherwise it is long gone, and its devices went with it.
    if let Some(owner) = tx.one::<Id, _>(&OWNER, [(&session, Type::INT8)]).await? {
        tx.run(&HOLD_ACCOUNT, [(&owner, Type::INT8)]).await?;
        no_more_notifications(&tx, owner, &Whose::Session(session)).await?;
    }
    tx.commit().await
}

/// One that goes on, while the others end.
#[derive(Clone, Copy)]
pub struct Kept {
    pub session: Id,
    /// Its app signs up for notifications once more by itself. An older one
    /// doesn't, and would get none any more.
    pub signs_up_again: bool,
}

pub async fn end_all(app: &App, who: Id, but: Option<Kept>) -> Result<(), Failed> {
    let tx = app.db.begin().await?;
    let ended = end_all_in(&tx, who, but).await?;
    tx.commit().await?;
    ended.tell(app).await;
    Ok(())
}

/// Together with what somebody signs in with: once there is another password,
/// nobody may still be there with the old one. The account is held before. So
/// whoever signs in at this moment has done it already, and is found here, or
/// waits, and finds the other password.
pub async fn end_all_in(tx: &Transaction, who: Id, but: Option<Kept>) -> Result<Ended, Failed> {
    cancel_changes_of_address(tx, who).await?;
    let session = but.map(|kept| kept.session);
    let sessions = tx.all(&END_ALL, [(&who as _, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ), (&session, Type::INT8)]).await?;
    no_more_notifications(tx, who, &Whose::Person(but.filter(|kept| !kept.signs_up_again).map(|kept| kept.session))).await?;
    Ok(Ended { who, sessions })
}

#[must_use]
pub struct Ended {
    who: Id,
    sessions: Vec<Id>,
}

impl Ended {
    pub fn is_none(&self) -> bool {
        self.sessions.is_empty()
    }

    /// All that isn't in the database, once it is saved there. Every live
    /// connection is closed: whoever is still signed in opens a new one.
    pub async fn tell(self, app: &App) {
        refuse_tokens_of(app, &self.sessions).await;
        cancel_quick_login(app, self.who).await;
        disconnect(app, self.who);
    }
}

/// The token that goes with each request is good for a few minutes more. This
/// is what everybody who gets one asks for; without Redis it stays good.
async fn refuse_tokens_of(app: &App, sessions: &[Id]) {
    let mut commands = Commands::default();
    let seconds = app.tokens.access_seconds.to_string();
    for session in sessions {
        commands.push(&["SET", &format!("zekktris:revoked:session:{session}"), "1", "EX", &seconds]);
    }
    if !commands.is_empty() {
        app.redis.send(commands, Duration::from_secs(1)).await.ok();
    }
}

// ── What they left ──────────────────────────────────────────────────────────

const NO_NEW_ADDRESS: Query =
    Query { name: "cancel changes of address", sql: "UPDATE email_change_requests SET used_at = $2 WHERE user_id = $1 AND used_at IS NULL" };

/// By what somebody else could come back who had one of them: a code for
/// another device, and a mail that waits to be opened.
pub async fn cancel_what_they_left(app: &App, who: Id) -> Result<(), Failed> {
    cancel_quick_login(app, who).await;
    let tx = app.db.begin().await?;
    cancel_changes_of_address(&tx, who).await?;
    tx.commit().await
}

async fn cancel_quick_login(app: &App, who: Id) {
    if quick_login::cancel(&app.redis, who).await.is_err() {
        log!(Error, "session revoke: failed to cancel the quick-login code", err = "redis: no answer");
    }
}

/// Whoever opens such a mail holds the account, too: either we find it, or
/// they find it cancelled.
pub async fn cancel_changes_of_address(tx: &Transaction, who: Id) -> Result<(), Failed> {
    hold_account(tx, who).await?;
    tx.run(&NO_NEW_ADDRESS, [(&who as _, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ)]).await
}

// ── Where they got notifications ────────────────────────────────────────────

enum Whose {
    Session(Id),
    /// All of the owner's, but those of one session.
    Person(Option<Id>),
}

const OWNER: Query = Query { name: "whose session", sql: "SELECT user_id AS id FROM sessions WHERE id = $1" };
/// Its row comes before those of its devices, or we and a password reset could
/// each wait for the other.
const HOLD_ACCOUNT: Query = Query { name: "hold an account", sql: "SELECT 1 FROM users WHERE id = $1 FOR KEY SHARE" };

/// Their browsers go and are remembered, by a hash: whoever signs in there
/// again gets their notifications back.
macro_rules! drop_browsers {
    ($($whose:tt)+) => {
        concat!(
            "
WITH gone AS (DELETE FROM push_subscriptions WHERE ",
            $($whose)+,
            " RETURNING id, user_id, endpoint)
INSERT INTO dropped_push_endpoints (user_id, endpoint_hash, dropped_at)
SELECT user_id, encode(sha256(convert_to(endpoint, 'UTF8')), 'hex'), now() FROM gone ORDER BY id DESC LIMIT 200
ON CONFLICT (user_id, endpoint_hash) DO UPDATE SET dropped_at = excluded.dropped_at"
        )
    };
}

/// `$2` goes on, if there is one. What belongs to no session is from before
/// they did, and could be anybody's.
macro_rules! of_person {
    () => {
        "user_id = $1 AND ($2::int8 IS NULL OR session_id IS DISTINCT FROM $2)"
    };
}

struct Statements {
    remembered: Query,
    forgotten: Query,
    phones: Query,
}

const OF_SESSION: Statements = Statements {
    remembered: Query { name: "put a session's browsers away", sql: drop_browsers!("session_id = $1") },
    forgotten: Query { name: "drop a session's browsers", sql: "DELETE FROM push_subscriptions WHERE session_id = $1" },
    phones: Query { name: "drop a session's phones", sql: "DELETE FROM apns_device_tokens WHERE session_id = $1" },
};
const OF_PERSON: Statements = Statements {
    remembered: Query { name: "put somebody's browsers away", sql: drop_browsers!(of_person!()) },
    forgotten: Query { name: "drop somebody's browsers", sql: concat!("DELETE FROM push_subscriptions WHERE ", of_person!()) },
    phones: Query { name: "drop somebody's phones", sql: concat!("DELETE FROM apns_device_tokens WHERE ", of_person!()) },
};

/// As many as are ever given back (zk-people's devices.rs).
const TRIM: Query = Query {
    name: "trim the browsers put away",
    sql: "
DELETE FROM dropped_push_endpoints WHERE user_id = $1 AND endpoint_hash NOT IN (
  SELECT endpoint_hash FROM dropped_push_endpoints WHERE user_id = $1 ORDER BY dropped_at DESC, endpoint_hash LIMIT 200
)",
};

/// Remembering them is a courtesy. That they go is not: whoever had stolen the
/// session would go on reading what is written to its owner.
async fn no_more_notifications(tx: &Transaction, owner: Id, whose: &Whose) -> Result<(), Failed> {
    let run = async |of_session: &Query, of_person: &Query| match whose {
        Whose::Session(session) => tx.run(of_session, [(session, Type::INT8)]).await,
        Whose::Person(but) => tx.run(of_person, [(&owner as _, Type::INT8), (but, Type::INT8)]).await,
    };
    let remember = async {
        run(&OF_SESSION.remembered, &OF_PERSON.remembered).await?;
        tx.run(&TRIM, [(&owner, Type::INT8)]).await
    };
    if let Err(why) = tx.attempt(remember).await {
        log!(Warn, "push: could not remember the endpoints a sign-out dropped", code = why.code);
        run(&OF_SESSION.forgotten, &OF_PERSON.forgotten).await?;
    }
    run(&OF_SESSION.phones, &OF_PERSON.phones).await
}

// ── Their live connections ──────────────────────────────────────────────────

/// All of somebody's are closed. Whoever is still signed in opens a new one.
pub fn disconnect(app: &App, who: Id) {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Of {
        user_id: Id,
    }
    app.publish("_zk.internal.force_disconnect", &Audience::User { user_id: who }, &Of { user_id: who });
}

/// Only those of one session.
pub fn disconnect_session(app: &App, who: Id, session: Id) {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Of {
        user_id: Id,
        session_id: Id,
    }
    app.publish("_zk.internal.session_disconnect", &Audience::User { user_id: who }, &Of { user_id: who, session_id: session });
}
