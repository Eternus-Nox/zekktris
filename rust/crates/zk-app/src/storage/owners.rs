//! What each file is used for, and whose it is.

use super::{Item, Kind};
use crate::files::file_in;
use std::collections::BTreeMap;
use zk_core::db::{Connection, Failed, Query, Type, literal};
use zk_core::id::Id;
use zk_core::row;

/// So many rows at once, or what others want to know would wait behind them.
pub const ROWS_AT_ONCE: i64 = 5000;

/// A column that holds addresses of pictures.
struct Place {
    kind: Kind,
    some: Query,
    moves: Query,
}

macro_rules! places {
    ($($kind:ident in $table:literal $column:literal, of $guild:literal $user:literal, by $key:tt;)*) => {
        &[$(Place {
            kind: Kind::$kind,
            some: Query { name: concat!("some pictures of ", $table, ".", $column), sql: places!(@ $table $column $guild $user $key) },
            moves: Query {
                name: concat!("new address in ", $table, ".", $column),
                sql: concat!("UPDATE ", $table, " SET ", $column, " = $2 WHERE ", $column, " LIKE $1"),
            },
        }),*]
    };
    (@ $table:literal $column:literal $guild:literal $user:literal ($id:literal)) => {
        places!(@ $table $column $guild $user $id "$3::int8", concat!($id, " > $2"))
    };
    (@ $table:literal $column:literal $guild:literal $user:literal ($first:literal $second:literal)) => {
        places!(@ $table $column $guild $user $first $second, concat!("(", $first, ", ", $second, ") > ($2, $3)"))
    };
    (@ $table:literal $column:literal $guild:literal $user:literal $first:literal $second:literal, $after:expr) => {
        concat!(
            "SELECT ", $column, " AS url, ", $guild, "::int8 AS guild_id, ", $user, "::int8 AS user_id, ", $first, " AS first, ", $second, " AS second FROM ", $table,
            " WHERE ", $column, " LIKE $1 AND ", $after, " ORDER BY 4, 5 LIMIT $4"
        )
    };
}

/// With the server that a picture belongs to, and the person whom it shows or who
/// put it there.
const PLACES: &[Place] = places! {
    Avatar in "users" "avatar_url", of "NULL" "id", by ("id");
    Banner in "users" "banner_url", of "NULL" "id", by ("id");
    Other in "guilds" "icon_url", of "id" "NULL", by ("id");
    Banner in "guilds" "banner_url", of "id" "NULL", by ("id");
    Avatar in "guild_members" "avatar_url", of "guild_id" "user_id", by ("guild_id" "user_id");
    Other in "scheduled_events" "image_url", of "guild_id" "creator_id", by ("id");
    Emoji in "guild_emojis" "url", of "guild_id" "uploaded_by", by ("id");
    Sticker in "stickers" "url", of "guild_id" "uploaded_by", by ("id");
    Avatar in "webhooks" "avatar_url", of "NULL" "NULL", by ("id");
    Other in "channels" "dm_icon_url", of "NULL" "NULL", by ("id");
};

row! {
    struct Picture { url: String, guild_id: Option<Id>, user_id: Option<Id>, first: Id, second: Id }
}

/// What a webhook looked like when it wrote: a table so large that only the
/// different addresses are read. Of one file as the index has it.
const WROTE: Query = Query {
    name: "pictures of webhooks in messages",
    sql: "SELECT DISTINCT author_override_avatar AS url FROM messages WHERE author_override_avatar LIKE '/cdn/%' AND deleted_at IS NULL",
};
const WROTE_WITH: Query = Query {
    name: "a picture of a webhook in messages",
    sql: "
SELECT author_override_avatar AS url FROM messages
WHERE left(split_part(author_override_avatar, '/', 3), 20) = $1::text AND author_override_avatar LIKE '/cdn/%' AND deleted_at IS NULL LIMIT 1",
};
const WROTE_MOVES: Query = Query {
    name: "new address in messages of webhooks",
    sql: "
UPDATE messages SET author_override_avatar = $2
WHERE left(split_part(author_override_avatar, '/', 3), 20) = $3::text AND author_override_avatar LIKE '/cdn/%' AND author_override_avatar LIKE $1 AND deleted_at IS NULL",
};
row! {
    struct Address { url: String }
}

