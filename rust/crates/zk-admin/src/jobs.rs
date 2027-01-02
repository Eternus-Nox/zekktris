//! What is done here without being asked (zk_app::jobs).

mod fitted;
mod old_files;
mod old_links;
mod smaller;

use crate::refusal::Refusal;
use crate::storage::sweep::{Swept, sweep};
use std::sync::Arc;
use zk_app::app::App;
use zk_app::jobs::{HOUR, Job, MINUTE, SECOND, counted, first_after, jobs, once_after, tidy};
use zk_core::db::Query;
use zk_core::id::Id;
use zk_core::row;

pub static ALL: &[Job] = jobs![
    "compress-pictures", |settings| settings.pictures_again.and(first_after(10 * MINUTE, settings.pictures_every)) => smaller::make,
    "fit-old-pictures", |_| once_after(3 * MINUTE) => fitted::fit,
    "old-files", |settings| settings.old_files.and(first_after(6 * MINUTE, 24 * HOUR)) => old_files::delete,
    "old-links", |_| first_after(30 * SECOND, HOUR) => old_links::give_keys,
    "unused-files", |_| first_after(5 * MINUTE, HOUR) => delete_unused_files,
    "perks", |_| first_after(6 * MINUTE, HOUR) => end_perks,
    "timed-bans", |_| first_after(6 * MINUTE, HOUR) => lift_bans,
];

row! {
    struct Oldest { id: Option<Id> }
}

/// It tells when this database began. The accounts of that time may be gone.
const OLDEST: Query = Query {
    name: "the oldest that there is",
    sql: "SELECT least((SELECT min(id) FROM users), (SELECT min(id) FROM channels), (SELECT min(id) FROM messages)) AS id",
};

/// Not those that are older than all there is. They are of another database, a lost one
/// perhaps, and there may be no other copy: whoever runs this decides about them.
async fn delete_unused_files(app: &Arc<App>) -> Result<(), Refusal> {
    let Some(Oldest { id: Some(oldest) }) = app.db.one(&OLDEST, []).await? else { return Ok(()) };
    let Swept { scanned, deleted } = sweep(app, oldest).await?;
    if deleted > 0 {
        log!(Info, "files that nothing shows were deleted", scanned = scanned, count = deleted);
    }
    Ok(())
}

// Both of these count for nothing once their time is over, whatever stands in the
// row: this only tidies up.

const PERKS: Query = Query { name: "perks that have run out are taken back", sql: counted!("DELETE FROM subscriptions WHERE expires_at < now()") };

async fn end_perks(app: &Arc<App>) -> Result<(), Refusal> {
    tidy(app, &PERKS).await
}

const BANS: Query = Query {
    name: "bans that have run out are lifted",
    sql: counted!("UPDATE users SET banned_at = NULL, banned_until = NULL, updated_at = now() WHERE banned_until <= now()"),
};

async fn lift_bans(app: &Arc<App>) -> Result<(), Refusal> {
    tidy(app, &BANS).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, File};
    use std::time::SystemTime;
    use zk_app::scene::Scene;

    const GONE: [&str; 2] = ["DELETE FROM channels WHERE id = 5", "DELETE FROM users WHERE id = 7781"];
    /// The accounts from when that channel was made are gone.
    const THERE: [&str; 2] = [
        "INSERT INTO users (id, username, display_name, email, password_hash) VALUES (7781, 'u7781', 'U', '7781@example.test', 'x')",
        "INSERT INTO channels (id, type) VALUES (5, 'group_dm')",
    ];

    #[tokio::test]
    async fn files_that_are_older_than_all_there_is_are_of_another_database() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let mut app = Arc::into_inner(App::for_tests().unwrap()).unwrap();
        app.uploads.folder = std::env::temp_dir().join(zk_core::random::hex());
        let app = Arc::new(app);
        let folder = |inside: &str| app.uploads.folder.join(inside);
        for id in ["1", "6", "7782"] {
            fs::create_dir_all(folder(id)).unwrap();
            File::open(folder(id)).unwrap().set_modified(SystemTime::now() - 2 * HOUR).unwrap();
        }
        assert_eq!(delete_unused_files(&app).await, Ok(()));
        assert_eq!(["1", "6", "7782"].map(|id| folder(id).exists()), [true, false, false]);
        fs::remove_dir_all(folder("")).unwrap();
        scene.ends().await;
    }
}
