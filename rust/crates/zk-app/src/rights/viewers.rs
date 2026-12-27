//! Who among many people sees one channel
//! (listViewableGuildChannelIdsForUsers in apps/api/src/services/permissions.ts).

use super::{ADMINISTRATOR, Set, through};
use std::collections::HashMap;
use tokio::try_join;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    /// For a thread, the channel it is in.
    struct Ruling { id: Id, parent_id: Option<Id>, guild_id: Id, owner_id: Id, live: bool }
}

const RULING: Query = Query {
    name: "what rules a channel",
    sql: "
SELECT ruling.id, ruling.parent_id, guild.id AS guild_id, guild.owner_id,
  ruling.deleted_at IS NULL AND (ruling.type <> 'public_thread' OR ruling.parent_id IS NULL) AS live
FROM channels asked
JOIN channels ruling ON ruling.id = CASE WHEN asked.type = 'public_thread' THEN coalesce(asked.parent_id, asked.id) ELSE asked.id END
JOIN guilds guild ON guild.id = ruling.guild_id
WHERE asked.id = $1 AND asked.deleted_at IS NULL",
};

row! {
    struct Role { id: Id, permissions: i64 }
}

const ROLES: Query = Query { name: "rights of roles", sql: "SELECT id, permissions FROM roles WHERE guild_id = $1" };

row! {
    struct Override { of_the_channel: bool, for_one: bool, target_id: Id, denied: i64, allowed: i64 }
}

const OVERRIDES: Query = Query {
    name: "overrides on a channel",
    sql: "
SELECT channel_id = $1 AS of_the_channel, target_type = 'member' AS for_one, target_id, deny AS denied, allow AS allowed
FROM permission_overrides WHERE channel_id IN ($1, $2) AND (target_type <> 'member' OR target_id = ANY($3))",
};

row! {
    struct Person { id: Id, roles: Vec<Id> }
}

const PEOPLE: Query = Query {
    name: "members and their roles",
    sql: "
SELECT m.user_id AS id, array_agg(coalesce(held.role_id, m.guild_id)) AS roles
FROM guild_members m LEFT JOIN member_roles held ON held.guild_id = m.guild_id AND held.user_id = m.user_id
WHERE m.guild_id = $1 AND m.user_id = ANY($2) GROUP BY m.user_id ORDER BY m.user_id",
};

/// In the order of their ids. Whoever isn't in the server isn't among them.
pub async fn who_sees(db: &Connection, channel: Id, people: &[Id]) -> Result<Vec<Id>, Failed> {
    if people.is_empty() {
        return Ok(Vec::new());
    }
    let Some(ruling) = db.one::<Ruling, _>(&RULING, [(&channel, Type::INT8)]).await? else { return Ok(Vec::new()) };
    let guild = ruling.guild_id;
    let (roles, overrides, people): (Vec<Role>, Vec<Override>, Vec<Person>) = try_join!(
        db.all(&ROLES, [(&guild, Type::INT8)]),
        db.all(&OVERRIDES, [(&ruling.id, Type::INT8), (&ruling.parent_id, Type::INT8), (&people, Type::INT8_ARRAY)]),
        db.all(&PEOPLE, [(&guild, Type::INT8), (&people, Type::INT8_ARRAY)]),
    )?;
    let permissions: HashMap<Id, i64> = roles.into_iter().map(|r| (r.id, r.permissions)).collect();
    let sees = |person: &Person| {
        let held = person.roles.iter().chain([&guild]);
        let rights = held.filter_map(|role| permissions.get(role)).fold(0, |all, more| all | more);
        if person.id == ruling.owner_id || rights & ADMINISTRATOR.0 != 0 {
            return true;
        }
        let of = |on_the_channel: bool, whom: &dyn Fn(&Override) -> bool| {
            let those = overrides.iter().filter(|o| o.of_the_channel == on_the_channel && whom(o));
            those.fold(Set::default(), |all, o| all.and(Set { denied: o.denied, allowed: o.allowed }))
        };
        let steps = [false, true].into_iter().flat_map(|on_the_channel| {
            [
                of(on_the_channel, &|o| !o.for_one && o.target_id == guild),
                of(on_the_channel, &|o| !o.for_one && o.target_id != guild && person.roles.contains(&o.target_id)),
                of(on_the_channel, &|o| o.for_one && o.target_id == person.id),
            ]
        });
        ruling.live && through(rights, steps) != 0
    };
    Ok(people.iter().filter(|person| sees(person)).map(|person| person.id).collect())
}
