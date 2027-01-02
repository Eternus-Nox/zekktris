//! What is done here without being asked (zk_app::jobs).

use crate::app::App;
use crate::areas::servers::discovery::count_members_of_all;
use crate::refusal::Refusal;
use crate::removing::server::empty_all;
use std::sync::Arc;
use zk_app::jobs::{HOUR, Job, MINUTE, SECOND, counted, first_after, jobs, tidy_with};
use zk_core::db::{Query, Type};

pub static ALL: &[Job] = jobs![
    "deleted-servers", |_| first_after(5 * MINUTE, HOUR) => empty_all,
    "invites", |settings| settings.old_invites.and(first_after(MINUTE, 6 * HOUR)) => forget_invites,
    "member-counts", |_| first_after(30 * SECOND, 10 * MINUTE) => count_members_of_all,
];

/// Run out or used up. For a while whoever looks after a server still sees them.
/// Nearly every one lives for 24 hours, so there would be more and more.
const OLD_INVITES: Query = Query {
    name: "invites that ended long ago are forgotten",
    sql: counted!(
        "DELETE FROM invites WHERE expires_at < now() - make_interval(days => $1) OR uses >= max_uses AND created_at < now() - make_interval(days => $1)"
    ),
};

async fn forget_invites(app: &Arc<App>) -> Result<(), Refusal> {
    let Some(days) = app.jobs.settings.old_invites else { return Ok(()) };
    tidy_with(app, &OLD_INVITES, [(&days, Type::INT4)]).await
}
