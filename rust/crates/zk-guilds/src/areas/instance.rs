//! About this server (apps/api/src/routes/instance.ts).

use crate::request::{Answer, Cx, ok, ok_with};
use crate::routes::{Route, routes};
use crate::signin::{account, anyone};
use zk_app::tiers::Tiers;
use zk_core::id::Id;

pub static ROUTES: &[Route] = routes![
    GET "/api/v1/instance/info" => anyone(info),
    GET "/api/v1/instance/monetization" => account(perks),
];

/// The apps ask for this before anyone signs in: whether there is a Zekktris
/// server at an address, and what it offers.
async fn info(cx: &Cx, (): ()) -> Answer {
    ok(&cx.about)
}

async fn perks(cx: &Cx, _: Id) -> Answer {
    ok_with("config", &Tiers::read(&cx.db.connection().await?).await?)
}
