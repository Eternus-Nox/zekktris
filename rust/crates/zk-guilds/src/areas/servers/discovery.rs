//! Servers that everyone may join (apps/api/src/routes/discovery.ts).

use crate::app::App;
use crate::audit::Deed;
use crate::changes::Changes;
use crate::refusal::{Refusal, bad_request, not_found, too_often};
use crate::request::{Answer, Cx, ok, ok_with};
use crate::rights::{MANAGE_GUILD, in_server};
use crate::rules::{flag, or_null, text};
use crate::servers::{Server, of_server};
use serde::Serialize;
use std::sync::Arc;
use std::time::Duration;
use tokio::try_join;
use zk_app::jobs::{counted, tidy};
use zk_core::bus::Audience;
use zk_core::db::{Millis, Query, Type, literal};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::{js, row};

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct OpenServer {
        id: Id,
        name: String,
        description: Option<String>,
        discovery_description: Option<String>,
        discovery_category: Option<String>,
        icon_url: Option<String>,
        banner_url: Option<String>,
        member_count: i32,
        vanity_url_code: Option<String>,
    }
}

row! {
    struct Count { n: i64 }
}

macro_rules! open_servers {
    ($select:literal, $rest:literal) => {
        concat!(
            "SELECT ",
            $select,
            " FROM guilds WHERE discoverable AND deleted_at IS NULL
  AND ($1::text IS NULL OR discovery_category = $1 OR $1 = 'Other' AND discovery_category IS NULL)
  AND ($2::text IS NULL OR name ILIKE $2 OR description ILIKE $2 OR discovery_description ILIKE $2) ",
            $rest
        )
    };
}

const OPEN_SERVERS: Query = Query {
    name: "discovery",
    sql: open_servers!(
        "id, name, description, discovery_description, discovery_category, icon_url, banner_url, member_count, vanity_url_code",
        "ORDER BY member_count DESC, id DESC LIMIT 24 OFFSET $3"
    ),
};
const HOW_MANY: Query = Query { name: "size of discovery", sql: open_servers!("count(*) AS n", "") };

const CATEGORIES: &[&str] =
    &["Gaming", "Music", "Entertainment", "Education", "Science & Technology", "Content Creator", "Anime & Manga", "Movies & TV", "Other"];

const LOOKS: Limit = Limit { name: "discovery-list", most: 120, within: Duration::from_secs(60) };

pub async fn find(cx: &Cx, me: Id) -> Answer {
    let mut query = cx.query();
    let words = query.maybe_text("q", 0..=200);
    let category = query.maybe_text("category", 0..=usize::MAX);
    let offset = query.maybe_number("offset", 0..=i64::MAX).unwrap_or(0);
    query.done()?;
    LOOKS.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;

    // One that doesn't exist is no category at all.
    let category = category.as_deref().map(js::trim).filter(|c| CATEGORIES.contains(c));
    let words = words.as_deref().map(js::trim).map(|w| format!("%{}%", literal(w)));
    let db = cx.db.connection().await?;
    let (servers, total) = try_join!(
        db.all(&OPEN_SERVERS, [(&category, Type::TEXT), (&words, Type::TEXT), (&offset, Type::INT8)]),
        db.one(&HOW_MANY, [(&category, Type::TEXT), (&words, Type::TEXT)]),
    )?;
    let (servers, total): (Vec<OpenServer>, Option<Count>) = (servers, total);

    #[derive(Serialize)]
    struct Found {
        guilds: Vec<OpenServer>,
        total: i64,
    }
    ok(&Found { guilds: servers, total: total.map_or(0, |t| t.n) })
}

const OPEN: Query = Query {
    name: "open a server",
    sql: concat!(
        "UPDATE guilds g SET (discoverable, discovery_description, discovery_category, updated_at) =
  (SELECT discoverable, discovery_description, discovery_category, $3::timestamptz FROM jsonb_populate_record(g, $2))
WHERE g.id = $1 AND g.deleted_at IS NULL RETURNING ",
        of_server!()
    ),
};

/// Without those who are banned: they stay members.
macro_rules! members {
    ($of:literal) => {
        concat!("(SELECT count(*) FROM guild_members m JOIN users u ON u.id = m.user_id WHERE m.guild_id = ", $of, " AND u.banned_at IS NULL AND u.deleted_at IS NULL)")
    };
}

/// Otherwise it would stand at the very end until the next count.
const COUNT_MEMBERS: Query = Query { name: "count the members", sql: concat!("UPDATE guilds SET member_count = ", members!("$1"), " WHERE id = $1") };

/// So that whoever looks at the list needn't wait until all are counted.
const COUNT_ALL_MEMBERS: Query = Query {
    name: "members of open servers counted",
    sql: counted!(concat!(
        "UPDATE guilds g SET member_count = now.n FROM (SELECT id, ",
        members!("open.id"),
        " AS n FROM guilds open WHERE discoverable AND deleted_at IS NULL) now WHERE now.id = g.id AND g.member_count <> now.n"
    )),
};

pub async fn count_members_of_all(app: &Arc<App>) -> Result<(), Refusal> {
    tidy(app, &COUNT_ALL_MEMBERS).await
}

/// Whether everyone may find it, and what they read there.
pub async fn open(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let mut body = cx.body().await?;
    let open = body.must("discoverable", flag);
    let description = body.maybe("discoveryDescription", or_null(text(0..=500)));
    let category = body.maybe("discoveryCategory", or_null(text(0..=64)));
    body.done()?;

    let db = cx.db.connection().await?;
    in_server(&db, guild, me).await?.unwrap_or_default().must(MANAGE_GUILD)?;
    let filled = |text: Option<String>| text.map(|t| js::trim(&t).to_owned()).filter(|t| !t.is_empty());
    let (description, category) = (description.map(filled), category.map(filled));
    if description.iter().flatten().any(|d| js::len16(d) > 500) {
        return Err(bad_request("Discovery description must be 500 chars or fewer"));
    }
    if category.iter().flatten().any(|c| !CATEGORIES.contains(&c.as_str())) {
        return Err(bad_request(&format!("Invalid discovery category. Allowed: {}", CATEGORIES.join(", "))));
    }
    let mut changes = Changes::default();
    changes.set("discoverable", Some(open));
    changes.set("discoveryDescription", description);
    changes.set("discoveryCategory", category);

    let tx = cx.db.begin().await?;
    let changed = [(&guild as _, Type::INT8), (&changes.columns() as _, Type::JSONB), (&Millis::now() as _, Type::TIMESTAMPTZ)];
    let server: Server = tx.one(&OPEN, changed).await?.ok_or_else(|| not_found("Guild"))?;
    let what = if open { "discovery.enable" } else { "discovery.disable" };
    Deed { guild, by: Some(me), what, to: ("guild", Some(guild)), changes: changes.noted() }.note(cx, &tx).await?;
    if open {
        tx.run(&COUNT_MEMBERS, [(&guild, Type::INT8)]).await?;
    }
    tx.commit().await?;
    cx.publish("GUILD_UPDATE", &Audience::Guild { guild_id: guild }, &server);
    ok_with("guild", &server)
}