/// In the same message as this file is the picture that it is the small one of.
const SMALL_ONE_MOVES: Query = Query {
    name: "new address of a small one",
    sql: "UPDATE attachments SET thumbnail_url = $2 WHERE message_id = (SELECT message_id FROM attachments WHERE id = $3) AND thumbnail_url LIKE $1",
};

row! {
    struct Sent { id: Id, guild_id: Option<Id>, user_id: Option<Id>, is_shown: bool }
}

const SENT: Query = Query {
    name: "some files in messages, and whose they are",
    sql: "
SELECT a.id, c.guild_id, m.author_id AS user_id, m.deleted_at IS NULL AND c.deleted_at IS NULL AS is_shown
FROM attachments a JOIN messages m ON m.id = a.message_id JOIN channels c ON c.id = m.channel_id
WHERE a.id > $1 AND a.id <= $2 ORDER BY a.id LIMIT $3",
};

/// Writes it on every item. The first place that shows a file decides, and
/// messages come before pictures: anybody may take the address of a photo in
/// somebody's message as their own picture. `only`: nothing else is in there.
pub async fn find(db: &Connection, items: &mut BTreeMap<Id, Item>, only: Option<Id>) -> Result<(), Failed> {
    // Nothing shows these any more, but it is known whose they were.
    let mut of_deleted = Vec::new();
    let (mut after, last) = only.map_or((Id(-1), Id(i64::MAX)), |id| (Id(id.0 - 1), id));
    loop {
        let some: Vec<Sent> = db.all_long(&SENT, [(&after, Type::INT8), (&last, Type::INT8), (&ROWS_AT_ONCE, Type::INT8)]).await?;
        let next = next_page(&some, |sent| sent.id);
        for sent in some {
            let Some(item) = items.get_mut(&sent.id) else { continue };
            item.is_direct = sent.guild_id.is_none();
            if sent.is_shown {
                item.found_in(Kind::Attachment, sent.guild_id, sent.user_id);
            } else {
                of_deleted.push(sent);
            }
        }
        let Some(next) = next else { break };
        after = next;
    }

    let like = only.map_or("/cdn/%".to_owned(), |id| format!("/cdn/{id}/%"));
    for place in PLACES {
        let (mut first, mut second) = (Id(-1), Id(-1));
        loop {
            let from = [(&like as _, Type::TEXT), (&first as _, Type::INT8), (&second as _, Type::INT8), (&ROWS_AT_ONCE as _, Type::INT8)];
            let some: Vec<Picture> = db.all_long(&place.some, from).await?;
            for picture in &some {
                if let Some(item) = file_in(&picture.url).and_then(|(id, _)| items.get_mut(&id)) {
                    item.found_in(place.kind, picture.guild_id, picture.user_id);
                }
            }
            let Some(next) = next_page(&some, |picture| (picture.first, picture.second)) else { break };
            (first, second) = next;
        }
    }
    let wrote: Vec<Address> = match only {
        Some(id) => db.all_long(&WROTE_WITH, [(&id.to_string(), Type::TEXT)]).await?,
        None => db.all_long(&WROTE, []).await?,
    };
    for Address { url } in wrote {
        if let Some(item) = file_in(&url).and_then(|(id, _)| items.get_mut(&id)) {
            item.found_in(Kind::Avatar, None, None);
        }
    }

    for sent in of_deleted {
        items.get_mut(&sent.id).expect("it was there before").belongs_to(sent.guild_id, sent.user_id);
    }
    Ok(())
}

/// Where the next one begins, if this isn't the last.
fn next_page<R, K>(rows: &[R], key: impl Fn(&R) -> K) -> Option<K> {
    rows.last().filter(|_| rows.len() as i64 == ROWS_AT_ONCE).map(key)
}

/// Wherever a file is shown as a picture, it is at another address from now on. `from`:
/// what its addresses begin with.
pub async fn move_to(db: &Connection, id: Id, from: &str, to: &str) -> Result<(), Failed> {
    let like = literal(from) + "%";
    db.run(&SMALL_ONE_MOVES, [(&like as _, Type::TEXT), (&to as _, Type::TEXT), (&id as _, Type::INT8)]).await?;
    for place in PLACES {
        db.run(&place.moves, [(&like, Type::TEXT), (&to, Type::TEXT)]).await?;
    }
    db.run(&WROTE_MOVES, [(&like, Type::TEXT), (&to, Type::TEXT), (&id.to_string(), Type::TEXT)]).await
}
