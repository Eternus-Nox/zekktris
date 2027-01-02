//! Saying no. The apps know the codes and show the messages, so both are
//! Node's (apps/api/src/errors.ts).

use hyper::StatusCode;
use serde::Serialize;
use serde_json::json;
use std::time::Duration;
use zk_core::db::{Failed, Millis};
use zk_core::json::Object;
use zk_core::{redis, time};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    pub status: StatusCode,
    code: &'static str,
    pub message: String,
    /// JSON.
    details: Option<String>,
    /// Seconds until it is worth trying again.
    pub wait: Option<u64>,
    pub fault: Option<Fault>,
}

/// What went wrong on our side. For the log, never for the apps.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fault {
    pub why: String,
    /// It has nothing to do with what was asked, and Node would fare no better.
    pub passes: bool,
}

impl Refusal {
    fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Refusal {
        Refusal { status, code, message: message.into(), details: None, wait: None, fault: None }
    }

    /// With something for the apps to go by.
    pub fn with(self, details: serde_json::Value) -> Refusal {
        Refusal { details: Some(details.to_string()), ..self }
    }

    /// In other words than usual.
    pub fn saying(self, message: &str) -> Refusal {
        Refusal { message: message.into(), ..self }
    }

    /// What people read.
    pub fn said(&self) -> &str {
        &self.message
    }

    /// For the log: nobody's words or names.
    pub fn why(&self) -> String {
        self.fault.as_ref().map_or_else(|| self.code.into(), |fault| fault.why.clone())
    }

    pub fn body(&self) -> String {
        let mut out = String::new();
        let mut whole = Object::new(&mut out);
        let mut error = Object::new(whole.key("error"));
        error.text("code", self.code).text("message", &self.message);
        if let Some(details) = &self.details {
            error.raw("details", details);
        }
        error.end();
        whole.end();
        out
    }
}

pub fn bad_request(message: &str) -> Refusal {
    Refusal::new(StatusCode::BAD_REQUEST, "BAD_REQUEST", message)
}

pub fn unauthenticated(message: &str) -> Refusal {
    Refusal::new(StatusCode::UNAUTHORIZED, "UNAUTHENTICATED", message)
}

pub fn token_expired(message: &str) -> Refusal {
    Refusal::new(StatusCode::UNAUTHORIZED, "TOKEN_EXPIRED", message)
}

pub fn token_invalid(message: &str) -> Refusal {
    Refusal::new(StatusCode::UNAUTHORIZED, "TOKEN_INVALID", message)
}

/// It doesn't say which of them is wrong, or whether there is such an account.
pub fn invalid_credentials() -> Refusal {
    Refusal::new(StatusCode::UNAUTHORIZED, "INVALID_CREDENTIALS", "Email or password is incorrect")
}

pub fn forbidden(message: &str) -> Refusal {
    Refusal::new(StatusCode::FORBIDDEN, "FORBIDDEN", message)
}

