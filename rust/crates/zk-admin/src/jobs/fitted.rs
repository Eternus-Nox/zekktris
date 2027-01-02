//! Pictures from before they were fitted to their spots (zk_app::spots,
//! apps/api/src/services/oldPictures.ts): megabytes, of which everybody sees only the
//! middle. This fits each of them, once, so that nobody has to upload theirs again.
//!
//! Ids grow with time, so a lower one than at the first start of a version that fits
//! pictures means: hasn't been through. The old file stays for a month: a database from
//! before, like the backup that an update makes, still names it.
//!
//! Webhooks keep theirs: each of their messages holds the address that it was posted
//! with, and would lose the picture.

use crate::disk::on_disk;
use crate::refusal::{Refusal, internal};
use std::fs::File;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use tokio::time::sleep;
use zk_app::app::App;
use zk_app::files::path_at;
use zk_app::people::profile_changed;
use zk_app::servers::server;
use zk_app::spots::{AVATAR, BANNER, Spot};
use zk_app::store::Sent;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Query, Type};
use zk_core::id::Id;
use zk_core::row;

/// Between two of them. One that moves keeps a core busy for seconds.
const PAUSE: Duration = Duration::from_millis(250);
const MONTH: Duration = Duration::from_secs(30 * 24 * 60 * 60);

/// Where there are some.
struct Place {
    of_a_server: bool,
    spot: &'static Spot,
    all: Query,
    /// Only if the old one is still what is there.
    change: Query,
}

macro_rules! place {
    ($table:literal, $column:literal, $spot:expr) => {
        Place {
            of_a_server: matches!($table.as_bytes(), b"guilds"),
            spot: &$spot,
            all: Query {
                name: concat!("all of ", $table, ".", $column),
                sql: concat!("SELECT id, ", $column, " AS url FROM ", $table, " WHERE ", $column, " LIKE '/cdn/%' ORDER BY id"),
            },
            change: Query {
                name: concat!("a fitted one in ", $table, ".", $column),
                sql: concat!("UPDATE ", $table, " SET ", $column, " = $3 WHERE id = $1 AND ", $column, " = $2 RETURNING 1"),
            },
        }
    };
}

const PLACES: [Place; 4] = [
    place!("users", "avatar_url", AVATAR),
    place!("users", "banner_url", BANNER),
    place!("guilds", "icon_url", AVATAR),
    place!("guilds", "banner_url", BANNER),
];

row! {
    struct Shown { id: Id, url: String }
}

row! {
    struct Since { value: String }
}

const SINCE: Query = Query {
    name: "since when pictures are fitted",
    sql: "
WITH new AS (
  INSERT INTO instance_settings (key, value) VALUES ('pictures.fitted_since', $1)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now() WHERE instance_settings.value IS NULL RETURNING value
)
SELECT value FROM new UNION ALL SELECT value FROM instance_settings WHERE key = 'pictures.fitted_since' AND value IS NOT NULL",
};
const IN_A_MESSAGE: Query = Query { name: "whether a file is in a message", sql: "SELECT 1 FROM attachments WHERE id = $1" };

pub async fn fit(app: &Arc<App>) -> Result<(), Refusal> {
    if !app.media.is_there() {
        return Ok(());
    }
    let since: Option<Since> = app.db.one(&SINCE, [(&app.ids.next().to_string(), Type::TEXT)]).await?;
    let since = since.and_then(|since| Id::parse(&since.value)).ok_or_else(|| internal("pictures.fitted_since is no id"))?;
    let (mut fitted, mut before, mut after) = (0, 0, 0);
    for place in &PLACES {
        let all: Vec<Shown> = app.db.connection().await?.all_long(&place.all, []).await?;
        for Shown { id, url } in all {
            if app.tasks.are_to_end() {
                return Ok(());
            }
            let Some((file, path)) = path_at(&url).filter(|(file, _)| *file < since) else { continue };
            match fit_one(app, place, id, &url, file, path).await {
                Ok(None) => continue,
                Ok(Some([old, new])) => (fitted, before, after) = (fitted + 1, before + old, after + new),
                // Damaged, or too large to be shown as it is: it stays.
                Err(why) if why.fault.is_none() => log!(Info, "an old picture was left as it is", of = id, err = why.said()),
                Err(why) => log!(Warn, "an old picture couldn't be fitted", of = id, err = why.why()),
            }
            sleep(PAUSE).await;
        }
    }
    if fitted > 0 {
        log!(Info, "old pictures were fitted to their spots", count = fitted, bytesBefore = before, bytesAfter = after);
    }
    Ok(())
}

