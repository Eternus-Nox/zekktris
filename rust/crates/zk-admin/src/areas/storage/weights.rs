//! All servers or all people with what their files weigh (`storageWeights` in Node).
//! This never waits for the disk: before the first measurement everybody is there
//! with 0.

use super::{Measured, ON_A_PAGE, Weight};
use crate::ids::made_at;
use crate::js;
use crate::request::{Answer, Cx, ok};
use crate::rules::one_of;
use crate::staff::Staff;
use crate::storage::owners::ROWS_AT_ONCE;
use crate::storage::{Kind, State};
use serde::Serialize;
use std::collections::HashMap;
use zk_core::db::{Connection, Failed, Millis, Query, Type, literal};
use zk_core::id::Id;
use zk_core::row;

pub async fn list(cx: &Cx, _: Staff) -> Answer {
    let mut query = cx.query();
    let of = query.must("of", one_of(&["servers", "users"]));
    let sort = query.maybe_one_of("sort", &["largest", "smallest", "active", "quiet"]).unwrap_or("largest");
    let words = query.maybe_text("q", 0..=100).unwrap_or_default().replace('\0', "");
    let page = query.maybe_number("page", 1..=1_000_000).unwrap_or(1);
    query.done()?;
    let words = js::trim(&words).to_owned();
    cx.storage.measure_if_old().await;
    let db = cx.searches.connection().await?;
    let side = if of == "servers" { &SERVERS } else { &PEOPLE };
    let everybody = side.everybody(&db, &words).await?;
    // A measurement may have ended meanwhile. So all that comes from there is taken now,
    // and at once.
    let shown = (page as usize - 1) * ON_A_PAGE;
    let found = cx.storage.look(move |state| Measured::now(state, side.weighed(state, everybody, &words, sort, shown))).await?;
    let Measured { numbers: found, measured_at, measuring } = found;

    let ids: Vec<Id> = found.shown.iter().filter(|one| !one.gone).map(|one| one.id).collect();
    let about: Vec<About> = db.all(&side.about, [(&ids, Type::INT8_ARRAY)]).await?;
    let about: HashMap<Id, About> = about.into_iter().map(|one| (one.id, one)).collect();
    let rows = found.shown.iter().map(|one| side.row(one, about.get(&one.id))).collect();
    let list = List { of, sort, page, page_size: ON_A_PAGE, total: found.total, sum: found.sum, largest_bytes: found.largest, rows };
    ok(&Measured { numbers: list, measured_at, measuring })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct List<'a> {
    of: &'static str,
    sort: &'static str,
    page: i64,
    page_size: usize,
    total: usize,
    /// Of all in the list, also on the other pages.
    #[serde(flatten)]
    sum: Weight,
    /// Of whoever has most, also if they aren't in the list.
    largest_bytes: u64,
    rows: Vec<Row<'a>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Row<'a> {
    id: Id,
    name: &'a str,
    /// A person's username.
    handle: Option<&'a str>,
    image_url: Option<&'a str>,
    /// How many are in a server.
    members: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    is_bot: Option<bool>,
    #[serde(flatten)]
    weight: Weight,
    last_active_at: Option<Millis>,
    messages30d: i64,
    /// Deleted, but files of theirs still lie on the disk.
    gone: bool,
}

// ── Servers and people ──────────────────────────────────────────────────────

struct Side {
    is_people: bool,
    /// What those are called that are deleted.
    gone: &'static str,
    some: Query,
    about: Query,
}

row! {
    /// Somebody, before it is known what they are called.
    struct Somebody { id: Id, gone: bool, fits: bool, newest_message: Option<Id>, last_seen_at: Option<Millis> }
}
row! {
    struct About { id: Id, name: String, handle: Option<String>, image_url: Option<String>, members: Option<i64>, is_bot: bool }
}

static SERVERS: Side = Side {
    is_people: false,
    gone: "Deleted server",
    some: Query {
        name: "servers by weight, some",
        sql: "
SELECT id, deleted_at IS NOT NULL AS gone, name ILIKE $1 AS fits, (SELECT max(last_message_id) FROM channels WHERE guild_id = g.id) AS newest_message,
  NULL::timestamptz AS last_seen_at
FROM guilds g WHERE id > $2 ORDER BY id LIMIT $3",
    },
    about: Query {
        name: "about servers by weight",
        sql: "
SELECT id, name, NULL::text AS handle, icon_url AS image_url, (SELECT count(*) FROM guild_members WHERE guild_id = g.id) AS members, false AS is_bot
FROM guilds g WHERE id = ANY($1)",
    },
};

static PEOPLE: Side = Side {
    is_people: true,
    gone: "Deleted account",
    some: Query {
        name: "people by weight, some",
        sql: "
SELECT id, deleted_at IS NOT NULL AS gone, username ILIKE $1 OR display_name ILIKE $1 AS fits, NULL::int8 AS newest_message, last_seen_at
FROM users WHERE id > $2 ORDER BY id LIMIT $3",
    },
    about: Query {
        name: "about people by weight",
        sql: "SELECT id, display_name AS name, username AS handle, avatar_url AS image_url, NULL::int8 AS members, is_bot FROM users WHERE id = ANY($1)",
    },
};

struct Entry {
    id: Id,
    gone: bool,
    weight: Weight,
    /// In microseconds. 0: never, as far as anybody knows.
    active: i64,
    messages: i64,
}

struct Found {
    total: usize,
    sum: Weight,
    largest: u64,
    shown: Vec<Entry>,
}

impl Side {
    async fn everybody(&self, db: &Connection, words: &str) -> Result<Vec<Somebody>, Failed> {
        let (like, mut all, mut after) = (format!("%{}%", literal(words)), Vec::new(), Id(-1));
        loop {
            let some: Vec<Somebody> = db.all(&self.some, [(&like, Type::TEXT), (&after, Type::INT8), (&ROWS_AT_ONCE, Type::INT8)]).await?;
            let (found, last) = (some.len() as i64, some.last().map(|one| one.id));
            all.extend(some);
            match last {
                Some(last) if found == ROWS_AT_ONCE => after = last,
                _ => return Ok(all),
            }
        }
    }

    fn weighed(&self, state: &State, everybody: Vec<Somebody>, words: &str, sort: &str, skipped: usize) -> Found {
        // One that was sent in a server counts for both.
        let mut weights = HashMap::<Id, Weight>::new();
        for (_, item) in state.items().filter(|(_, item)| item.kind != Kind::Unused) {
            if let Some(id) = if self.is_people { item.user } else { item.guild } {
                weights.entry(id).or_default().add(item.file.bytes);
            }
        }
        let largest = weights.values().map(|weight| weight.bytes).max().unwrap_or_default();

        let activity = state.last.as_ref().map(|last| &last.activity);
        let messages = activity.map(|activity| if self.is_people { &activity.of_people } else { &activity.in_servers });
        let newest = activity.filter(|_| self.is_people).map(|activity| &activity.newest);
        let entry = |id, gone, weight, active: i64| Entry {
            id,
            gone,
            weight,
            active: active.max(newest.and_then(|newest| newest.get(&id).copied()).unwrap_or_default()),
            messages: messages.and_then(|messages| messages.get(&id).copied()).unwrap_or_default(),
        };
        let gone_fit = self.gone.to_lowercase().contains(&words.to_lowercase());
        let mut entries = Vec::new();
        for Somebody { id, gone, fits, newest_message, last_seen_at } in everybody {
            let weight = weights.remove(&id).unwrap_or_default();
            if if gone { gone_fit && weight.files > 0 } else { fits } {
                let active = newest_message.map(made_at).or(last_seen_at).map_or(0, |at| at.0 * 1000);
                entries.push(entry(id, gone, weight, active));
            }
        }
        // Whoever isn't in the database at all any more.
        if gone_fit {
            entries.extend(weights.into_iter().map(|(id, weight)| entry(id, true, weight, 0)));
        }
        let place = |one: &Entry| match sort {
            "smallest" => one.weight.bytes as i64,
            "active" => -one.active,
            // Who was never there has been quiet the longest.
            "quiet" => one.active,
            _ => -(one.weight.bytes as i64),
        };
        entries.sort_unstable_by_key(|one| (place(one), one.id));
        let sum = entries.iter().fold(Weight::default(), |sum, one| Weight { bytes: sum.bytes + one.weight.bytes, files: sum.files + one.weight.files });
        Found { total: entries.len(), sum, largest, shown: entries.into_iter().skip(skipped).take(ON_A_PAGE).collect() }
    }

    fn row<'a>(&self, one: &Entry, about: Option<&'a About>) -> Row<'a> {
        Row {
            id: one.id,
            name: about.map_or(self.gone, |about| &about.name),
            handle: about.and_then(|about| about.handle.as_deref()),
            image_url: about.and_then(|about| about.image_url.as_deref()),
            members: about.and_then(|about| about.members),
            is_bot: self.is_people.then(|| about.is_some_and(|about| about.is_bot)),
            weight: one.weight,
            last_active_at: (one.active > 0).then_some(Millis(one.active / 1000)),
            messages30d: one.messages,
            // Or since a moment ago.
            gone: about.is_none(),
        }
    }
}
