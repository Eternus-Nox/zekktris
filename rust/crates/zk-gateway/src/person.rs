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

impl ReadState {
    fn read(r: &Row) -> Result<ReadState, Failed> {
        Ok(ReadState {
            guild: r.try_get(0)?,
            channel: r.try_get(1)?,
            last_message: r.try_get(2)?,
            mentions: r.try_get(3)?,
        })
    }
}

/// Ids, and the roles that go with each.
pub fn with_roles<T: FromIterator<(i64, Vec<i64>)>>(rows: &[Row]) -> Result<T, Failed> {
    rows.iter().map(|r| Ok((r.try_get(0)?, r.try_get(1)?))).collect()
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
        c.ids(&DMS, user),
        c.rows(&READ_STATES, user),
        c.ids(&FRIENDS, user),
    )?;
    if sign_in.first().map_or(Ok(true), |r| r.try_get(0))? {
        return Ok(Err(REVOKED));
    }
    let Some(account) = account.first() else {
        return Ok(Err(NO_ACCOUNT));
    };
    let account = Account::read(account)?;
    if account.standing.refused(now_ms) {
        return Ok(Err(UNAVAILABLE));
    }
    Ok(Ok(Person {
        account,
        guilds: with_roles(&guilds)?,
        dms,
        read_states: read_states.iter().map(ReadState::read).collect::<Result<_, _>>()?,
        friends,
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
    if r.try_get(0)? {
        return Ok(Err(REVOKED));
    }
    if !r.try_get::<_, bool>(1)? {
        return Ok(Err(NO_ACCOUNT));
    }
    let standing = Standing { banned_at: r.try_get(2)?, banned_until: r.try_get(3)?, deleted: r.try_get(4)? };
    Ok(if standing.refused(now_ms) { Err(UNAVAILABLE) } else { Ok(()) })
}

/// The servers someone is in, with the roles held in each.
pub async fn memberships(db: &Db, user: i64) -> Result<Vec<(i64, Vec<i64>)>, Failed> {
    with_roles(&db.rows(&MEMBERSHIPS, &[(&user, Type::INT8)]).await?)
}

pub async fn friends(db: &Db, user: i64) -> Result<Vec<i64>, Failed> {
    db.ids(&FRIENDS, &[(&user, Type::INT8)]).await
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
    let one = |r: &Row| {
        Ok(Voice {
            user: r.try_get(0)?,
            channel: r.try_get(1)?,
            guild: r.try_get(2)?,
            session: r.try_get(3)?,
            self_mute: r.try_get(4)?,
            self_deaf: r.try_get(5)?,
        })
    };
    rows.iter().map(one).collect()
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

#[cfg(test)]
mod tests {
    use super::*;

    /// As between a migration and the gateway that goes with it. A panic would
    /// take everyone offline.
    #[tokio::test]
    async fn a_column_that_changed_is_an_error() {
        let Some(mut config) = zk_core::db::for_tests() else { return };
        config.options("-c search_path=zk_test_changed");
        let db = Db::start(&config, 1);
        let run = async |sql| drop(db.rows(&Query { name: "test", sql }, &[]).await.unwrap());
        run("DROP SCHEMA IF EXISTS zk_test_changed CASCADE").await;
        run("CREATE SCHEMA zk_test_changed").await;
        run("CREATE TABLE voice_states AS SELECT 1::int8 user_id, 2::int8 channel_id, 3::int8 guild_id, \
             'a' session_id, false self_mute, false self_deaf")
        .await;
        assert_eq!(voice(&db, &[3], &[]).await.unwrap().len(), 1);
        run("UPDATE voice_states SET session_id = NULL").await;
        assert!(voice(&db, &[3], &[]).await.is_err());
        run("DROP SCHEMA zk_test_changed CASCADE").await;
    }
}
