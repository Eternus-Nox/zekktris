//! What the staff has written down about somebody, for each other.

use crate::refusal::{forbidden, not_found};
use crate::request::{Answer, Cx, just_ok, ok, ok_with};
use crate::rules::trimmed;
use crate::staff::Staff;
use serde::Serialize;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Note { id: Id, body: String, created_at: Millis }
}
row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Author { id: Id, username: String, display_name: String }
}

const NOTES: Query = Query {
    name: "notes about somebody",
    sql: "
SELECT n.id, n.body, n.created_at, a.id, a.username, a.display_name FROM staff_notes n LEFT JOIN users a ON a.id = n.author_id
WHERE n.user_id = $1 ORDER BY n.created_at DESC, n.id DESC LIMIT 200",
};

pub async fn all(cx: &Cx, me: Staff) -> Answer {
    #[derive(Serialize)]
    struct Shown {
        #[serde(flatten)]
        note: Note,
        author: Option<Author>,
    }
    let who = cx.path_id("id")?;
    let db = cx.db.connection().await?;
    me.may_look_at(&db, who).await?;
    let notes: Vec<(Note, Option<Author>)> = db.all(&NOTES, [(&who, Type::INT8)]).await?;
    ok_with("notes", &notes.into_iter().map(|(note, author)| Shown { note, author }).collect::<Vec<_>>())
}

const ADD: Query = Query {
    name: "note something about somebody",
    sql: "INSERT INTO staff_notes (id, user_id, author_id, body) SELECT $1, id, $3, $4 FROM users WHERE id = $2 AND deleted_at IS NULL RETURNING id, body, created_at",
};

pub async fn add(cx: &Cx, me: Staff) -> Answer {
    #[derive(Serialize)]
    struct Added {
        ok: bool,
        note: Note,
    }
    let who = cx.path_id("id")?;
    let mut body = cx.body().await?;
    let text = body.must("body", trimmed(1..=2000));
    body.done()?;
    let (tx, me) = me.begin(cx, who).await?;
    let note = tx.one(&ADD, [(&cx.ids.next() as _, Type::INT8), (&who as _, Type::INT8), (&me.who as _, Type::INT8), (&text as _, Type::TEXT)]).await?;
    let note = note.ok_or_else(|| not_found("User"))?;
    me.note_in(cx, &tx, "staff_note", who, "Added a staff note").await;
    tx.commit().await?;
    ok(&Added { ok: true, note })
}

row! {
    struct Written { author_id: Option<Id> }
}

const WHOSE: Query = Query { name: "who wrote a note", sql: "SELECT author_id FROM staff_notes WHERE id = $1 AND user_id = $2 FOR UPDATE" };
const REMOVE: Query = Query { name: "remove a note", sql: "DELETE FROM staff_notes WHERE id = $1" };

/// Moderators take back only what they have written themselves.
pub async fn remove(cx: &Cx, me: Staff) -> Answer {
    let mut path = cx.path();
    let (who, note) = (path.id("id"), path.id("noteId"));
    path.done()?;
    let (tx, me) = me.begin(cx, who).await?;
    let written: Option<Written> = tx.one(&WHOSE, [(&note, Type::INT8), (&who, Type::INT8)]).await?;
    let Written { author_id } = written.ok_or_else(|| not_found("Note"))?;
    if !me.is_admin && author_id != Some(me.who) {
        return Err(forbidden("Moderators can only delete their own notes"));
    }
    tx.run(&REMOVE, [(&note, Type::INT8)]).await?;
    me.note_in(cx, &tx, "staff_note", who, "Deleted a staff note").await;
    tx.commit().await?;
    just_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::somebody::{gone, somebody, there_is};
    use serde_json::json;
    use tokio::join;
    use zk_app::scene::Scene;

    #[tokio::test]
    async fn of_two_who_take_back_a_note_one_finds_it() {
        let there = [
            somebody!(7320, "is_admin" "true"), somebody!(7321), "INSERT INTO staff_notes (id, user_id, author_id, body) VALUES (7322, 7321, 7320, 'x')",
        ];
        let Some(scene) = Scene::with(&[gone!(7320, 7321)], &there).await else { return };
        let me = Staff { who: Id(7320), is_admin: true };
        let asked = || scene.asked(&[("id", Id(7321)), ("noteId", Id(7322))], &json!({}));
        let (one, other) = (asked(), asked());
        let (one, other) = join!(remove(&one, me), remove(&other, me));
        let mut said = [one, other].map(|answer| answer.map_or_else(|no| no.status.as_u16(), |reply| reply.status.as_u16()));
        said.sort_unstable();
        assert_eq!(said, [200, 404]);
        assert!(there_is(&scene, "SELECT FROM security_events WHERE user_id = 7321 AND actor_id = 7320 AND detail = 'Deleted a staff note' HAVING count(*) = 1").await);
        scene.ends().await;
    }

    #[tokio::test]
    async fn nothing_is_noted_about_somebody_who_goes_in_this_moment() {
        let Some(scene) = Scene::with(&[gone!(7323, 7324)], &[somebody!(7323, "is_admin" "true"), somebody!(7324)]).await else { return };
        let asked = scene.asked(&[("id", Id(7324))], &json!({ "body": "x" }));
        let added = scene.meanwhile(&["UPDATE users SET deleted_at = now() WHERE id = 7324"], add(&asked, Staff { who: Id(7323), is_admin: true })).await;
        assert_eq!(added.err().unwrap().status, 404);
        assert!(!there_is(&scene, "SELECT FROM staff_notes WHERE user_id = 7324").await);
        scene.ends().await;
    }
}
