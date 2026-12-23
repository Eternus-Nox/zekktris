//! Invites (apps/api/src/routes/invites.ts).

use crate::refusal::not_found;
use crate::request::{Answer, Cx, ok_with};
use crate::rights::{MANAGE_INVITES, in_server};
use crate::routes::{Route, routes};
use crate::signin::{anyone, person};
use serde::Serialize;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

pub const ROUTES: &[Route] = routes![
    GET "/api/v1/guilds/:guildId/invites" => person(list),
    GET "/api/v1/invites/:code" => anyone(preview),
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
