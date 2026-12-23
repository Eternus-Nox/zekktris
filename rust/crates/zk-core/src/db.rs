//! Postgres.
//!
//! A few connections, shared by everyone: queries of several people travel
//! down one connection without waiting for each other's answers. A query has a
//! time limit, so a database that hangs doesn't hold clients for good.
//!
//! Statements are never prepared by name. The setups people run include a
//! pgBouncer in between, which hands each transaction to another server.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Notify;
use tokio::time::{sleep, timeout};
use tokio_postgres::config::SslMode;
use tokio_postgres::types::{FromSql, ToSql, Type};
use tokio_postgres::{Client, Config, NoTls, Row};

const PATIENCE: Duration = Duration::from_secs(10);
const CONNECT: Duration = Duration::from_secs(10);

pub type Params<'a> = &'a [(&'a (dyn ToSql + Sync), Type)];

/// A query that didn't work. Says which and why, never with what values.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failed {
    pub query: &'static str,
    /// The SQLSTATE, or what happened instead.
    pub code: String,
}

impl std::fmt::Display for Failed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.query, self.code)
    }
}

/// One statement, with a name for the log.
pub struct Query {
    pub name: &'static str,
    pub sql: &'static str,
}

struct Slot {
    client: Mutex<Option<Arc<Client>>>,
    busy: AtomicUsize,
    /// Told when the connection has to go.
    broken: Notify,
}

#[derive(Clone)]
pub struct Db {
    slots: Arc<[Slot]>,
    connected: Arc<Notify>,
}

/// One of the connections. Queries sent on it at the same time go out
/// together.
pub struct Connection {
    slots: Arc<[Slot]>,
    at: usize,
    client: Arc<Client>,
}

impl Drop for Connection {
    fn drop(&mut self) {
        self.slots[self.at].busy.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Where the database is, and as what it knows us.
pub fn address(url: &str, name: &str) -> Result<Config, &'static str> {
    let mut config: Config = url.parse().map_err(|_| "not a Postgres address")?;
    if config.get_ssl_mode() == SslMode::Require {
        return Err("a connection over TLS (sslmode=require) is not supported yet");
    }
    config.application_name(name).connect_timeout(CONNECT);
    Ok(config)
}

impl Db {
    /// Keeps `size` connections open from here on, on the current runtime.
    pub fn start(config: &Config, size: usize) -> Db {
        let slot = || Slot { client: Mutex::default(), busy: AtomicUsize::new(0), broken: Notify::new() };
        let db = Db { slots: (0..size).map(|_| slot()).collect(), connected: Arc::default() };
        for at in 0..size {
            tokio::spawn(db.clone().keep(config.clone(), at));
        }
        db
    }

    async fn keep(self, config: Config, at: usize) {
        let slot = &self.slots[at];
        let mut told = false;
        let mut wait = Duration::from_millis(100);
        loop {
            match timeout(CONNECT, config.connect(NoTls)).await {
                Ok(Ok((client, connection))) => {
                    (told, wait) = (false, Duration::from_millis(100));
                    *slot.client.lock().expect("never poisoned") = Some(Arc::new(client));
                    self.connected.notify_waiters();
                    let why = tokio::select! {
                        ended = connection => ended.err().map_or("closed".into(), |e| reason(&e)),
                        () = slot.broken.notified() => "a query hung".into(),
                    };
                    *slot.client.lock().expect("never poisoned") = None;
                    log!(Warn, "postgres: connection lost", err = why);
                }
                failed => {
                    if !told {
                        let why = failed.map_or("no answer".into(), |r| r.err().map_or(String::new(), |e| reason(&e)));
                        log!(Warn, "postgres: cannot connect", err = why);
                        told = true;
                    }
                }
            }
            sleep(wait).await;
            wait = (wait * 2).min(Duration::from_secs(2));
        }
    }

    /// The connection with the least to do; waits for one if there is none.
    pub async fn connection(&self) -> Result<Connection, Failed> {
        let find = async {
            loop {
                let mut connected = std::pin::pin!(self.connected.notified());
                connected.as_mut().enable(); // before looking, or one could be missed
                if let Some(c) = self.least_busy() {
                    return c;
                }
                connected.await;
            }
        };
        timeout(PATIENCE, find).await.map_err(|_| Failed { query: "connect", code: "no connection".into() })
    }

    fn least_busy(&self) -> Option<Connection> {
        let live = |at: usize| self.slots[at].client.lock().expect("never poisoned").clone().map(|c| (at, c));
        let (at, client) = (0..self.slots.len())
            .filter_map(live)
            .filter(|(_, c)| !c.is_closed())
            .min_by_key(|(at, _)| self.slots[*at].busy.load(Ordering::Relaxed))?;
        self.slots[at].busy.fetch_add(1, Ordering::Relaxed);
        Some(Connection { slots: self.slots.clone(), at, client })
    }

