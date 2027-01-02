//! Whom somebody knows, and whom they write with. Never what. Each look at it
//! leaves a line for the others.

use crate::refusal::not_found;
use crate::request::{Answer, Cx, ok};
use crate::staff::Staff;
use serde::Serialize;
use tokio::try_join;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

const ACCOUNT: Query = Query { name: "is there such an account", sql: "SELECT 1 FROM users WHERE id = $1 AND deleted_at IS NULL" };

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Person { id: Id, username: String, display_name: String, avatar_url: Option<String> }
}

row! {
    #[derive(Serialize)]
    struct Since { since: Millis }
}

row! {
    struct Relation { kind: String }
}

#[derive(Serialize)]
struct Known {
    #[serde(flatten)]
    person: Person,
    #[serde(flatten)]
    since: Since,
}

const RELATIONS: Query = Query {
    name: "whom somebody knows",
    sql: "
SELECT u.id, u.username, u.display_name, u.avatar_url, r.created_at AS since, r.type::text AS kind
FROM relationships r JOIN users u ON u.id = r.target_id WHERE r.user_id = $1 ORDER BY r.created_at DESC, u.id DESC",
};
const PARTNERS: Query = Query {
    name: "whom somebody has a dm with",
    sql: "
SELECT DISTINCT u.id, u.username, u.display_name, u.avatar_url, mine.joined_at AS since
FROM dm_recipients mine JOIN channels c ON c.id = mine.channel_id AND c.type = 'dm'
JOIN dm_recipients theirs ON theirs.channel_id = mine.channel_id AND theirs.user_id <> $1 JOIN users u ON u.id = theirs.user_id
WHERE mine.user_id = $1 ORDER BY since DESC, u.id DESC",
};

pub async fn contacts(cx: &Cx, me: Staff) -> Answer {
    #[derive(Default, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Contacts {
        friends: Vec<Known>,
        incoming_requests: Vec<Known>,
        outgoing_requests: Vec<Known>,
        blocked: Vec<Known>,
        dm_partners: Vec<Known>,
    }
    let who = cx.path_id("id")?;
    let db = cx.db.connection().await?;
    if !db.any(&ACCOUNT, [(&who, Type::INT8)]).await? {
        return Err(not_found("User"));
    }
    let (relations, partners) = try_join!(db.all(&RELATIONS, [(&who, Type::INT8)]), db.all(&PARTNERS, [(&who, Type::INT8)]))?;
    let (relations, partners): (Vec<(Person, (Since, Relation))>, Vec<(Person, Since)>) = (relations, partners);
    let mut contacts = Contacts { dm_partners: partners.into_iter().map(|(person, since)| Known { person, since }).collect(), ..Contacts::default() };
    for (person, (since, Relation { kind })) in relations {
        let these = match kind.as_str() {
            "friend" => &mut contacts.friends,
            "incoming_request" => &mut contacts.incoming_requests,
            "outgoing_request" => &mut contacts.outgoing_requests,
            _ => &mut contacts.blocked,
        };
        these.push(Known { person, since });
    }
    if cx.stays_ours() {
        me.note(cx, &db, "staff_view_contacts", who, "Viewed contacts").await;
    }
    ok(&contacts)
}

/// Only so many are looked at, the newest.
const MOST_CHATS: i64 = 200;

const CHATS: Query = Query {
    name: "somebody's newest dms",
    sql: "SELECT r.channel_id AS id FROM dm_recipients r JOIN channels c ON c.id = r.channel_id AND c.type = 'dm' WHERE r.user_id = $1 ORDER BY r.channel_id DESC LIMIT $2",
};

row! {
    struct Of { channel_id: Id }
}
row! {
    struct Weight { is_friend: bool, message_count: i64 }
}

const PEERS: Query = Query {
    name: "who is in somebody's dms",
    sql: "
SELECT theirs.channel_id, u.id, u.username, u.display_name, u.avatar_url,
  EXISTS (SELECT 1 FROM relationships WHERE user_id = $1 AND target_id = u.id AND type = 'friend') AS is_friend,
  (SELECT count(*) FROM messages WHERE channel_id = theirs.channel_id AND deleted_at IS NULL) AS message_count
FROM dm_recipients theirs JOIN users u ON u.id = theirs.user_id WHERE theirs.channel_id = ANY($2) AND theirs.user_id <> $1
ORDER BY message_count DESC, theirs.channel_id DESC",
};

/// How much two have written to each other, never what.
pub async fn chats(cx: &Cx, me: Staff) -> Answer {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Peer {
        channel_id: Id,
        user: Person,
        is_friend: bool,
        message_count: i64,
    }
    #[derive(Serialize)]
    struct Peers {
        peers: Vec<Peer>,
        capped: bool,
    }
    let who = cx.path_id("id")?;
    // To count everything somebody has written takes its time.
    let db = cx.searches.connection().await?;
    let chats: Vec<Id> = db.all(&CHATS, [(&who, Type::INT8), (&MOST_CHATS, Type::INT8)]).await?;
    let peers: Vec<(Of, (Person, Weight))> = db.all(&PEERS, [(&who, Type::INT8), (&chats, Type::INT8_ARRAY)]).await?;
    let peers = peers.into_iter().map(|(Of { channel_id }, (user, Weight { is_friend, message_count }))| Peer { channel_id, user, is_friend, message_count });
    let found = Peers { peers: peers.collect(), capped: chats.len() as i64 >= MOST_CHATS };
    if cx.stays_ours() {
        let how_many = if chats.is_empty() { "none".into() } else { found.peers.len().to_string() };
        me.note(cx, &cx.db.connection().await?, "staff_dm_peers", who, &format!("viewed DM correspondents ({how_many})")).await;
    }
    ok(&found)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::somebody::{gone, somebody, there_is};
    use serde_json::json;
    use zk_app::scene::Scene;

    /// Node leaves one then.
    #[tokio::test]
    async fn leaves_no_line_if_node_answers() {
        const LINES: [&str; 2] = [
            "SELECT FROM security_events WHERE user_id = 7331 AND kind = 'staff_view_contacts' HAVING count(*) = 1",
            "SELECT FROM security_events WHERE user_id = 7331 AND kind = 'staff_dm_peers' HAVING count(*) = 1",
        ];
        let Some(scene) = Scene::with(&[gone!(7330, 7331)], &[somebody!(7330, "is_admin" "true"), somebody!(7331)]).await else { return };
        let me = Staff { who: Id(7330), is_admin: true };
        for is_left_to_node in [true, false] {
            let asked = || scene.asked(&[("id", Id(7331))], &json!({}));
            let (one, other) = (asked(), asked());
            if is_left_to_node {
                assert!(one.leave_to_node() && other.leave_to_node());
            }
            assert!(contacts(&one, me).await.is_ok() && chats(&other, me).await.is_ok());
            for line in LINES {
                assert_eq!(there_is(&scene, line).await, !is_left_to_node, "{line}");
            }
        }
        scene.ends().await;
    }
}
