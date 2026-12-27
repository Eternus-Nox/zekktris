//! Words of which guardians want to hear when their child writes or gets them
//! (apps/api/src/services/supervision.ts).

use crate::app::App;
use crate::grown_up;
use serde::Serialize;
use zk_core::bus::Audience;
use zk_core::db::{Failed, Query, Type};
use zk_core::id::Id;
use zk_core::{js, row};

row! {
    struct Child { id: Id, name: String, words: Vec<String>, guardians: Vec<Id> }
}

/// Those among them who are watched over, the one who wrote first.
const CHILDREN: Query = Query {
    name: "children and their words",
    sql: concat!(
        "
SELECT u.id, coalesce(nullif(u.display_name, ''), u.username) AS name, words, guardians
FROM users u CROSS JOIN LATERAL (
  SELECT ARRAY(SELECT word FROM child_watch_words WHERE child_id = u.id ORDER BY word) AS words,
    ARRAY(SELECT parent_id FROM parent_child_links WHERE child_id = u.id AND status = 'active' ORDER BY parent_id) AS guardians
) x
WHERE u.id = ANY($1) AND ",
        grown_up!("u"),
        " IS NOT TRUE AND words <> '{}' AND guardians <> '{}'
ORDER BY u.id <> $2"
    ),
};

const NOTE: Query = Query {
    name: "note a word",
    sql: "
INSERT INTO flagged_messages (id, child_id, message_id, channel_id, matched_word, direction)
VALUES ($1, $2, $3, $4, $5, $6::text::flag_direction)",
};

/// What somebody wrote, in a message that is there already.
pub struct Written<'a> {
    pub text: &'a str,
    /// What it said until now. The guardians know what was in that.
    pub before: &'a str,
    pub by: Id,
    /// The other one, in a DM of two.
    pub to: Option<Id>,
    pub channel: Id,
    pub message: Id,
}

/// Notes the words that are in it, and tells the guardians.
pub async fn look_for(app: &App, written: &Written<'_>) -> Result<(), Failed> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Flag<'a> {
        child_id: Id,
        child_name: &'a str,
        matched_word: &'a str,
        direction: &'static str,
    }
    let [text, before] = [written.text, written.before].map(str::to_lowercase);
    if js::trim(&text).is_empty() {
        return Ok(());
    }
    let people: Vec<Id> = [written.by].into_iter().chain(written.to).collect();
    let db = app.db.connection().await?;
    let children: Vec<Child> = db.all(&CHILDREN, [(&people as _, Type::INT8_ARRAY), (&written.by as _, Type::INT8)]).await?;
    for child in children {
        let found: Vec<&str> = child.words.iter().map(String::as_str).filter(|word| text.contains(word) && !before.contains(word)).collect();
        if found.is_empty() {
            continue;
        }
        let words = found.join(", ");
        let words = js::cut16(&words, 200);
        let direction = if child.id == written.by { "sent" } else { "received" };
        let id = app.ids.next();
        let flag = [(&id as _, Type::INT8), (&child.id as _, Type::INT8), (&written.message as _, Type::INT8), (&written.channel as _, Type::INT8)];
        let [id, whose, message, channel] = flag;
        db.run(&NOTE, [id, whose, message, channel, (&words, Type::TEXT), (&direction, Type::TEXT)]).await?;
        let flag = Flag { child_id: child.id, child_name: &child.name, matched_word: words, direction };
        app.publish("FAMILY_FLAG_CREATE", &Audience::Users { user_ids: child.guardians }, &flag);
    }
    Ok(())
}