    pub async fn rows(&self, query: &Query, params: Params<'_>) -> Result<Vec<Row>, Failed> {
        self.connection().await?.rows(query, params).await
    }
}

impl Connection {
    pub async fn rows(&self, query: &Query, params: Params<'_>) -> Result<Vec<Row>, Failed> {
        let failed = |code: String| Failed { query: query.name, code };
        match timeout(PATIENCE, self.client.query_typed(query.sql, params)).await {
            Ok(Ok(rows)) => Ok(rows),
            Ok(Err(e)) => Err(failed(reason(&e))),
            Err(_) => {
                // Whatever holds it up holds up every query behind it too:
                // give the connection up, and stop the query at the server.
                let cancel = self.client.cancel_token();
                self.slots[self.at].broken.notify_one();
                tokio::spawn(async move { timeout(CONNECT, cancel.cancel_query(NoTls)).await });
                Err(failed("no answer".into()))
            }
        }
    }
}

/// An error without the values it may quote.
fn reason(e: &tokio_postgres::Error) -> String {
    match e.code() {
        Some(code) => code.code().to_owned(),
        // Not from the server: about the connection, or a column's type.
        None => e.to_string(),
    }
}

/// A `timestamptz`, in milliseconds since 1970: cut, not rounded, as the API
/// does.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Millis(pub i64);

impl<'a> FromSql<'a> for Millis {
    fn from_sql(_: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        const FROM_1970_TO_2000: i64 = 946_684_800_000;
        let micros = i64::from_be_bytes(raw.try_into()?);
        Ok(Millis(micros.div_euclid(1000) + FROM_1970_TO_2000))
    }
    fn accepts(ty: &Type) -> bool {
        *ty == Type::TIMESTAMPTZ
    }
}

/// The database for tests, when there is one: `ZK_TEST_DATABASE_URL`.
pub fn for_tests() -> Option<Config> {
    let url = std::env::var("ZK_TEST_DATABASE_URL").ok();
    if url.is_none() {
        eprintln!("skipped: ZK_TEST_DATABASE_URL is not set");
    }
    url.map(|u| address(&u, "zekktris-tests").expect("a Postgres address"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_addresses() {
        assert!(address("postgres://u:p@db:5432/d", "x").is_ok());
        assert!(address("postgres://u:p@db/d?sslmode=disable", "x").is_ok());
        assert!(address("postgres://u:p@db/d?sslmode=require", "x").unwrap_err().contains("TLS"));
        assert!(address("mysql://x", "x").is_err());
    }

    #[tokio::test]
    async fn runs_queries_side_by_side_and_survives_a_hanging_one() {
        let Some(config) = for_tests() else { return };
        let db = Db::start(&config, 1);
        let ask = Query { name: "ask", sql: "SELECT $1::int8 + 1, now() - interval '1 microsecond'" };
        let one = |n: i64| {
            let db = db.clone();
            async move { db.rows(&Query { name: "ask", sql: ask.sql }, &[(&n, Type::INT8)]).await.unwrap()[0].get::<_, i64>(0) }
        };
        let (a, b, c) = tokio::join!(one(1), one(2), one(3));
        assert_eq!((a, b, c), (2, 3, 4));
        let bad = db.rows(&Query { name: "bad", sql: "SELECT * FROM nowhere WHERE x = 'secret'" }, &[]).await;
        assert_eq!(bad.unwrap_err(), Failed { query: "bad", code: "42P01".into() });

        let c = db.connection().await.unwrap();
        c.slots[0].broken.notify_one(); // as after a query that hung
        drop(c);
        sleep(Duration::from_millis(20)).await;
        assert_eq!(one(4).await, 5); // on a new connection
        assert_eq!(db.slots[0].busy.load(Ordering::Relaxed), 0);
    }

    #[tokio::test]
    async fn cuts_times_to_milliseconds() {
        let Some(config) = for_tests() else { return };
        let db = Db::start(&config, 1);
        let sql = "SELECT t::timestamptz FROM unnest(ARRAY['2026-12-22 12:41:58.776999+00','1969-12-31 23:59:59.9995+00']) t";
        let rows = db.rows(&Query { name: "times", sql }, &[]).await.unwrap();
        let times: Vec<String> = rows.iter().map(|r| crate::time::iso(r.get::<_, Millis>(0).0)).collect();
        assert_eq!(times, ["2026-12-22T12:41:58.776Z", "1969-12-31T23:59:59.999Z"]);
    }
}
