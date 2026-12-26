//! Invites (apps/api/src/routes/invites.ts, channels.ts).

use super::servers::joining::by_invite;
use crate::audit::Deed;
use crate::refusal::{internal, not_found, too_often};
use crate::request::{Answer, Cx, With, created, just_ok, ok_with};
use crate::rights::{CREATE_INVITE, MANAGE_INVITES, in_server, place};
use crate::routes::{Route, routes};
use crate::rules::{or_null, whole};
use crate::signin::{anyone, person};
use serde::Serialize;
use serde_json::json;
use std::time::Duration;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::{random, row};

pub const ROUTES: &[Route] = routes![
    GET "/api/v1/guilds/:guildId/invites" => person(list),
    GET "/api/v1/invites/:code" => anyone(preview),
    POST "/api/v1/invites/:code" => person(by_invite),
    POST "/api/v1/channels/:channelId/invites" => person(make),
    DELETE "/api/v1/invites/*code" => person(remove),
];

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Invite {
        code: String,
        guild_id: Id,
        channel_id: Id,
        inviter_id: Option<Id>,
        max_uses: Option<i32>,
        uses: i32,
        expires_at: Option<Millis>,
        created_at: Millis,
    }
}

const INVITES: Query = Query {
    name: "invites",
    sql: "SELECT code, guild_id, channel_id, inviter_id, max_uses, uses, expires_at, created_at FROM invites WHERE guild_id = $1 ORDER BY created_at, code",
};

async fn list(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let db = cx.db.connection().await?;
    in_server(&db, guild, me).await?.unwrap_or_default().must(MANAGE_INVITES)?;
    let invites: Vec<Invite> = db.all(&INVITES, [(&guild, Type::INT8)]).await?;
    ok_with("invites", &invites)
}

row! {
    struct Invited {
        code: String,
        guild_id: Id,
        name: String,
        icon_url: Option<String>,
        banner_url: Option<String>,
        description: Option<String>,
        member_count: i64,
        channel_id: Id,
        uses: i32,
        max_uses: Option<i32>,
        expires_at: Option<Millis>,
    }
}

/// As long as it can be used.
const INVITED: Query = Query {
    name: "invite",
    sql: "
SELECT i.code, i.guild_id, g.name, g.icon_url, g.banner_url, g.description,
  (SELECT count(*) FROM guild_members WHERE guild_id = g.id) AS member_count,
  i.channel_id, i.uses, i.max_uses, i.expires_at
FROM invites i JOIN guilds g ON g.id = i.guild_id
WHERE i.code = $1 AND g.deleted_at IS NULL AND (i.expires_at IS NULL OR i.expires_at >= now()) AND (i.max_uses IS NULL OR i.uses < i.max_uses)",
};

/// For everyone who has the code, signed in or not.
async fn preview(cx: &Cx, (): ()) -> Answer {
    let mut path = cx.path();
    let code = path.text("code", 1..=64);
    path.done()?;
    let found: Vec<Invited> = cx.db.all(&INVITED, [(&code, Type::TEXT)]).await?;
    let i = found.first().ok_or_else(|| not_found("Invite"))?;
    ok_with(
        "invite",
        &serde_json::json!({
            "code": i.code,
            "guild": {
                "id": i.guild_id,
                "name": i.name,
                "iconUrl": i.icon_url,
                "bannerUrl": i.banner_url,
                "description": i.description,
                "memberCount": i.member_count,
            },
            "channel": { "id": i.channel_id },
            "uses": i.uses,
            "maxUses": i.max_uses,
            "expiresAt": i.expires_at,
        }),
    )
}

/// In seconds: what an invite is good for unless somebody says otherwise, and
/// at most.
const A_DAY: i64 = 86_400;
const A_MONTH: i64 = 30 * A_DAY;

/// Everyone who has one can come in, so nobody shall have thousands.
const NEW_INVITES: Limit = Limit { name: "invite-create", most: 30, within: Duration::from_secs(600) };

const MAKE: Query = Query {
    name: "make an invite",
    sql: "
INSERT INTO invites (code, guild_id, channel_id, inviter_id, max_uses, expires_at) VALUES ($1, $2, $3, $4, $5, $6)
ON CONFLICT DO NOTHING RETURNING code, guild_id, channel_id, inviter_id, max_uses, uses, expires_at, created_at",
};

/// Without characters that look like others.
fn new_code() -> String {
    random::code("abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789", 8)
}

async fn make(cx: &Cx, me: Id) -> Answer {
    let channel = cx.path_id("channelId")?;
    let mut body = cx.body().await?;
    let most = body.maybe("maxUses", or_null(whole(1..=1_000_000))).flatten().map(|n| n as i32);
    let lasts = body.maybe("ttlSeconds", or_null(whole(60..=A_MONTH))).unwrap_or(Some(A_DAY));
    body.done()?;

    let db = cx.db.connection().await?;
    let place = place(&db, channel, me).await?.ok_or_else(|| not_found("Channel"))?;
    let guild = place.guild_id.ok_or_else(|| not_found("Channel"))?;
    place.rights.must(CREATE_INVITE)?;
    NEW_INVITES.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;

    let until = lasts.map(|seconds| Millis(Millis::now().0 + seconds * 1000));
    let tx = cx.db.begin().await?;
    let mut made: Option<Invite> = None;
    // Twice, for the case that there is such a code already.
    for _ in 0..2 {
        let invite = [
            (&new_code() as _, Type::TEXT),
            (&guild as _, Type::INT8),
            (&channel as _, Type::INT8),
            (&me as _, Type::INT8),
            (&most as _, Type::INT4),
            (&until as _, Type::TIMESTAMPTZ),
        ];
        made = tx.one(&MAKE, invite).await?;
        if made.is_some() {
            break;
        }
    }
    let invite = made.ok_or_else(|| internal("no free invite code"))?;
    let changes = json!({ "code": invite.code, "maxUses": most });
    Deed { guild, by: Some(me), what: "invite.create", to: ("invite", None), changes }.note(cx, &tx).await?;
    tx.commit().await?;
    created(&With("invite", &invite))
}

row! {
    struct For { guild_id: Id }
}

const SERVER_OF: Query = Query { name: "server of an invite", sql: "SELECT guild_id FROM invites WHERE code = $1" };
const REMOVE: Query = Query { name: "remove an invite", sql: "DELETE FROM invites WHERE code = $1 RETURNING 1" };

/// Also one that is of no use any more.
async fn remove(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let code = path.text("code", 1..=64);
    path.done()?;
    let db = cx.db.connection().await?;
    let For { guild_id: guild } = db.one(&SERVER_OF, [(&code, Type::TEXT)]).await?.ok_or_else(|| not_found("Invite"))?;
    in_server(&db, guild, me).await?.unwrap_or_default().must(MANAGE_INVITES)?;
    let tx = cx.db.begin().await?;
    if !tx.any(&REMOVE, [(&code, Type::TEXT)]).await? {
        return Err(not_found("Invite"));
    }
    Deed { guild, by: Some(me), what: "invite.delete", to: ("invite", None), changes: json!({ "code": code }) }.note(cx, &tx).await?;
    tx.commit().await?;
    just_ok()
}
