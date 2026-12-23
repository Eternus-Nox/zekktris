//! What is read when someone signs in, and the READY made from it.

use crate::account::{ACCOUNT, Account, Standing};
use zk_core::db::{Db, Failed, Params, Query};
use zk_core::json::{Object, write_list};
use zk_core::token::Claims;
use tokio_postgres::Row;
use tokio_postgres::types::Type;

const SIGN_IN: Query = Query { name: "sign-in", sql: "SELECT revoked_at IS NOT NULL FROM sessions WHERE id = $1" };
/// The roles held come with the membership, read in the same moment. No index
/// of `member_roles` starts with the user, hence the join on the server.
const MEMBERSHIPS: Query = Query {
    name: "memberships",
    sql: "SELECT gm.guild_id, COALESCE(array_agg(mr.role_id) FILTER (WHERE mr.role_id IS NOT NULL), '{}') \
          FROM guild_members gm LEFT JOIN member_roles mr ON mr.guild_id = gm.guild_id AND mr.user_id = gm.user_id \
          WHERE gm.user_id = $1 GROUP BY gm.guild_id",
};
const DMS: Query = Query { name: "dms", sql: "SELECT channel_id FROM dm_recipients WHERE user_id = $1" };
/// Nobody has so many without meaning to. Each takes 90 bytes of READY, which
/// is kept for every connection of theirs that doesn't take it.
const READ_STATES: Query = Query {
    name: "read states",
    sql: "SELECT c.guild_id, r.channel_id, r.last_message_id, r.mention_count \
          FROM read_states r JOIN channels c ON c.id = r.channel_id WHERE r.user_id = $1 LIMIT 70000",
};
const FRIENDS: Query =
    Query { name: "friends", sql: "SELECT target_id FROM relationships WHERE user_id = $1 AND type = 'friend'" };
const VOICE: Query = Query {
    name: "voice states",
    sql: "SELECT user_id, channel_id, guild_id, session_id, self_mute, self_deaf FROM voice_states \
          WHERE guild_id = ANY($1) OR channel_id = ANY($2)",
};
/// For coming back to a session that is still here: the sign-in and the
/// account's standing.
const RETURN: Query = Query {
    name: "return",
    sql: "SELECT s.revoked_at IS NOT NULL, u.id IS NOT NULL, u.banned_at, u.banned_until, u.deleted_at IS NOT NULL \
          FROM sessions s LEFT JOIN users u ON u.id = $2 WHERE s.id = $1",
};

/// Why someone may not connect, as the close says it.
pub type Refusal = &'static str;
const REVOKED: Refusal = "session revoked";
const NO_ACCOUNT: Refusal = "user not found";
const UNAVAILABLE: Refusal = "account unavailable";

pub struct Person {
    pub account: Account,
    /// Servers, with the roles held in each.
    pub guilds: Vec<(i64, Vec<i64>)>,
    pub dms: Vec<i64>,
    pub read_states: Vec<ReadState>,
    pub friends: Vec<i64>,
}

pub struct ReadState {
    pub guild: Option<i64>,
    pub channel: i64,
    last_message: Option<i64>,
    mentions: i32,
}

fn first_column(rows: &[Row]) -> Vec<i64> {
    rows.iter().map(|r| r.get(0)).collect()
}

/// Everything about the person, in one round trip.
pub async fn load(db: &Db, who: Claims, now_ms: i64) -> Result<Result<Person, Refusal>, Failed> {
    let c = db.connection().await?;
    let user: Params<'_> = &[(&who.user, Type::INT8)];
    let sign_in: Params<'_> = &[(&who.sign_in, Type::INT8)];
    let (sign_in, account, guilds, dms, read_states, friends) = tokio::try_join!(
        c.rows(&SIGN_IN, sign_in),
        c.rows(&ACCOUNT, user),
        c.rows(&MEMBERSHIPS, user),
        c.rows(&DMS, user),
        c.rows(&READ_STATES, user),
        c.rows(&FRIENDS, user),
    )?;
    if sign_in.first().is_none_or(|r| r.get(0)) {
        return Ok(Err(REVOKED));
    }
    let Some(account) = account.first() else {
        return Ok(Err(NO_ACCOUNT));
    };
    let account = Account::read(account).map_err(|e| Failed { query: ACCOUNT.name, code: e.to_string() })?;
    if account.standing.refused(now_ms) {
        return Ok(Err(UNAVAILABLE));
    }
    Ok(Ok(Person {
        account,
        guilds: guilds.iter().map(|r| (r.get(0), r.get(1))).collect(),
        dms: first_column(&dms),
        read_states: read_states
            .iter()
            .map(|r| ReadState { guild: r.get(0), channel: r.get(1), last_message: r.get(2), mentions: r.get(3) })
            .collect(),
        friends: first_column(&friends),
    }))
}

