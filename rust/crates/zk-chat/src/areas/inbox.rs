//! What concerns one person: where they were mentioned, what they have read,
//! kept, and are yet to say (apps/api/src/routes/users.ts, and messages.ts for
//! reading a channel).

mod mentions;
mod read_marks;
mod saved;
mod scheduled;

use crate::routes::{Route, routes};
use crate::signin::account;

pub static ROUTES: &[Route] = routes![
    GET "/api/v1/users/@me/mentions" => account(mentions::mentions),
    POST "/api/v1/users/@me/mentions/clear" => account(mentions::clear),
    DELETE "/api/v1/users/@me/mentions/:messageId" => account(mentions::dismiss),
    GET "/api/v1/users/@me/read-states" => account(read_marks::read_states),
    POST "/api/v1/channels/:channelId/messages/:messageId/ack" => account(read_marks::read),
    POST "/api/v1/guilds/:guildId/read" => account(read_marks::read_server),
    GET "/api/v1/users/@me/saved" => account(saved::saved),
    GET "/api/v1/users/@me/saved/members" => account(saved::saved_among),
    POST "/api/v1/users/@me/saved/:messageId" => account(saved::save),
    DELETE "/api/v1/users/@me/saved/:messageId" => account(saved::unsave),
    GET "/api/v1/users/@me/scheduled-messages" => account(scheduled::scheduled),
    POST "/api/v1/channels/:channelId/scheduled-messages" => account(scheduled::schedule),
    DELETE "/api/v1/users/@me/scheduled-messages/:id" => account(scheduled::cancel),
];
