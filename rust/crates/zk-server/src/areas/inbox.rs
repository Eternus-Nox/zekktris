//! What concerns one person: where they were mentioned, what they have read,
//! kept, and are yet to say (apps/api/src/routes/users.ts, and messages.ts for
//! reading a channel).

mod mentions;
mod read_marks;
mod saved;
mod scheduled;

use crate::routes::{Route, routes};
use crate::signin::person;

pub const ROUTES: &[Route] = routes![
    GET "/api/v1/users/@me/mentions" => person(mentions::mentions),
    POST "/api/v1/users/@me/mentions/clear" => person(mentions::clear),
    DELETE "/api/v1/users/@me/mentions/:messageId" => person(mentions::dismiss),
    GET "/api/v1/users/@me/read-states" => person(read_marks::read_states),
    POST "/api/v1/channels/:channelId/messages/:messageId/ack" => person(read_marks::read),
    POST "/api/v1/guilds/:guildId/read" => person(read_marks::read_server),
    GET "/api/v1/users/@me/saved" => person(saved::saved),
    GET "/api/v1/users/@me/saved/members" => person(saved::saved_among),
    POST "/api/v1/users/@me/saved/:messageId" => person(saved::save),
    DELETE "/api/v1/users/@me/saved/:messageId" => person(saved::unsave),
    GET "/api/v1/users/@me/scheduled-messages" => person(scheduled::scheduled),
    POST "/api/v1/channels/:channelId/scheduled-messages" => person(scheduled::schedule),
    DELETE "/api/v1/users/@me/scheduled-messages/:id" => person(scheduled::cancel),
];
