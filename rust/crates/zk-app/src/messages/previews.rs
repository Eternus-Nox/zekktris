//! The previews under a message, of the links in it (resolveAndPersistEmbeds in
//! apps/api/src/services/embeds.ts).

use super::tell_how_it_looks;
use crate::app::App;
use crate::hidden::without_hidden;
use crate::previews::links;
use crate::rights::{EMBED_LINKS, Place};
use crate::there;
use std::sync::Arc;
use zk_core::db::{Failed, Json, Query, Type};
use zk_core::id::Id;

const NONE: Query = Query { name: "no previews", sql: "UPDATE messages SET embeds = '[]' WHERE id = $1" };
const SHOW: Query =
    Query { name: "show previews", sql: concat!("UPDATE messages SET embeds = $2 WHERE id = $1 AND ", there!("messages"), " RETURNING id") };

/// Instead of those it has. They take their time, and it may be gone by then.
pub async fn show(app: Arc<App>, place: Place, message: Id, text: String) -> Result<(), Failed> {
    // None of what is hidden: the page would give it away.
    let text = without_hidden(&text);
    let links = if place.rights.may(EMBED_LINKS) { links(&text) } else { Vec::new() };
    if links.is_empty() {
        return app.db.run(&NONE, [(&message, Type::INT8)]).await;
    }
    let looks = links.into_iter().map(|link| {
        let (app, link) = (app.clone(), link.to_owned());
        tokio::spawn(async move { app.previews.of(&link, true).await })
    });
    let looks: Vec<_> = looks.collect();
    let mut previews = Vec::new();
    for look in looks {
        previews.extend(look.await.ok().flatten());
    }
    let db = app.db.connection().await?;
    if db.any(&SHOW, [(&message, Type::INT8), (&Json::of(&previews), Type::JSONB)]).await? {
        tell_how_it_looks(&app, &db, &place, message).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rights::seen;
    use crate::scene::Scene;

    const GONE: [&str; 2] = ["DELETE FROM channels WHERE id = 7511", "DELETE FROM users WHERE id = 7501"];
    const THERE: [&str; 4] = [
        "INSERT INTO users (id, email, username, display_name, password_hash) VALUES (7501, '7501@x', 'u7501', 'u', 'x')",
        "INSERT INTO channels (id, type) VALUES (7511, 'dm')",
        "INSERT INTO dm_recipients (channel_id, user_id) VALUES (7511, 7501)",
        "INSERT INTO messages (id, channel_id, author_id, content, deleted_at) VALUES (7521, 7511, 7501, '', NULL), (7522, 7511, 7501, '', now())",
    ];

    #[tokio::test]
    async fn one_that_is_gone_by_then_gets_none() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let db = scene.app.db.connection().await.unwrap();
        for message in [7521, 7522] {
            let place = seen(&db, Id(7511), Id(7501)).await.unwrap();
            show(scene.app.clone(), place, Id(message), "https://10.0.0.1/".into()).await.unwrap();
        }
        let looked_at = Query { name: "test", sql: "SELECT 1 FROM messages WHERE id = 7521 AND embeds = '[]' OR id = 7522 AND embeds IS NULL" };
        assert_eq!(scene.other.rows(&looked_at, &[]).await.unwrap().len(), 2);
        scene.ends().await;
    }
}
