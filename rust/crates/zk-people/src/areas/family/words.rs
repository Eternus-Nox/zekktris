//! Words of which a guardian wants to hear when their child writes or gets
//! them. What is made of them is in zk-app, `watch_words.rs`.

use crate::guardians::must_watch_over;
use crate::locks::lock;
use crate::refusal::bad_request;
use crate::request::{Answer, Cx, ok_with};
use zk_core::db::{Connection, Query, Type};
use zk_core::id::Id;
use zk_core::{js, row};

row! {
    struct Word { word: String }
}

const WORDS: Query = Query { name: "watched words", sql: "SELECT word FROM child_watch_words WHERE child_id = $1 ORDER BY word" };

async fn all(db: &Connection, child: Id) -> Answer {
    let words: Vec<Word> = db.all(&WORDS, [(&child, Type::INT8)]).await?;
    ok_with("words", &words.iter().map(|w| &w.word).collect::<Vec<_>>())
}

pub async fn list(cx: &Cx, me: Id) -> Answer {
    let child = cx.path_id("childId")?;
    let db = cx.db.connection().await?;
    must_watch_over(&db, me, child).await?;
    all(&db, child).await
}

/// Messages are looked through in small letters.
fn as_watched(word: &str) -> String {
    js::trim(word).to_lowercase()
}

/// One word, or several with commas between them. Those that are too long are
/// left out.
fn words_in(text: &str) -> Vec<String> {
    let mut words: Vec<String> = Vec::new();
    for word in text.split(',').map(as_watched) {
        if (1..=64).contains(&js::len16(&word)) && !words.contains(&word) {
            words.push(word);
        }
    }
    words
}

const ADD: Query =
    Query { name: "watch for words", sql: "INSERT INTO child_watch_words (child_id, word) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING" };

/// For each child, whoever of the guardians adds them: every message is looked
/// through for all of them.
const TOO_MANY: Query =
    Query { name: "whether too many words are watched", sql: "SELECT 1 FROM child_watch_words WHERE child_id = $1 HAVING count(*) > 500" };

pub async fn add(cx: &Cx, me: Id) -> Answer {
    let child = cx.path_id("childId")?;
    let mut body = cx.body().await?;
    let text = body.text("word", 1..=512);
    body.done()?;
    let db = cx.db.connection().await?;
    must_watch_over(&db, me, child).await?;
    let words = words_in(&text);
    if words.is_empty() {
        return Err(bad_request("Enter at least one word"));
    }
    let tx = cx.db.begin().await?;
    // Or two guardians could both find room for theirs.
    lock(&tx, "watch-words", child).await?;
    tx.run(&ADD, [(&child, Type::INT8), (&words, Type::TEXT_ARRAY)]).await?;
    if tx.any(&TOO_MANY, [(&child, Type::INT8)]).await? {
        return Err(bad_request("You can watch for up to 500 words"));
    }
    tx.commit().await?;
    all(&db, child).await
}

const REMOVE: Query = Query { name: "watch for a word no longer", sql: "DELETE FROM child_watch_words WHERE child_id = $1 AND word = $2" };

pub async fn remove(cx: &Cx, me: Id) -> Answer {
    let child = cx.path_id("childId")?;
    let mut query = cx.query();
    let word = query.text("word", 1..=64);
    query.done()?;
    let db = cx.db.connection().await?;
    must_watch_over(&db, me, child).await?;
    cx.db.run(&REMOVE, [(&child, Type::INT8), (&as_watched(&word), Type::TEXT)]).await?;
    all(&db, child).await
}

#[cfg(test)]
mod tests {
    use super::super::meanwhile::after;
    use super::*;
    use zk_app::app::App;

    /// 8860 and 8861 watch over 8862, and listen for 495 words.
    const THERE: [&str; 4] = [
        "DELETE FROM users WHERE id BETWEEN 8860 AND 8869",
        "INSERT INTO users (id, email, username, display_name, password_hash) SELECT n, n || '@x', 'u' || n, 'u', 'x' FROM generate_series(8860, 8862) n",
        "INSERT INTO parent_child_links (parent_id, child_id, status) VALUES (8860, 8862, 'active'), (8861, 8862, 'active')",
        "INSERT INTO child_watch_words (child_id, word) SELECT 8862, 'word ' || n FROM generate_series(1, 495) n",
    ];

    #[tokio::test]
    async fn waits_for_what_the_other_guardian_adds() {
        let Some(app) = App::for_tests() else { return };
        let run = async |sql| app.db.rows(&Query { name: "test", sql }, &[]).await.unwrap();
        for sql in THERE {
            run(sql).await;
        }
        let adds = || {
            let cx = Cx::for_tests(&app, vec![("childId", "8862".to_string())], r#"{"word":"one, two, three"}"#);
            async move { add(&cx, Id(8860)).await }
        };
        let theirs = ["SELECT pg_advisory_xact_lock(hashtextextended('watch-words:8862', 0))", "INSERT INTO child_watch_words VALUES (8862, 'a'), (8862, 'b'), (8862, 'c')"];
        assert_eq!(after(theirs, adds()).await.err(), Some(bad_request("You can watch for up to 500 words")));
        assert_eq!(run("SELECT 1 FROM child_watch_words WHERE child_id = 8862").await.len(), 498);
        run("DELETE FROM child_watch_words WHERE word = 'a'").await;
        assert!(adds().await.is_ok());
        run(THERE[0]).await;
    }

    /// What `[...new Set(text.split(',').map((w) => w.trim().toLowerCase()).filter((w) => w.length > 0 && w.length <= 64))]`
    /// makes of them in Node 26.
    #[test]
    fn finds_the_words_that_node_finds() {
        let long = "x".repeat(64);
        for (text, expected) in [
            ("One, TWO ,, two,\u{a0}three\u{2003},\u{feff}", vec!["one", "two", "three"]),
            (" , ,", vec![]),
            ("\u{200b}", vec!["\u{200b}"]),
            ("two words, Two Words", vec!["two words"]),
            ("İ,ΟΔΟΣ,ΟΔΟΣ Α,ẞ,ǅ", vec!["i\u{307}", "οδος", "οδος α", "ß", "ǆ"]),
        ] {
            assert_eq!(words_in(text), expected, "{text}");
        }
        assert_eq!(words_in(&format!("{long}x, {long} ,{long}")), [long]);
        // 32 of them are 64 units.
        let flowers = "🌷".repeat(32);
        assert_eq!(words_in(&format!("{flowers},{flowers}x")), [flowers]);
    }
}