/// Run each statement on nobody.
pub async fn check(db: &Db) -> Result<(), Failed> {
    let nobody = Claims { user: 0, sign_in: 0 };
    drop(load(db, nobody, 0).await?);
    let _ = may_return(db, nobody, 0).await?;
    voice(db, &[0], &[0]).await.map(drop)
}

/// Whether someone may take up a session again.
pub async fn may_return(db: &Db, who: Claims, now_ms: i64) -> Result<Result<(), Refusal>, Failed> {
    let rows = db.rows(&RETURN, &[(&who.sign_in, Type::INT8), (&who.user, Type::INT8)]).await?;
    let Some(r) = rows.first() else {
        return Ok(Err(REVOKED));
    };
    if r.get(0) {
        return Ok(Err(REVOKED));
    }
    if !r.get::<_, bool>(1) {
        return Ok(Err(NO_ACCOUNT));
    }
    let standing = Standing { banned_at: r.get(2), banned_until: r.get(3), deleted: r.get(4) };
    Ok(if standing.refused(now_ms) { Err(UNAVAILABLE) } else { Ok(()) })
}

/// The servers someone is in, with the roles held in each.
pub async fn memberships(db: &Db, user: i64) -> Result<Vec<(i64, Vec<i64>)>, Failed> {
    let rows = db.rows(&MEMBERSHIPS, &[(&user, Type::INT8)]).await?;
    Ok(rows.iter().map(|r| (r.get(0), r.get(1))).collect())
}

pub async fn friends(db: &Db, user: i64) -> Result<Vec<i64>, Failed> {
    Ok(first_column(&db.rows(&FRIENDS, &[(&user, Type::INT8)]).await?))
}

/// Someone in a call or a voice channel.
pub struct Voice {
    user: i64,
    pub channel: i64,
    pub guild: Option<i64>,
    session: String,
    self_mute: bool,
    self_deaf: bool,
}

/// Everyone in voice in these servers and DMs. The caller leaves out channels
/// the person can't see.
pub async fn voice(db: &Db, guilds: &[i64], dms: &[i64]) -> Result<Vec<Voice>, Failed> {
    if guilds.is_empty() && dms.is_empty() {
        return Ok(Vec::new());
    }
    let rows = db.rows(&VOICE, &[(&guilds, Type::INT8_ARRAY), (&dms, Type::INT8_ARRAY)]).await?;
    let one = |r: &Row| Voice {
        user: r.get(0),
        channel: r.get(1),
        guild: r.get(2),
        session: r.get(3),
        self_mute: r.get(4),
        self_deaf: r.get(5),
    };
    Ok(rows.iter().map(one).collect())
}

/// What this server can do that older ones couldn't. Three of the four are
/// about the REST API (apps/api/src/gateway/server.ts has the same list).
const FEATURES: &str = r#"{"presence_activity":true,"zekk_pet":true,"poke_state":true,"send_attempts":true}"#;
/// iPhones can't receive a message longer than this, and don't use the read
/// markers, which are what makes a READY long.
const LONGEST_FOR_IOS: usize = 1024 * 1024 - 1024;

/// The payload of READY.
pub fn ready<'a>(
    session: &str,
    person: &Person,
    guilds: impl Iterator<Item = i64>,
    dms: impl Iterator<Item = i64>,
    read_states: impl Iterator<Item = &'a ReadState>,
    voice: impl Iterator<Item = &'a Voice>,
    on_ios: bool,
) -> String {
    let ids = |out: &mut String, id: i64| {
        let mut o = Object::new(out);
        o.id("id", id);
        o.end();
    };
    let mut out = String::with_capacity(1500 + person.read_states.len() * 90);
    let mut o = Object::new(&mut out);
    o.text("session_id", session);
    person.account.write(o.key("user"));
    write_list(o.key("guilds"), guilds, ids);
    write_list(o.key("private_channels"), dms, ids);
    let mut markers = String::with_capacity(person.read_states.len() * 90);
    write_list(&mut markers, read_states, |out, r| {
        let mut o = Object::new(out);
        o.id("channelId", r.channel).maybe_id("lastMessageId", r.last_message).raw("mentionCount", r.mentions);
        o.end();
    });
    let mut in_voice = String::new();
    write_list(&mut in_voice, voice, |out, v| {
        let mut o = Object::new(out);
        o.id("userId", v.user).id("channelId", v.channel).maybe_id("guildId", v.guild).text("sessionId", &v.session);
        o.raw("selfMute", v.self_mute).raw("selfDeaf", v.self_deaf);
        o.end();
    });
    let too_long = on_ios && o.written() + markers.len() + in_voice.len() + FEATURES.len() > LONGEST_FOR_IOS;
    o.raw("read_state", if too_long { "[]" } else { &markers }).raw("voice_states", in_voice).raw("features", FEATURES);
    o.end();
    out
}