/// How large it was and is. `None`: it isn't one of them.
async fn fit_one(app: &Arc<App>, place: &Place, of: Id, url: &str, file: Id, path: PathBuf) -> Result<Option<[u64; 2]>, Refusal> {
    // Anyone may name any address as their picture. What is in a message stays there.
    if app.db.any(&IN_A_MESSAGE, [(&file, Type::INT8)]).await? {
        return Ok(None);
    }
    let (path, folder) = (app.uploads.folder.join(path), app.uploads.folder.join(file.to_string()));
    let Ok(old) = Sent::copy(app, &path).await else { return Ok(None) };
    on_disk(move || leave_for_a_month(&folder)).await?;

    let size = old.size;
    let new = app.fit(old, place.spot, "The picture", None).await?;
    let (address, new_size) = (new.address.clone(), new.size);
    let tx = app.db.begin().await?;
    if !tx.any(&place.change, [(&of, Type::INT8), (&url, Type::TEXT), (&address, Type::TEXT)]).await? {
        return Ok(None);
    }
    new.stays();
    tx.commit().await?;
    tell(app, &app.db.connection().await?, place, of).await?;
    Ok(Some([size, new_size]))
}

/// The sweep of unused files goes by the date of the folder.
fn leave_for_a_month(folder: &Path) -> io::Result<()> {
    File::open(folder)?.set_modified(SystemTime::now() + MONTH)
}

async fn tell(app: &App, db: &Connection, place: &Place, of: Id) -> Result<(), Refusal> {
    if !place.of_a_server {
        profile_changed(app, db, of).await?;
    } else if let Some(server) = server(db, of).await? {
        app.publish("GUILD_UPDATE", &Audience::Guild { guild_id: of }, &server);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use zk_app::scene::Scene;

    const GONE: [&str; 1] = ["DELETE FROM users WHERE id = 7771"];
    const THERE: [&str; 1] = ["INSERT INTO users (id, username, display_name, email, password_hash, avatar_url) VALUES (7771, 'u7771', 'U', '7771@example.test', 'x', '/cdn/7772/a.png')"];
    /// One dot.
    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x06\0\0\0\x1f\x15\xc4\x89";

    row! {
        struct Now { avatar_url: String }
    }
    const NOW: Query = Query { name: "test", sql: "SELECT avatar_url FROM users WHERE id = 7771" };

    #[tokio::test]
    async fn a_picture_that_somebody_changes_meanwhile_is_theirs() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let mut app = Arc::into_inner(App::for_tests().unwrap()).unwrap();
        app.uploads.folder = std::env::temp_dir().join(zk_core::random::hex());
        let app = Arc::new(app);
        let folder = |inside: &str| app.uploads.folder.join(inside);
        fs::create_dir_all(folder("7772")).unwrap();
        fs::write(folder("7772/a.png"), PNG).unwrap();
        let fit = || fit_one(&app, &PLACES[0], Id(7771), "/cdn/7772/a.png", Id(7772), "7772/a.png".into());
        let now = async || app.db.one::<Now, 0>(&NOW, []).await.unwrap().unwrap().avatar_url;

        let theirs = ["UPDATE users SET avatar_url = '/cdn/7773/new.png' WHERE id = 7771"];
        assert_eq!(scene.meanwhile(&theirs, fit()).await, Ok(None));
        assert_eq!(now().await, "/cdn/7773/new.png");
        // What was made in vain goes by itself.
        for _ in 0..200 {
            if fs::read_dir(folder("")).unwrap().count() == 1 {
                break;
            }
            sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(fs::read_dir(folder("")).unwrap().count(), 1);

        scene.run(&["UPDATE users SET avatar_url = '/cdn/7772/a.png' WHERE id = 7771"]).await;
        // Without zk-media it is stored as it is.
        assert_eq!(fit().await, Ok(Some([PNG.len() as u64; 2])));
        let new = now().await;
        assert!(new.ends_with("/avatar.png"), "{new}");
        assert_eq!(fs::read(folder(new.strip_prefix("/cdn/").unwrap())).unwrap(), PNG);
        let stays = fs::metadata(folder("7772")).unwrap().modified().unwrap().duration_since(SystemTime::now()).unwrap();
        assert!(stays > MONTH - Duration::from_secs(60) && stays <= MONTH);
        fs::remove_dir_all(folder("")).unwrap();
        scene.ends().await;
    }
}
