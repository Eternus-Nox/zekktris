//! Looking for something that was written (apps/api/src/services/messages.ts,
//! messageSearch.ts).

use crate::messages::messages;
use crate::refusal::{Refusal, not_found};
use crate::request::{Answer, Cx, ok_with};
use crate::rights::{READ_MESSAGE_HISTORY, readable, view};
use crate::routes::{Route, routes};
use crate::signin::person;
use crate::{stored_messages, there};
use zk_core::db::{Connection, Param, Query, Type};
use zk_core::id::Id;
use zk_core::js;

pub const ROUTES: &[Route] = routes![
    GET "/api/v1/channels/:channelId/messages/search" => person(in_a_channel),
    GET "/api/v1/guilds/:guildId/messages/search" => person(in_a_server),
    GET "/api/v1/users/@me/dms/search" => person(in_dms),
];

/// Where (`$1`), between which ids (`$2` and `$3`), by whom (`$4`), and with
/// which words (`$5`): understood as English, `"in quotes"` for a phrase, `-not`
/// for one that mustn't be there. Ten dashes are a line: Postgres would take
/// each for a "not", and gives up after 32 of them. A notice of the Zekk Pet is
/// nothing that anyone wrote.
macro_rules! search {
    ($where:literal) => {
        stored_messages!(
            concat!(
                "SELECT * FROM messages WHERE ",
                $where,
                " AND id > $2 AND id < $3 AND ($4::int8 IS NULL OR author_id = $4)
  AND ($5 = '' OR to_tsvector('english', content) @@ websearch_to_tsquery('english', regexp_replace($5, '(-[[:space:]!&|()]*){10,}', ' ', 'g')))
  AND type <> 'system_pet' AND ",
                there!("messages"),
                " ORDER BY id DESC LIMIT $6"
            ),
            "m.id DESC"
        )
    };
}

const IN_A_CHANNEL: Query = Query { name: "search a channel", sql: search!("channel_id = $1") };
const IN_CHANNELS: Query = Query { name: "search channels", sql: search!("channel_id = ANY($1)") };
const IN_DMS: Query = Query { name: "search dms", sql: search!("channel_id = ANY(ARRAY(SELECT channel_id FROM dm_recipients WHERE user_id = $1))") };

struct Wanted {
    words: String,
    by: Option<Id>,
    before: Option<Id>,
    after: Option<Id>,
    most: i64,
}

impl Wanted {
    /// For a channel or DMs. There something else than words will do, too.
    fn asked(cx: &Cx) -> Result<Option<Wanted>, Refusal> {
        let mut query = cx.query();
        let words = query.maybe_text("q", 0..=200).unwrap_or_default();
        let wanted = Wanted {
            words: js::trim(&words).to_owned(),
            most: query.maybe_number("limit", 1..=100).unwrap_or(50),
            by: query.maybe_id("author_id"),
            before: query.maybe_id("before"),
            after: query.maybe_id("after"),
        };
        query.done()?;
        let nothing = wanted.words.is_empty() && wanted.by.or(wanted.before).or(wanted.after).is_none();
        Ok((!nothing).then_some(wanted))
    }

    async fn find(&self, cx: &Cx, db: &Connection, query: &Query, place: Param<'_>, me: Id) -> Answer {
        let (after, before) = (self.after.unwrap_or(Id(-1)), self.before.unwrap_or(Id(i64::MAX)));
        let asked: [Param; 6] =
            [place, (&after, Type::INT8), (&before, Type::INT8), (&self.by, Type::INT8), (&self.words, Type::TEXT), (&self.most, Type::INT8)];
        let rows = db.all_anew(query, asked).await?;
        ok_with("messages", &messages(cx, db, rows, me).await?)
    }
}

const NOTHING: [(); 0] = [];

async fn in_a_channel(cx: &Cx, me: Id) -> Answer {
    let channel = cx.path_id("channelId")?;
    let wanted = Wanted::asked(cx)?;

    let db = cx.searches.connection().await?;
    readable(&db, channel, me).await?;
    let Some(wanted) = wanted else { return ok_with("messages", &NOTHING) };
    wanted.find(cx, &db, &IN_A_CHANNEL, (&channel, Type::INT8), me).await
}

async fn in_dms(cx: &Cx, me: Id) -> Answer {
    let Some(wanted) = Wanted::asked(cx)? else { return ok_with("messages", &NOTHING) };
    wanted.find(cx, &cx.searches.connection().await?, &IN_DMS, (&me, Type::INT8), me).await
}

/// In all channels where they may read what was written before.
async fn in_a_server(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let mut query = cx.query();
    let words = query.text("q", 1..=200);
    let channel = query.maybe_id("channelId");
    let wanted = Wanted {
        words,
        by: query.maybe_id("authorId"),
        before: query.maybe_id("before"),
        after: query.maybe_id("after"),
        most: query.maybe_number("limit", 1..=50).unwrap_or(25),
    };
    query.done()?;

    let db = cx.searches.connection().await?;
    let mut channels = view(&db, guild, me, Some(READ_MESSAGE_HISTORY)).await?.ok_or_else(|| not_found("Guild"))?.channels;
    channels.retain(|c| channel.is_none_or(|only| *c == only));
    let channels: Vec<Id> = channels.into_iter().collect();
    wanted.find(cx, &db, &IN_CHANNELS, (&channels, Type::INT8_ARRAY), me).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::App;
    use std::time::Duration;
    use tokio::time::{sleep, timeout};
    use zk_core::db::{Db, for_tests};

    #[tokio::test]
    async fn many_at_once_hold_up_nobody_else() {
        let Some(app) = App::for_tests() else { return };
        let other = Db::start(&for_tests().unwrap(), 1).connection().await.unwrap();
        let run = async |sql| other.rows(&Query { name: "test", sql }, &[]).await.unwrap();
        // Until the end of this, no search can read a message.
        run("BEGIN").await;
        run("LOCK TABLE messages").await;
        let search = |_| {
            let head = hyper::Request::get("/?q=hello").body(()).unwrap().into_parts().0;
            let cx = Cx::new(app.clone(), head, Vec::new(), crate::upload::Upload::none());
            tokio::spawn(async move { in_dms(&cx, Id(1)).await })
        };
        let searches: Vec<_> = (0..20).map(search).collect();
        sleep(Duration::from_millis(100)).await;
        let quick = timeout(Duration::from_secs(1), app.db.rows(&Query { name: "quick", sql: "SELECT 1" }, &[])).await;
        run("ROLLBACK").await;
        assert!(quick.expect("without waiting for them").is_ok());
        for search in searches {
            assert_eq!(search.await.unwrap().ok().unwrap().body, r#"{"messages":[]}"#);
        }
    }
}
