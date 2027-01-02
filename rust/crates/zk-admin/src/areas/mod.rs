//! What is answered here, by area.

mod backups;
pub mod health;
mod links;
mod monitor;
mod overview;
mod people;
mod perks;
pub mod security;
mod servers;
mod storage;
mod upkeep;

use crate::routes::Route;

pub static ALL: &[(&str, &[Route])] = &[
    ("monitor", monitor::ROUTES),
    ("overview", overview::ROUTES),
    ("staff-and-backups", backups::ROUTES),
    ("staff-and-links", links::ROUTES),
    ("staff-and-people", people::ROUTES),
    ("staff-and-perks", perks::ROUTES),
    ("staff-and-security", security::ROUTES),
    ("staff-and-servers", servers::ROUTES),
    ("staff-and-storage", storage::ROUTES),
    ("staff-and-upkeep", upkeep::ROUTES),
];

#[cfg(test)]
mod tests {
    use super::*;
    use crate::somebody::{gone, somebody};
    use zk_app::scene::Scene;
    use zk_core::id::Id;

    /// What a moderator can ask for without naming anybody.
    const OPEN: [&str; 3] = ["GET /api/v1/admin/users", "GET /api/v1/admin/guilds", "GET /api/v1/admin/security/events"];

    /// Every route there is, also those of tomorrow. Only `/metrics` asks for a token instead.
    #[tokio::test]
    async fn is_for_nobody_but_the_staff() {
        let there = [
            somebody!(7310), somebody!(7311, "is_moderator" "true"), somebody!(7312, "is_admin" "true", "banned_at" "now()"), somebody!(7313, "is_admin" "true", "deleted_at" "now()"),
        ];
        let Some(scene) = Scene::with(&[gone!(7310, 7313)], &there).await else { return };
        let ours = ALL.iter().flat_map(|(_, routes)| *routes).filter(|route| route.run.is_some() && route.path != "/metrics");
        for route in ours {
            let name = format!("{} {}", route.method, route.path);
            for (who, status, why) in [
                (None, 401, "Authentication required"), (Some(7310), 403, "Instance staff required"), (Some(7311), 403, "Instance admin required"),
                (Some(7312), 403, "Instance staff required"), (Some(7313), 403, "Instance staff required"),
            ] {
                // That is no id, so whoever is let in gets no further.
                let refused = scene.ask(route, who.map(Id), "x").await.err();
                let is_refused = refused.is_some_and(|no| no.status == status && no.body().contains(why));
                assert_eq!(is_refused, who != Some(7311) || !OPEN.contains(&name.as_str()), "{name}: {who:?}");
            }
        }
        scene.ends().await;
    }
}
