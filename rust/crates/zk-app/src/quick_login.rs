//! A code with which somebody who is signed in signs in on another device: they
//! type it there, or point its camera at it (apps/api/src/auth/quick-login-store.ts).
//! Only the last one that somebody has asked for is good, and only as long as
//! they stay signed in where they did.

use crate::signin::SignIn;
use std::time::Duration;
use zk_core::db::changing;
use zk_core::id::Id;
use zk_core::random;
use zk_core::redis::{Failed, Redis, Reply};

pub const SECONDS: u32 = 90;
const PATIENCE: Duration = Duration::from_secs(1);

fn of_code(code: &str) -> String {
    format!("zekktris:quicklogin:code:{code}")
}

fn of_person(who: Id) -> String {
    format!("zekktris:quicklogin:user:{who}")
}

/// Sixteen digits, ten million times a billion of them. Nobody guesses one in
/// a minute and a half.
fn new_code() -> String {
    format!("{:016}", u64::from_be_bytes(random::bytes()) % 10_000_000_000_000_000)
}

/// In the place of the one before. Which that is, is asked in the same step: of
/// several that are made at the same moment each would find none, and all of
/// them would be good.
pub async fn create(redis: &Redis, me: &SignIn) -> Result<String, Failed> {
    let (seconds, made_by) = (SECONDS.to_string(), format!("{}:{}", me.who, me.id));
    for _ in 0..6 {
        let code = new_code();
        let mine = redis.ask(&["SET", &of_code(&code), &made_by, "EX", &seconds, "NX"], PATIENCE).await?;
        if mine != Reply::Nil {
            let before = redis.ask(&["SET", &of_person(me.who), &code, "EX", &seconds, "GET"], PATIENCE).await?;
            if let Some(before) = before.text() {
                redis.ask(&["DEL", &of_code(&before)], PATIENCE).await?;
            }
            return Ok(code);
        }
    }
    Err(Failed)
}

/// Who has made it, and in which session: `7:8`. From before the session was a
/// part of it: `7`.
fn read(made_by: &str) -> Option<(Id, Option<Id>)> {
    match made_by.split_once(':') {
        Some((who, session)) => Some((Id::parse(who)?, Some(Id::parse(session)?))),
        None => Some((Id::parse(made_by)?, None)),
    }
}

/// Who has made it, and in which session. It is used up by that.
pub async fn use_up(redis: &Redis, code: &str) -> Result<Option<(Id, Option<Id>)>, Failed> {
    changing();
    let made_by = redis.ask(&["GETDEL", &of_code(code)], PATIENCE).await?;
    Ok(made_by.text().and_then(|made_by| read(&made_by)))
}

pub async fn cancel(redis: &Redis, who: Id) -> Result<(), Failed> {
    let code = redis.ask(&["GETDEL", &of_person(who)], PATIENCE).await?;
    if let Some(code) = code.text() {
        redis.ask(&["DEL", &of_code(&code)], PATIENCE).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _, BufReader};
    use tokio::join;
    use tokio::net::TcpListener;
    use zk_core::redis::Address;

    /// A Redis that knows only what is asked of it here, and forgets nothing by
    /// itself.
    async fn a_redis() -> Redis {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redis = Redis::start(Address::parse(&format!("redis://{}", listener.local_addr().unwrap())).unwrap());
        let (mut socket, _) = listener.accept().await.unwrap();
        tokio::spawn(async move {
            let (read, mut write) = socket.split();
            let (mut lines, mut kept) = (BufReader::new(read).lines(), HashMap::new());
            // `*2`, `$3`, `GET`, `$1`, `x`
            while let Some(parts) = lines.next_line().await.unwrap() {
                let mut asked = Vec::new();
                for _ in 0..parts[1..].parse().unwrap() {
                    lines.next_line().await.unwrap();
                    asked.push(lines.next_line().await.unwrap().unwrap());
                }
                let (name, key, last) = (asked[0].as_str(), asked[1].clone(), asked.last().unwrap().as_str());
                let before: Option<String> = kept.get(&key).cloned();
                match name {
                    "SET" if last != "NX" || before.is_none() => drop(kept.insert(key, asked[2].clone())),
                    "GETDEL" | "DEL" => drop(kept.remove(&key)),
                    _ => {}
                }
                let answer = match (name, last, before) {
                    ("SET", "NX", Some(_)) | ("SET", "GET", None) | ("GET" | "GETDEL", _, None) => "$-1\r\n".into(),
                    ("SET", "GET", Some(text)) | ("GET" | "GETDEL", _, Some(text)) => format!("${}\r\n{text}\r\n", text.len()),
                    ("DEL", _, before) => format!(":{}\r\n", u8::from(before.is_some())),
                    _ => "+OK\r\n".into(),
                };
                write.write_all(answer.as_bytes()).await.unwrap();
            }
        });
        while !redis.is_up() {
            tokio::task::yield_now().await;
        }
        redis
    }

    async fn still_good(redis: &Redis, codes: [Result<String, Failed>; 3]) -> usize {
        let mut good = 0;
        for code in codes {
            good += usize::from(use_up(redis, &code.unwrap()).await.unwrap().is_some());
        }
        good
    }

    /// Each of them finds none before it.
    #[tokio::test]
    async fn of_several_at_the_same_moment_one_is_good() {
        let (redis, me) = (a_redis().await, SignIn { who: Id(7), id: Id(8) });
        let codes = join!(create(&redis, &me), create(&redis, &me), create(&redis, &me));
        assert_eq!(still_good(&redis, codes.into()).await, 1);
        let codes = join!(create(&redis, &me), create(&redis, &me), create(&redis, &me));
        cancel(&redis, me.who).await.unwrap();
        assert_eq!(still_good(&redis, codes.into()).await, 0);
    }

    #[tokio::test]
    async fn a_code_says_who_has_made_it_and_in_which_session() {
        let redis = a_redis().await;
        let code = create(&redis, &SignIn { who: Id(7), id: Id(395_281_590_961_315_840) }).await.unwrap();
        assert_eq!(use_up(&redis, &code).await, Ok(Some((Id(7), Some(Id(395_281_590_961_315_840))))));
        assert_eq!(use_up(&redis, &code).await, Ok(None));
        assert_eq!(read("7"), Some((Id(7), None)));
        for broken in ["", "x", ":", "7:", ":8", "7:x", "7:8:9"] {
            assert_eq!(read(broken), None, "{broken}");
        }
    }
}