/// One of these would do.
pub fn missing_permission(names: &[&str]) -> Refusal {
    let details = Some(format!(r#"{{"required":["{}"]}}"#, names.join(r#"",""#)));
    Refusal { details, ..Refusal::new(StatusCode::FORBIDDEN, "MISSING_PERMISSIONS", "Missing required permissions") }
}

/// On the whole site, not in one server.
pub fn muted(until: Option<Millis>) -> Refusal {
    let (message, until) = match until {
        Some(Millis(at)) => (format!("You're muted until {} and can't post or talk.", time::in_words(at)), format!(r#""{}""#, time::iso(at))),
        None => ("You're muted and can't post or talk.".to_owned(), "null".to_owned()),
    };
    Refusal { details: Some(format!(r#"{{"until":{until}}}"#)), ..Refusal::new(StatusCode::FORBIDDEN, "INSTANCE_MUTED", message) }
}

/// By a moderator, in one server.
pub fn timed_out(until: Millis) -> Refusal {
    Refusal::new(StatusCode::FORBIDDEN, "TIMED_OUT", "You have been timed out in this server").with(json!({ "until": until }))
}

/// For what their guardian keeps them from; without one, a child can do next
/// to nothing. The apps have a page about each of `what`.
pub fn by_guardian(message: &str, what: &str) -> Refusal {
    forbidden(message).with(json!({ "supervisionRestricted": what }))
}

/// By a rule of the server.
pub fn stopped_by(rule: &str, is_timed_out: bool) -> Refusal {
    let details = json!({ "ruleName": rule, "timeoutApplied": is_timed_out });
    Refusal::new(StatusCode::BAD_REQUEST, "AUTOMOD_BLOCKED", "Message blocked by server moderation rule").with(details)
}

/// The apps offer to send the letter with the link again.
pub fn email_not_verified(message: &str) -> Refusal {
    Refusal::new(StatusCode::FORBIDDEN, "EMAIL_NOT_VERIFIED", message)
}

/// By the link of a mail, while they are signed out. The web app lets them sign
/// in and brings them back.
pub fn sign_in_to_verify() -> Refusal {
    Refusal::new(StatusCode::UNAUTHORIZED, "SIGN_IN_TO_VERIFY", "Sign in to confirm your email.")
}

/// While they are signed in to another account than the one it was sent for.
pub fn wrong_account() -> Refusal {
    let message = "This link is for a different account. Sign out, then sign in as that account.";
    Refusal::new(StatusCode::FORBIDDEN, "WRONG_ACCOUNT", message)
}

/// Whoever waits for a mail has to know that none will come. Why is in the log.
pub fn not_mailed() -> Refusal {
    Refusal::new(StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL", "Could not send the verification email")
}

/// Someone who has yet to agree to the rules of the server.
pub fn rules_first() -> Refusal {
    Refusal::new(StatusCode::FORBIDDEN, "PENDING_ACKNOWLEDGMENT", "You need to acknowledge the server rules first")
}

pub fn conflict(message: &str) -> Refusal {
    Refusal::new(StatusCode::CONFLICT, "CONFLICT", message)
}

/// For a statement that fails when there is something of that name already.
pub fn taken(message: String) -> impl FnOnce(Failed) -> Refusal {
    move |failed| if failed.is_taken() { conflict(&message) } else { failed.into() }
}

/// Whoever runs this server has to set it up first.
pub fn unavailable(message: &str) -> Refusal {
    Refusal::new(StatusCode::SERVICE_UNAVAILABLE, "SERVICE_UNAVAILABLE", message)
}

/// There is nothing at such an address, whoever asks.
pub fn nowhere() -> Refusal {
    Refusal::new(StatusCode::NOT_FOUND, "NOT_FOUND", "Not found")
}

/// `Channel` becomes "Channel not found".
pub fn not_found(what: &str) -> Refusal {
    Refusal::new(StatusCode::NOT_FOUND, "NOT_FOUND", format!("{what} not found"))
}

pub fn too_often(wait: Duration) -> Refusal {
    let seconds = wait.as_millis().div_ceil(1000) as u64;
    let details = Some(format!(r#"{{"retryAfterSeconds":{seconds}}}"#));
    Refusal { details, wait: Some(seconds.max(1)), ..Refusal::new(StatusCode::TOO_MANY_REQUESTS, "RATE_LIMITED", "Too many requests") }
}

pub fn too_large() -> Refusal {
    larger("Request body too large")
}

/// Than something may be.
pub fn larger(message: &str) -> Refusal {
    Refusal::new(StatusCode::PAYLOAD_TOO_LARGE, "PAYLOAD_TOO_LARGE", message)
}

/// A step on the way to a value: its name, or its place in a list.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(untagged)]
pub enum Step {
    Name(&'static str),
    At(usize),
}

/// One thing wrong with what was sent, as zod says it.
#[derive(Debug, Serialize)]
pub struct Issue {
    pub path: Vec<Step>,
    pub message: String,
    pub code: &'static str,
}

/// All that is wrong at once. The apps show the first.
pub fn validation(issues: &[Issue]) -> Refusal {
    let first = issues.first().map_or("Request validation failed", |i| &i.message);
    let details = serde_json::to_string(issues).ok().map(|all| format!(r#"{{"issues":{all}}}"#));
    Refusal { details, ..Refusal::new(StatusCode::BAD_REQUEST, "VALIDATION_FAILED", first) }
}

pub fn internal(fault: impl ToString) -> Refusal {
    Fault { why: fault.to_string(), passes: false }.into()
}

impl From<Fault> for Refusal {
    fn from(fault: Fault) -> Refusal {
        Refusal { fault: Some(fault), ..Refusal::new(StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL", "Internal server error") }
    }
}

impl From<Failed> for Refusal {
    fn from(failed: Failed) -> Refusal {
        match failed.code.as_str() {
            // A zero byte in a text, which Postgres can't hold.
            "22021" | "22P05" => bad_request("This text cannot be stored"),
            // What it belongs to went a moment ago.
            "23503" => Refusal::new(StatusCode::NOT_FOUND, "NOT_FOUND", "This was just deleted"),
            _ => Fault { why: failed.to_string(), passes: failed.passes() }.into(),
        }
    }
}

/// For what can't be done without Redis.
impl From<redis::Failed> for Refusal {
    fn from(_: redis::Failed) -> Refusal {
        Fault { why: "redis: no answer".into(), passes: true }.into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn says_what_node_says() {
        let missing = missing_permission(&["KICK_MEMBERS", "BAN_MEMBERS"]).body();
        assert_eq!(missing, r#"{"error":{"code":"MISSING_PERMISSIONS","message":"Missing required permissions","details":{"required":["KICK_MEMBERS","BAN_MEMBERS"]}}}"#);
        let wait = too_often(Duration::from_millis(1001));
        assert_eq!(wait.body(), r#"{"error":{"code":"RATE_LIMITED","message":"Too many requests","details":{"retryAfterSeconds":2}}}"#);
        assert_eq!((wait.wait, too_often(Duration::ZERO).wait), (Some(2), Some(1)));
        assert_eq!(not_found("Channel").body(), r#"{"error":{"code":"NOT_FOUND","message":"Channel not found"}}"#);
        assert_eq!(
            muted(Some(Millis(1_797_942_752_776))).body(),
            r#"{"error":{"code":"INSTANCE_MUTED","message":"You're muted until Tue, 22 Dec 2026 12:32:32 GMT and can't post or talk.","details":{"until":"2026-12-22T12:32:32.776Z"}}}"#
        );
        // What a query failed with is for the log alone.
        let failed = Refusal::from(Failed { query: "rights", code: "57014".into() });
        assert_eq!(failed.fault, Some(Fault { why: "rights: 57014".into(), passes: true }));
        assert_eq!(failed.body(), r#"{"error":{"code":"INTERNAL","message":"Internal server error"}}"#);
        let gone = Refusal::from(Failed { query: "make a role", code: "23503".into() });
        assert_eq!((gone.status, gone.fault), (StatusCode::NOT_FOUND, None));
    }
}
