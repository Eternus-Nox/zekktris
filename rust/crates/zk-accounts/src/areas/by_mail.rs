//! What somebody does with a link that was mailed to them, and how they get one
//! (apps/api/src/routes/auth.ts and users.ts).

mod another_address;
mod confirming;
mod forgotten;

use crate::routes::{Route, routes};
use crate::signin::{account, anyone, anyone_signed_in, person, sign_in};

pub static ROUTES: &[Route] = routes![
    GET "/api/v1/auth/email-verification-required" => anyone(confirming::is_needed),
    POST "/api/v1/auth/verify-email" => anyone_signed_in(confirming::confirm),
    POST "/api/v1/auth/resend-verification" => person(confirming::send_again),
    POST "/api/v1/auth/change-unverified-email" => account(confirming::send_elsewhere),
    POST "/api/v1/auth/forgot-password" => anyone(forgotten::send),
    POST "/api/v1/auth/reset-password" => anyone(forgotten::reset),
    POST "/api/v1/users/@me/email/change-request" => sign_in(another_address::ask),
    POST "/api/v1/auth/confirm-email-change" => anyone(another_address::confirm),
];
