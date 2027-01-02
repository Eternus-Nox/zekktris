//! Postgres.
//!
//! A few connections, shared by everyone: queries of several people travel
//! down one connection without waiting for each other's answers. A query has a
//! time limit, so a database that hangs doesn't hold clients for good.
//! Transactions have connections of their own: whatever is sent in between
//! would be part of them.
//!
//! Postgres keeps our statements ready: to plan one takes longer than to run it.
//! Unless there is a pooler in between, like pgBouncer, which may hand each
//! transaction to another server.

use crate::id::Id;
use crate::{json, time};
use serde::{Serialize, Serializer};
use serde_json::value::RawValue;
use std::collections::HashMap;
use std::error::Error as _;
use std::io;
use std::ops::Deref;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, duplex};
use tokio::sync::{Notify, OnceCell, OwnedSemaphorePermit, Semaphore};
use tokio::task::JoinHandle;
use tokio::time::{sleep, timeout};
use tokio_postgres::config::{Host, SslMode};
use tokio_postgres::error::SqlState;
use tokio_postgres::types::private::BytesMut;
use tokio_postgres::types::{FromSql, IsNull, ToSql};
use tokio_postgres::{Client, NoTls, SimpleQueryMessage, Statement};

pub use tokio_postgres::{Config, Error, Row, types::Type};

const PATIENCE: Duration = Duration::from_secs(10);
/// For what waits for a disk: it may have to wake up first.
const PATIENCE_WITH_A_DISK: Duration = Duration::from_secs(60);
const PATIENCE_WITH_MUCH: Duration = Duration::from_secs(600);
const CONNECT: Duration = Duration::from_secs(10);
/// Between two tries to connect. People wait for the database to be back.
const LONGEST_PAUSE: Duration = Duration::from_millis(500);
/// A database that was killed may be gone without a word, and a slow one still
/// says at once that something has arrived (its system does). Only on Linux.
const UNHEARD: Duration = Duration::from_secs(3);
/// So often a connection that nobody uses is asked whether it is still there.
const STILL_THERE: Duration = Duration::from_secs(30);
/// An update of the API changes tables while we go on reading them. Whoever
/// waits a second for a lock looks for a deadlock, and gives up if it is in
/// one. So that this never hits the update, we let go of everything before it
/// looks, and ask again.
const LET_GO: &str = "SET lock_timeout = '200ms'";
const ASK_AGAIN: Duration = Duration::from_millis(200);

pub type Param<'a> = (&'a (dyn ToSql + Sync), Type);
pub type Params<'a> = &'a [Param<'a>];

/// A query that didn't work. Says which and why, never with what values.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failed {
    pub query: &'static str,
    /// The SQLSTATE, or what happened instead.
    pub code: String,
}

const NO_CONNECTION: &str = "no connection";
const NO_ANSWER: &str = "no answer";
const TOO_MANY: &str = "too many at a time";
const LOST: &str = "the connection was lost";

impl Failed {
    /// Something else has that name already, or whatever has to be unique.
    pub fn is_taken(&self) -> bool {
        self.code == "23505"
    }

    /// Postgres said no: whatever the statement was about is as it was before.
    fn is_refused(&self) -> bool {
        self.code.len() == 5 && self.code.bytes().all(|b| b.is_ascii_digit() || b.is_ascii_uppercase())
    }

    /// The database had no time or wasn't there. The same may work later, and
    /// until then it works for nobody.
    pub fn passes(&self) -> bool {
        // Lost connections, deadlocks, too little of something, locks, shutdowns.
        let classes = ["08", "40", "53", "55", "57"];
        [NO_CONNECTION, NO_ANSWER, TOO_MANY, LOST].contains(&self.code.as_str())
            || self.is_refused() && classes.iter().any(|class| self.code.starts_with(class))
    }
}

tokio::task_local! {
    /// How much the work that runs under it may have changed for good.
    static CHANGES: Arc<AtomicUsize>;
}

/// Runs `work` and counts what may have been changed for good: that is known
/// also when it ends in an error or a panic. As long as `changes` is 0 all is as
/// it was.
pub async fn counting_changes<T>(changes: Arc<AtomicUsize>, work: impl Future<Output = T>) -> T {
    CHANGES.scope(changes, work).await
}

/// Something is about to be changed: here, or elsewhere.
pub fn changing() {
    CHANGES.try_with(|changes| changes.fetch_add(1, Ordering::Relaxed)).ok();
}

fn not_changed() {
    CHANGES.try_with(|changes| changes.fetch_sub(1, Ordering::Relaxed)).ok();
}

impl std::fmt::Display for Failed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.query, self.code)
    }
}

/// A row that doesn't hold what we expect: read rows with `try_get`. `get`
/// panics, and one changed column would take everyone offline.
impl From<Error> for Failed {
    fn from(e: Error) -> Failed {
        Failed { query: "reading a row", code: reason(&e) }
    }
}

/// One statement, with a name for the log.
pub struct Query {
    pub name: &'static str,
    pub sql: &'static str,
}

impl Query {
    fn changes_something(&self) -> bool {
        let sql = self.sql.trim_start();
        match sql.split(char::is_whitespace).next() {
            Some("INSERT" | "UPDATE" | "DELETE") => true,
            Some("WITH") => ["INSERT INTO ", "UPDATE ", "DELETE FROM "].iter().any(|word| sql.contains(word)),
            _ => false,
        }
    }
}

/// What one row holds. Made by [`row!`].
pub trait FromRow: Sized {
    fn columns() -> impl Iterator<Item = &'static str>;
    /// `at` is where its columns begin, and afterwards where they end.
    fn read(row: &Row, at: &mut usize) -> Result<Self, Error>;
}

/// Two in one row: first the columns of the one, then those of the other.
impl<A: FromRow, B: FromRow> FromRow for (A, B) {
    fn columns() -> impl Iterator<Item = &'static str> {
        A::columns().chain(B::columns())
    }
    fn read(row: &Row, at: &mut usize) -> Result<Self, Error> {
        Ok((A::read(row, at)?, B::read(row, at)?))
    }
}

/// What may not be there, from a `LEFT JOIN`. Its first column is an id, and
/// null if it isn't.
impl<A: FromRow> FromRow for Option<A> {
    fn columns() -> impl Iterator<Item = &'static str> {
        A::columns()
    }
    fn read(row: &Row, at: &mut usize) -> Result<Self, Error> {
        if row.try_get::<_, Option<Id>>(*at)?.is_some() {
            return A::read(row, at).map(Some);
        }
        *at += A::columns().count();
        Ok(None)
    }
}

/// For a statement that answers with nothing but ids.
impl FromRow for Id {
    fn columns() -> impl Iterator<Item = &'static str> {
        ["id"].into_iter()
    }
    fn read(row: &Row, at: &mut usize) -> Result<Self, Error> {
        let id = row.try_get(*at)?;
        *at += 1;
        Ok(id)
    }
}

/// A struct for the rows of a statement: a field for each column, of the same
/// name and in the same order.
#[macro_export]
macro_rules! row {
    ($(#[$meta:meta])* $vis:vis struct $name:ident {
        $($(#[$about:meta])* $see:vis $field:ident: $type:ty),* $(,)?
    }) => {
        $(#[$meta])*
        $vis struct $name { $($(#[$about])* $see $field: $type),* }
        impl $crate::db::FromRow for $name {
            fn columns() -> impl Iterator<Item = &'static str> {
                [$(stringify!($field)),*].into_iter()
            }
            fn read(row: &$crate::db::Row, at: &mut usize) -> Result<Self, $crate::db::Error> {
                $(let $field = row.try_get(*at)?; *at += 1;)*
                Ok($name { $($field),* })
            }
        }
    };
}

/// An open connection.
struct Line {
    client: Client,
    /// It is only for them. They wait for their locks as long as it takes.
    in_transactions: bool,
    /// Postgres itself is at the other end.
    direct: OnceCell<bool>,
    ready: Mutex<HashMap<&'static str, Statement>>,
    /// Told when it has to go. Not its place: the next one there is a new one.
    broken: Notify,
}

impl Line {
    async fn run(&self, query: &Query, params: Params<'_>, anew: bool) -> Result<Vec<Row>, Error> {
        let direct = *self.direct.get_or_try_init(|| self.begin()).await?;
        if anew || !direct {
            return self.client.query_typed(query.sql, params).await;
        }
        let ready = || self.ready.lock().expect("never poisoned");
        let known = ready().get(query.sql).cloned();
        let statement = match known {
            Some(statement) => statement,
            None => {
                let types: Vec<Type> = params.iter().map(|(_, t)| t.clone()).collect();
                let statement = self.client.prepare_typed(query.sql, &types).await?;
                ready().insert(query.sql, statement.clone());
                statement
            }
        };
        let values: Vec<_> = params.iter().map(|(value, _)| *value).collect();
        let rows = self.client.query(&statement, &values).await;
        if rows.is_err() {
            // It may be the statement: one doesn't outlive every migration.
            ready().remove(query.sql);
        }
        rows
    }

    async fn begin(&self) -> Result<bool, Error> {
        let direct = direct(&self.client).await?;
        if direct && !self.in_transactions {
            self.client.batch_execute(LET_GO).await?;
        }
        Ok(direct)
    }
}

/// A pooler gives out process ids of its own. Ours is only to be had from what
/// would be sent to cancel a query.
async fn direct(client: &Client) -> Result<bool, Error> {
    let (to, mut from) = duplex(64);
    client.cancel_token().cancel_query_raw(to, NoTls).await?;
    let mut request = [0; 12];
    let told = from.read_exact(&mut request).await.map(|_| i32::from_be_bytes([request[8], request[9], request[10], request[11]]));
    let rows = client.query_typed("SELECT pg_backend_pid()", &[]).await?;
    Ok(told.ok() == Some(rows[0].try_get(0)?))
}

#[derive(Default)]
struct Slot {
    line: Mutex<Option<Arc<Line>>>,
    busy: AtomicUsize,
}

#[derive(Clone)]
pub struct Db {
    slots: Arc<[Slot]>,
    connected: Arc<Notify>,
    transactions: Option<Transactions>,
    /// For single statements that change something. They wait for a disk, and
    /// what only reads isn't to wait behind them.
    changes: Option<Arc<Db>>,
}

#[derive(Clone)]
struct Transactions {
    db: Arc<Db>,
    /// As many as there are connections.
    free: Arc<Semaphore>,
}

/// One of the connections. Queries sent on it at the same time go out
/// together. If it is lost while whoever has it is busy with something else,
/// another one takes its place.
pub struct Connection {
    db: Db,
    at: usize,
    line: Arc<Line>,
    /// A query on it didn't work.
    failed: AtomicBool,
}

/// Statements that hold together. What isn't committed has never happened:
/// an error on the way that is passed on with `?` takes it all back.
pub struct Transaction {
    connection: Option<Connection>,
    free: Option<OwnedSemaphorePermit>,
}

impl Deref for Transaction {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        self.connection.as_ref().expect("until it is over")
    }
}

impl Transaction {
    pub async fn commit(mut self) -> Result<(), Failed> {
        // Postgres would say yes to that and take everything back.
        if self.failed.load(Ordering::Relaxed) {
            return Err(Failed { query: "commit", code: "something in it failed".into() });
        }
        changing();
        // Nobody waits behind it, and what is done has to be told.
        let done = self.ask(&COMMIT, &[], false, PATIENCE_WITH_A_DISK).await;
        if done.as_ref().is_err_and(Failed::is_refused) {
            not_changed();
        }
        done?;
        self.connection = None;
        Ok(())
    }

    /// What isn't worth all the rest. If it fails, nothing of it stays, and the
    /// transaction goes on.
    pub async fn attempt<T>(&self, work: impl Future<Output = Result<T, Failed>>) -> Result<T, Failed> {
        self.run(&ATTEMPT, []).await?;
        let done = work.await;
        if done.is_err() && self.run(&WITHOUT_IT, []).await.is_ok() {
            self.failed.store(false, Ordering::Relaxed);
        }
        done
    }
}

impl Drop for Transaction {
    fn drop(&mut self) {
        let Some(connection) = self.connection.take() else { return };
        let free = self.free.take();
        tokio::spawn(async move {
            if connection.run(&ROLLBACK, []).await.is_err() {
                connection.line.broken.notify_one();
            }
            drop((connection, free));
        });
    }
}

const BEGIN: Query = Query { name: "begin", sql: "BEGIN" };
const COMMIT: Query = Query { name: "commit", sql: "COMMIT" };
const ROLLBACK: Query = Query { name: "rollback", sql: "ROLLBACK" };
const ATTEMPT: Query = Query { name: "attempt", sql: "SAVEPOINT attempt" };
const WITHOUT_IT: Query = Query { name: "go on without it", sql: "ROLLBACK TO SAVEPOINT attempt" };

impl Drop for Connection {
    fn drop(&mut self) {
        self.db.slots[self.at].busy.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Where the database is, and as what it knows us.
pub fn address(url: &str, name: &str) -> Result<Config, &'static str> {
    // Node takes a password with an @ in it as it is, the library only as %40.
    let login = url.split(['/', '?']).nth(2).and_then(|place| place.rsplit_once('@')).map_or("", |(login, _)| login);
    let url = url.replacen(login, &login.replace('@', "%40"), 1);
    let mut config: Config = url.parse().map_err(|_| "not a Postgres address")?;
    if config.get_ssl_mode() == SslMode::Require {
        return Err("a connection over TLS (sslmode=require) is not supported yet");
    }
    config.application_name(name).connect_timeout(CONNECT);
    config.tcp_user_timeout(UNHEARD).keepalives_idle(STILL_THERE).keepalives_interval(UNHEARD);
    Ok(config)
}

/// Without the password.
pub fn place(config: &Config) -> String {
    let host = config.get_hosts().first().map_or_else(String::new, |host| match host {
        Host::Tcp(name) => format!("{name}:{}", config.get_ports().first().unwrap_or(&5432)),
        Host::Unix(folder) => folder.display().to_string(),
    });
    format!("{host}/{}", config.get_dbname().unwrap_or_default())
}

impl Db {
    /// Keeps `size` connections open from here on, on the current runtime.
    pub fn start(config: &Config, size: usize) -> Db {
        Db::open(config, size, false)
    }

    fn open(config: &Config, size: usize, in_transactions: bool) -> Db {
        let db = Db { slots: (0..size).map(|_| Slot::default()).collect(), connected: Arc::default(), transactions: None, changes: None };
        for at in 0..size {
            tokio::spawn(db.clone().keep(config.clone(), at, in_transactions));
        }
        db
    }

    /// Others for what is to be changed: for so many transactions at a time,
    /// and so many that single changes share.
    pub fn with_changes(self, config: &Config, transactions: usize, singles: usize) -> Db {
        let changes = Some(Arc::new(Db::open(config, singles, false)));
        let transactions = Transactions { db: Arc::new(Db::open(config, transactions, true)), free: Arc::new(Semaphore::new(transactions)) };
        Db { transactions: Some(transactions), changes, ..self }
    }

    /// Waits for its turn if too many others are at it.
    pub async fn begin(&self) -> Result<Transaction, Failed> {
        let Transactions { db, free } = self.transactions.as_ref().expect("made with changes");
        let turn = timeout(PATIENCE_WITH_A_DISK, free.clone().acquire_owned()).await.ok().and_then(Result::ok);
        let free = turn.ok_or_else(|| Failed { query: "begin", code: TOO_MANY.into() })?;
        let connection = db.wait_for(|db| db.unused()).await?;
        connection.run(&BEGIN, []).await?;
        Ok(Transaction { connection: Some(connection), free: Some(free) })
    }

    async fn keep(self, config: Config, at: usize, in_transactions: bool) {
        let slot = &self.slots[at];
        let mut told = false;
        let mut wait = Duration::from_millis(100);
        loop {
            match timeout(CONNECT, config.connect(NoTls)).await {
                Ok(Ok((client, connection))) => {
                    (told, wait) = (false, Duration::from_millis(100));
                    let line = Arc::new(Line { client, in_transactions, direct: OnceCell::new(), ready: Mutex::default(), broken: Notify::new() });
                    *slot.line.lock().expect("never poisoned") = Some(line.clone());
                    self.connected.notify_waiters();
                    let why = tokio::select! {
                        ended = connection => ended.err().map_or("closed".into(), |e| reason(&e)),
                        () = line.broken.notified() => "a query hung".into(),
                    };
                    *slot.line.lock().expect("never poisoned") = None;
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
            wait = (wait * 2).min(LONGEST_PAUSE);
        }
    }

    /// The connection with the least to do; waits for one if there is none.
    pub async fn connection(&self) -> Result<Connection, Failed> {
        self.wait_for(Db::least_busy).await
    }

    async fn wait_for(&self, find: impl Fn(&Db) -> Option<Connection>) -> Result<Connection, Failed> {
        let find = async {
            loop {
                let mut connected = std::pin::pin!(self.connected.notified());
                connected.as_mut().enable(); // before looking, or one could be missed
                if let Some(c) = find(self) {
                    return c;
                }
                connected.await;
            }
        };
        timeout(PATIENCE, find).await.map_err(|_| Failed { query: "connect", code: NO_CONNECTION.into() })
    }

    fn least_busy(&self) -> Option<Connection> {
        let (at, line) = self.live().min_by_key(|(at, _)| self.slots[*at].busy.load(Ordering::Relaxed))?;
        self.slots[at].busy.fetch_add(1, Ordering::Relaxed);
        Some(self.at(at, line))
    }

    /// One that nobody uses.
    fn unused(&self) -> Option<Connection> {
        let ours = |at: usize| self.slots[at].busy.compare_exchange(0, 1, Ordering::Relaxed, Ordering::Relaxed).is_ok();
        let (at, line) = self.live().find(|(at, _)| ours(*at))?;
        Some(self.at(at, line))
    }

    fn live(&self) -> impl Iterator<Item = (usize, Arc<Line>)> {
        let line = |slot: &Slot| slot.line.lock().expect("never poisoned").clone();
        self.slots.iter().enumerate().filter_map(move |(at, slot)| Some((at, line(slot)?))).filter(|(_, line)| !line.client.is_closed())
    }

    fn at(&self, at: usize, line: Arc<Line>) -> Connection {
        Connection { db: self.clone(), at, line, failed: AtomicBool::new(false) }
    }

    pub async fn rows(&self, query: &Query, params: Params<'_>) -> Result<Vec<Row>, Failed> {
        self.connection().await?.rows(query, params).await
    }

    pub async fn ids<T: FromIterator<i64>>(&self, query: &Query, params: Params<'_>) -> Result<T, Failed> {
        self.connection().await?.ids(query, params).await
    }

    pub async fn all<R: FromRow, const N: usize>(&self, query: &Query, params: [Param<'_>; N]) -> Result<Vec<R>, Failed> {
        self.connection().await?.all(query, params).await
    }

    pub async fn one<R: FromRow, const N: usize>(&self, query: &Query, params: [Param<'_>; N]) -> Result<Option<R>, Failed> {
        self.connection().await?.one(query, params).await
    }

    pub async fn run<const N: usize>(&self, query: &Query, params: [Param<'_>; N]) -> Result<(), Failed> {
        self.connection().await?.run(query, params).await
    }

    pub async fn any<const N: usize>(&self, query: &Query, params: [Param<'_>; N]) -> Result<bool, Failed> {
        self.connection().await?.any(query, params).await
    }
}

impl Connection {
    pub async fn all<R: FromRow, const N: usize>(&self, query: &Query, params: [Param<'_>; N]) -> Result<Vec<R>, Failed> {
        self.read(query, self.rows(query, &params).await?)
    }

    /// The same for a statement where the best way depends on the values, like
    /// a search: Postgres is to think about it each time.
    pub async fn all_anew<R: FromRow, const N: usize>(&self, query: &Query, params: [Param<'_>; N]) -> Result<Vec<R>, Failed> {
        self.read(query, self.ask(query, &params, true, PATIENCE).await?)
    }

    fn read<R: FromRow>(&self, query: &Query, rows: Vec<Row>) -> Result<Vec<R>, Failed> {
        let failed = |code: String| Failed { query: query.name, code };
        // Two columns of one type in the wrong order would go unnoticed.
        if let Some(row) = rows.first()
            && !row.columns().iter().map(|c| c.name()).eq(R::columns())
        {
            return Err(failed("not the columns expected".into()));
        }
        rows.into_iter().map(|row| R::read(&row, &mut 0)).collect::<Result<_, _>>().map_err(|e| failed(reason(&e)))
    }

    pub async fn one<R: FromRow, const N: usize>(&self, query: &Query, params: [Param<'_>; N]) -> Result<Option<R>, Failed> {
        Ok(self.all(query, params).await?.pop())
    }

    /// For what it does, not for what it answers.
    pub async fn run<const N: usize>(&self, query: &Query, params: [Param<'_>; N]) -> Result<(), Failed> {
        self.rows(query, &params).await.map(drop)
    }

    /// Whether anything comes back.
    pub async fn any<const N: usize>(&self, query: &Query, params: [Param<'_>; N]) -> Result<bool, Failed> {
        Ok(!self.rows(query, &params).await?.is_empty())
    }

    pub async fn rows(&self, query: &Query, params: Params<'_>) -> Result<Vec<Row>, Failed> {
        self.ask(query, params, false, PATIENCE).await
    }

    /// For a statement that does so much that it may take minutes.
    pub async fn run_long<const N: usize>(&self, query: &Query, params: [Param<'_>; N]) -> Result<(), Failed> {
        self.ask(query, &params, false, PATIENCE_WITH_MUCH).await.map(drop)
    }

    pub async fn all_long<R: FromRow, const N: usize>(&self, query: &Query, params: [Param<'_>; N]) -> Result<Vec<R>, Failed> {
        self.read(query, self.ask(query, &params, false, PATIENCE_WITH_MUCH).await?)
    }

    /// For a statement that answers with ids.
    pub async fn ids<T: FromIterator<i64>>(&self, query: &Query, params: Params<'_>) -> Result<T, Failed> {
        Ok(self.rows(query, params).await?.iter().map(|r| r.try_get(0)).collect::<Result<_, _>>()?)
    }

    async fn ask(&self, query: &Query, params: Params<'_>, anew: bool, patience: Duration) -> Result<Vec<Row>, Failed> {
        // In a transaction nothing is for good before the commit.
        if self.line.in_transactions || !query.changes_something() {
            return self.ask_here(query, params, anew, patience).await;
        }
        let other = match &self.db.changes {
            Some(db) => Some(db.connection().await?),
            None => None,
        };
        changing();
        let rows = other.as_ref().unwrap_or(self).ask_here(query, params, anew, PATIENCE_WITH_A_DISK).await;
        if rows.as_ref().is_err_and(Failed::is_refused) {
            not_changed();
        }
        rows
    }

    async fn ask_here(&self, query: &Query, params: Params<'_>, anew: bool, patience: Duration) -> Result<Vec<Row>, Failed> {
        let failed = |code: String| {
            self.failed.store(true, Ordering::Relaxed);
            Failed { query: query.name, code }
        };
        let begun = Instant::now();
        let mut statement_is_new = false;
        loop {
            // A transaction ends with its connection.
            let another = if self.line.client.is_closed() && !self.line.in_transactions { Some(self.db.connection().await?) } else { None };
            let line = another.as_ref().map_or(&self.line, |c| &c.line);
            let Ok(rows) = timeout(patience, line.run(query, params, anew)).await else {
                // Whatever holds it up holds up every query behind it too:
                // give the connection up, and stop the query at the server.
                let cancel = line.client.cancel_token();
                line.broken.notify_one();
                tokio::spawn(async move { timeout(CONNECT, cancel.cancel_query(NoTls)).await });
                return Err(failed(NO_ANSWER.into()));
            };
            // In a transaction nothing goes on after an error.
            let why = rows.as_ref().err().and_then(Error::code).filter(|_| !self.line.in_transactions);
            match why {
                // A table is being changed. Others use the connection meanwhile.
                Some(&SqlState::LOCK_NOT_AVAILABLE) if begun.elapsed() < PATIENCE => sleep(ASK_AGAIN).await,
                // It was, and a column has another type now: the statement
                // we kept ready doesn't fit any more.
                Some(&SqlState::FEATURE_NOT_SUPPORTED) if !statement_is_new => statement_is_new = true,
                _ => return rows.map_err(|e| failed(reason(&e))),
            }
        }
    }
}

/// Of two that wait for each other Postgres takes one back. For work that has to
/// be done all the same.
pub async fn despite_deadlocks<T, F: Future<Output = Result<T, Failed>>>(work: impl Fn() -> F) -> Result<T, Failed> {
    for tried in 1..5 {
        match work().await {
            Err(why) if why.code == SqlState::T_R_DEADLOCK_DETECTED.code() => sleep(Duration::from_millis(50 * tried)).await,
            done => return done,
        }
    }
    work().await
}

/// What `LIKE` takes for this very text.
pub fn literal(text: &str) -> String {
    let mut pattern = String::with_capacity(text.len());
    for c in text.chars() {
        if matches!(c, '\\' | '%' | '_') {
            pattern.push('\\');
        }
        pattern.push(c);
    }
    pattern
}

/// An error without the values it may quote.
fn reason(e: &tokio_postgres::Error) -> String {
    match e.code() {
        Some(code) => code.code().to_owned(),
        // Not from the server: about the connection, or a column's type.
        None if e.is_closed() || e.to_string().starts_with("error communicating with the server") => LOST.into(),
        None => match e.source().and_then(|why| why.downcast_ref::<io::Error>()) {
            Some(why) => why.to_string(),
            None => e.to_string(),
        },
    }
}

/// The same for whoever runs the server, when they have asked for something: it
/// may quote a value, so it isn't for the log.
pub fn in_words(e: &Error) -> String {
    let said = e.as_db_error().map(|why| why.message().to_owned());
    said.or_else(|| e.source().map(ToString::to_string)).unwrap_or_else(|| e.to_string())
}

/// A connection of its own. It ends some time after the client is dropped. An error
/// is for whoever runs the server.
pub async fn connect(config: &Config) -> Result<(Client, JoinHandle<Result<(), Error>>), String> {
    let connected = timeout(CONNECT, config.connect(NoTls)).await.map_err(|_| NO_ANSWER)?;
    let (client, line) = connected.map_err(|e| in_words(&e))?;
    Ok((client, tokio::spawn(line)))
}

/// The first value of each row, on a connection of its own. An error is for
/// whoever runs the server.
pub async fn ask(config: &Config, sql: &str) -> Result<Vec<String>, String> {
    let (client, line) = connect(config).await?;
    let said = client.simple_query(sql).await.map_err(|e| in_words(&e));
    drop(client);
    line.await.ok();
    Ok(said?.iter().filter_map(|part| if let SimpleQueryMessage::Row(row) = part { row.get(0).map(str::to_owned) } else { None }).collect())
}

/// A `timestamptz`, in milliseconds since 1970: cut, not rounded, as the API
/// does. Nothing finer goes into the database either: Node could never find
/// such a row again by its time.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct Millis(pub i64);

const FROM_1970_TO_2000: i64 = 946_684_800_000;

impl Millis {
    pub fn now() -> Millis {
        Millis(time::unix_ms() as i64)
    }
}

impl<'a> FromSql<'a> for Millis {
    fn from_sql(_: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        let micros = i64::from_be_bytes(raw.try_into()?);
        Ok(Millis(micros.div_euclid(1000) + FROM_1970_TO_2000))
    }
    fn accepts(ty: &Type) -> bool {
        *ty == Type::TIMESTAMPTZ
    }
}

impl ToSql for Millis {
    fn to_sql(&self, _: &Type, out: &mut BytesMut) -> Result<IsNull, Box<dyn std::error::Error + Sync + Send>> {
        out.extend_from_slice(&((self.0 - FROM_1970_TO_2000) * 1000).to_be_bytes());
        Ok(IsNull::No)
    }
    fn accepts(ty: &Type) -> bool {
        *ty == Type::TIMESTAMPTZ
    }
    tokio_postgres::types::to_sql_checked!();
}

/// As the apps get times.
impl Serialize for Millis {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&time::iso(self.0))
    }
}

/// A day in UTC, counted from 1970. The database and the apps have it as text:
/// `2026-12-23`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Day(pub i64);

const DAY: i64 = 24 * 60 * 60 * 1000;

impl Day {
    pub fn of(at: Millis) -> Day {
        Day(at.0.div_euclid(DAY))
    }
    pub fn begins(self) -> Millis {
        Millis(self.0 * DAY)
    }
    pub fn later(self, days: i64) -> Day {
        Day(self.0 + days)
    }
}

impl std::fmt::Display for Day {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&time::iso(self.begins().0)[..10])
    }
}

impl<'a> FromSql<'a> for Day {
    fn from_sql(ty: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        let day = <&str>::from_sql(ty, raw)?;
        let begins = time::from_iso(&format!("{day}T00:00:00.000Z")).ok_or("not a day")?;
        Ok(Day::of(Millis(begins)))
    }
    fn accepts(ty: &Type) -> bool {
        *ty == Type::TEXT
    }
}

impl ToSql for Day {
    fn to_sql(&self, ty: &Type, out: &mut BytesMut) -> Result<IsNull, Box<dyn std::error::Error + Sync + Send>> {
        self.to_string().to_sql(ty, out)
    }
    fn accepts(ty: &Type) -> bool {
        *ty == Type::TEXT
    }
    tokio_postgres::types::to_sql_checked!();
}

impl Serialize for Day {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_str(self)
    }
}

/// A `jsonb`, as it goes out to the apps.
#[derive(Debug, Clone)]
pub struct Json(pub Box<RawValue>);

impl<'a> FromSql<'a> for Json {
    fn from_sql(_: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        // The version of the format, then the text.
        let [1, text @ ..] = raw else { return Err("another format of jsonb".into()) };
        Ok(Json(RawValue::from_string(json::compact(std::str::from_utf8(text)?))?))
    }
    fn accepts(ty: &Type) -> bool {
        *ty == Type::JSONB
    }
}

impl Json {
    pub fn of(value: &impl Serialize) -> Json {
        Json(serde_json::value::to_raw_value(value).expect("something that can be written"))
    }
}

impl From<&json::Value> for Json {
    fn from(value: &json::Value) -> Json {
        let mut text = String::new();
        value.write(&mut text);
        Json(RawValue::from_string(text).expect("written by us"))
    }
}

impl ToSql for Json {
    fn to_sql(&self, _: &Type, out: &mut BytesMut) -> Result<IsNull, Box<dyn std::error::Error + Sync + Send>> {
        out.extend_from_slice(&[1]);
        out.extend_from_slice(self.0.get().as_bytes());
        Ok(IsNull::No)
    }
    fn accepts(ty: &Type) -> bool {
        *ty == Type::JSONB
    }
    tokio_postgres::types::to_sql_checked!();
}

impl Serialize for Json {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        self.0.serialize(s)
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
        for (url, password) in [("postgres://u:p@ss@db/d", "p@ss"), ("postgres://u:%40@@db:5432", "@@"), ("postgres://u:p@db/d?application_name=a@b", "p")] {
            let config = address(url, "x").unwrap();
            assert_eq!(config.get_password(), Some(password.as_bytes()));
            assert_eq!(config.get_hosts(), [tokio_postgres::config::Host::Tcp("db".into())]);
        }
    }

    #[tokio::test]
    async fn says_why_there_is_no_connection() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = address(&format!("postgres://u:secret@{}/d", listener.local_addr().unwrap()), "x").unwrap();
        tokio::time::pause(); // or this takes ten seconds
        // On a busy machine the clock jumps before the connection stands. Then that took too long.
        let why = ask(&config, "SELECT 1").await.unwrap_err();
        assert!(["no answer", "connection timed out"].contains(&&*why), "{why}");
        tokio::time::resume();
        drop(listener);
        let why = ask(&config, "SELECT 1").await.unwrap_err();
        assert!(why.starts_with("Connection refused"), "{why}");
        let why = config.connect(NoTls).await.err().unwrap();
        assert!(reason(&why).starts_with("Connection refused"), "{why}");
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
        // One that breaks off after two rows leaves none of them to the next.
        let off = db.rows(&Query { name: "off", sql: "SELECT 10 / (3 - n) FROM generate_series(1, 5) n" }, &[]).await;
        assert_eq!(off.unwrap_err(), Failed { query: "off", code: "22012".into() });
        assert_eq!(one(5).await, 6);

        let c = db.connection().await.unwrap();
        for _ in 0..2 {
            c.line.broken.notify_one(); // as after two queries that hung
            sleep(Duration::from_millis(20)).await;
        }
        assert!(c.line.client.is_closed());
        let four = c.rows(&Query { name: "ask", sql: ask.sql }, &[(&3i64, Type::INT8)]).await; // on a new one
        assert_eq!(four.unwrap()[0].get::<_, i64>(0), 4);
        drop(c);
        let new = db.connection().await.unwrap();
        sleep(Duration::from_millis(20)).await;
        assert!(!new.line.client.is_closed()); // only the old one has to go
        drop(new);
        assert_eq!(db.slots[0].busy.load(Ordering::Relaxed), 0);
    }

    #[tokio::test]
    async fn reads_what_is_not_there_as_nothing() {
        let Some(config) = for_tests() else { return };
        row! {
            #[derive(Debug, PartialEq)]
            struct Name { id: Id, name: Option<String> }
        }
        let sql = "SELECT a AS id, 'a' AS name, b AS id, 'b' || b AS name, a AS id FROM (VALUES (1::int8, NULL::int8), (2, 3)) x (a, b) ORDER BY a";
        let rows: Vec<((Name, Option<Name>), Id)> = Db::start(&config, 1).all(&Query { name: "names", sql }, []).await.unwrap();
        let name = |id, name: &str| Name { id: Id(id), name: Some(name.into()) };
        assert_eq!(rows, [((name(1, "a"), None), Id(1)), ((name(2, "a"), Some(name(3, "b3"))), Id(2))]);
    }

    /// The API changes the tables while we read them.
    #[tokio::test]
    async fn a_migration_and_our_queries_leave_each_other_alone() {
        let Some(config) = for_tests() else { return };
        const READ: Query = Query { name: "read", sql: "SELECT a.id FROM zk_test_a a JOIN zk_test_b b USING (id)" };
        let (api, connection) = config.connect(NoTls).await.unwrap();
        tokio::spawn(connection);
        let run = async |sql: &str| api.batch_execute(sql).await.unwrap();
        run("SET deadlock_timeout = '3s'").await; // a busy machine can stand still for two
        run("DROP TABLE IF EXISTS zk_test_a, zk_test_b").await;
        run("CREATE TABLE zk_test_a AS SELECT 7 AS id; CREATE TABLE zk_test_b AS SELECT 7 AS id").await;
        let db = Db::start(&config, 1);
        let read = || {
            let db = db.clone();
            tokio::spawn(async move { db.rows(&READ, &[]).await.unwrap().remove(0) })
        };
        assert_eq!(read().await.unwrap().get::<_, i32>(0), 7);
        run("ALTER TABLE zk_test_a ALTER COLUMN id TYPE int8").await;
        assert_eq!(read().await.unwrap().get::<_, i64>(0), 7);
        // The tables in the opposite order, and a second's work in between.
        run("BEGIN; ALTER TABLE zk_test_b ADD COLUMN x int").await;
        let waits = read();
        sleep(Duration::from_millis(1200)).await;
        run("ALTER TABLE zk_test_a ADD COLUMN x int; COMMIT").await;
        assert_eq!(waits.await.unwrap().get::<_, i64>(0), 7);
        run("DROP TABLE zk_test_a, zk_test_b").await;
    }

    #[test]
    fn knows_what_changes_something() {
        for sql in ["INSERT INTO a VALUES (1)", "\nUPDATE a SET x = 1", "DELETE FROM a", "WITH b AS (SELECT 1) DELETE FROM a", "WITH b AS (INSERT INTO a VALUES (1) RETURNING 1) SELECT * FROM b"] {
            assert!(Query { name: "", sql }.changes_something(), "{sql}");
        }
        for sql in ["SELECT 1", "\nSELECT updated_at FROM a", "WITH b AS (SELECT updated_at FROM a) SELECT * FROM b", "BEGIN", "COMMIT", ""] {
            assert!(!Query { name: "", sql }.changes_something(), "{sql}");
        }
    }

    #[test]
    fn knows_what_passes_by_itself() {
        let failed = |code: &str| Failed { query: "", code: code.into() };
        for code in ["55P03", "57014", "57P01", "40P01", "08006", "53300", "no answer", "no connection", "too many at a time", "the connection was lost"] {
            assert!(failed(code).passes(), "{code}");
        }
        for code in ["42703", "22003", "23505", "not the columns expected", "something in it failed", "error retrieving column 3"] {
            assert!(!failed(code).passes(), "{code}");
        }
    }

    #[tokio::test]
    async fn knows_whether_anything_was_changed_for_good() {
        let Some(config) = for_tests() else { return };
        const DROP: Query = Query { name: "drop", sql: "DROP TABLE IF EXISTS zk_test_d" };
        const MAKE: Query = Query { name: "make", sql: "CREATE TABLE zk_test_d (id int8 PRIMARY KEY, CHECK (id < 3))" };
        const LATER: Query = Query { name: "later", sql: "CREATE UNIQUE INDEX zk_test_d_later ON zk_test_d ((id % 2))" };
        const READ: Query = Query { name: "read", sql: "SELECT id FROM zk_test_d" };
        const ADD: Query = Query { name: "add", sql: "INSERT INTO zk_test_d VALUES ($1)" };
        async fn count<T>(work: impl Future<Output = T>) -> usize {
            let changes = Arc::new(AtomicUsize::new(0));
            counting_changes(changes.clone(), work).await;
            changes.load(Ordering::Relaxed)
        }
        let db = Db::start(&config, 1).with_changes(&config, 1, 1);
        for statement in [&DROP, &MAKE, &LATER] {
            db.run(statement, []).await.unwrap();
        }
        let add = async |id: i64| db.run(&ADD, [(&id, Type::INT8)]).await;
        assert_eq!(count(db.any(&READ, [])).await, 0);
        assert_eq!(count(add(1)).await, 1);
        // Refused, for one reason and another; and one that went through before.
        assert_eq!((count(add(1)).await, count(add(7)).await), (0, 0));
        assert_eq!(count(async { (add(2).await, add(2).await) }).await, 1);
        let in_one = async |ids: &[i64], commit: bool| {
            let tx = db.begin().await?;
            for id in ids {
                tx.run(&ADD, [(id, Type::INT8)]).await?;
            }
            if commit { tx.commit().await } else { Ok(()) }
        };
        assert_eq!(count(in_one(&[0, -1], true)).await, 0, "0 is as even as 2");
        assert_eq!(count(in_one(&[-3], false)).await, 0);
        db.run(&Query { name: "empty", sql: "DELETE FROM zk_test_d" }, []).await.unwrap();
        assert_eq!(count(in_one(&[1, 2], true)).await, 1);
        db.run(&DROP, []).await.unwrap();
    }

    #[tokio::test]
    async fn what_only_reads_does_not_wait_behind_a_change() {
        let Some(config) = for_tests() else { return };
        const SLOW: Query = Query { name: "slow", sql: "WITH disk AS (SELECT pg_sleep(1)) UPDATE zk_test_c SET id = 8 FROM disk" };
        const READ: Query = Query { name: "read", sql: "SELECT id FROM zk_test_c" };
        let db = Db::start(&config, 1).with_changes(&config, 1, 1);
        db.run(&Query { name: "drop", sql: "DROP TABLE IF EXISTS zk_test_c" }, []).await.unwrap();
        db.run(&Query { name: "make", sql: "CREATE TABLE zk_test_c AS SELECT 7::int8 AS id" }, []).await.unwrap();
        let ours = db.connection().await.unwrap();
        let read = async || ours.ids::<Vec<i64>>(&READ, &[]).await.unwrap();
        let change = async {
            ours.run(&SLOW, []).await.unwrap();
            read().await
        };
        let meanwhile = async {
            sleep(Duration::from_millis(200)).await;
            let begun = Instant::now();
            (read().await, begun.elapsed())
        };
        let (after, (before, took)) = tokio::join!(change, meanwhile);
        assert_eq!((before, after), (vec![7], vec![8]));
        assert!(took < Duration::from_millis(600), "{took:?}");
        db.run(&Query { name: "drop", sql: "DROP TABLE zk_test_c" }, []).await.unwrap();
    }

    #[tokio::test]
    async fn a_transaction_waits_for_its_locks_and_a_question_holds_nobody_up() {
        let Some(config) = for_tests() else { return };
        const LOCK: Query = Query { name: "lock", sql: "SELECT pg_advisory_xact_lock(7110)" };
        const ONE: Query = Query { name: "one", sql: "SELECT 1" };
        let db = Db::start(&config, 1).with_changes(&config, 2, 1);
        let first = db.begin().await.unwrap();
        first.run(&LOCK, []).await.unwrap();
        let [another, question] = [db.clone(), db.clone()];
        let another = tokio::spawn(async move {
            let another = another.begin().await.unwrap();
            another.run(&LOCK, []).await.unwrap();
            another.commit().await.unwrap();
        });
        let question = tokio::spawn(async move { question.run(&LOCK, []).await });
        sleep(Duration::from_millis(700)).await;
        let begun = Instant::now();
        assert!(db.any(&ONE, []).await.unwrap());
        assert!(begun.elapsed() < Duration::from_millis(500));
        assert!(!another.is_finished() && !question.is_finished());
        first.commit().await.unwrap();
        another.await.unwrap();
        question.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn a_transaction_is_all_or_nothing() {
        let Some(config) = for_tests() else { return };
        const MAKE: Query = Query { name: "make", sql: "CREATE TABLE zk_tests_kept ()" };
        const DROP: Query = Query { name: "drop", sql: "DROP TABLE IF EXISTS zk_tests_kept" };
        const THERE: Query = Query { name: "there", sql: "SELECT to_regclass('zk_tests_kept') IS NOT NULL" };
        const FAIL: Query = Query { name: "fail", sql: "SELECT 1 / 0" };
        const LOCK: Query = Query { name: "lock", sql: "SELECT pg_advisory_xact_lock(4711)" };
        const FREE: Query = Query { name: "free", sql: "SELECT pg_try_advisory_xact_lock(4711)" };
        let db = Db::start(&config, 1).with_changes(&config, 2, 1);
        let free = async || db.rows(&FREE, &[]).await.unwrap()[0].get::<_, bool>(0);
        let there = async || db.rows(&THERE, &[]).await.unwrap()[0].get::<_, bool>(0);
        db.run(&DROP, []).await.unwrap();

        let (one, two) = (db.begin().await.unwrap(), db.begin().await.unwrap());
        one.run(&LOCK, []).await.unwrap();
        assert!(!free().await, "held until the end, by a connection of its own");
        // A third has to wait until one of them is over.
        let third = timeout(Duration::from_millis(100), db.begin()).await;
        assert!(third.is_err());
        one.commit().await.unwrap();
        assert!(free().await);
        let third = db.begin().await.unwrap();

        // Dropped, as `?` does it: taken back, and the connection is free again.
        two.run(&LOCK, []).await.unwrap();
        two.run(&MAKE, []).await.unwrap();
        drop(two);
        let fourth = db.begin().await.unwrap();
        assert!(free().await && !there().await);

        // An error that nobody passed on.
        assert!(fourth.run(&FAIL, []).await.is_err());
        assert!(fourth.attempt(fourth.run(&MAKE, [])).await.is_err());
        assert_eq!(fourth.commit().await.unwrap_err().query, "commit");
        // What it can do without.
        let fifth = db.begin().await.unwrap();
        for last in [&FAIL, &FAIL, &LOCK] {
            let tried = async {
                fifth.run(&MAKE, []).await?;
                fifth.run(last, []).await
            };
            assert_eq!(fifth.attempt(tried).await.is_ok(), last.name == "lock");
        }
        assert_eq!(fifth.commit().await, Ok(()));
        assert!(there().await);
        // The connection of the third breaks in the middle of it.
        third.line.broken.notify_one();
        sleep(Duration::from_millis(20)).await;
        assert!(third.run(&LOCK, []).await.is_err());
        drop(third);
        for _ in 0..3 {
            let (a, b) = tokio::join!(db.begin(), db.begin());
            let (a, b) = (a.unwrap(), b.unwrap());
            for statement in [&DROP, &MAKE] {
                a.run(statement, []).await.unwrap();
            }
            assert_eq!((a.commit().await, b.commit().await), (Ok(()), Ok(())));
            assert!(there().await);
        }
        db.run(&DROP, []).await.unwrap();
    }

    #[tokio::test]
    async fn a_commit_may_take_longer_than_others() {
        let Some(config) = for_tests() else { return };
        let tx = Db::start(&config, 1).with_changes(&config, 1, 1).begin().await.unwrap();
        for sql in [
            "CREATE TEMP TABLE slow (n int)",
            "CREATE FUNCTION pg_temp.slow() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_sleep(11); RETURN NULL; END'",
            "CREATE CONSTRAINT TRIGGER slow AFTER INSERT ON slow INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pg_temp.slow()",
            "INSERT INTO slow VALUES (1)",
        ] {
            tx.run(&Query { name: "slow", sql }, []).await.unwrap();
        }
        assert_eq!(tx.commit().await, Ok(()));
    }

    #[tokio::test]
    async fn keeps_statements_ready_unless_a_pooler_is_in_between() {
        let Some(config) = for_tests() else { return };
        const ADD: Query = Query { name: "add", sql: "SELECT $1::int8 + 1" };
        const READY: Query = Query { name: "ready", sql: "SELECT count(*) FROM pg_prepared_statements" };
        async fn ready(config: &Config) -> i64 {
            let c = Db::start(config, 1).connection().await.unwrap();
            for n in [1i64, 2] {
                assert_eq!(c.rows(&ADD, &[(&n, Type::INT8)]).await.unwrap()[0].get::<_, i64>(0), n + 1);
            }
            assert_eq!(c.rows(&ADD, &[(&i64::MAX, Type::INT8)]).await.unwrap_err().code, "22003");
            assert_eq!(c.rows(&ADD, &[(&3i64, Type::INT8)]).await.unwrap()[0].get::<_, i64>(0), 4);
            c.rows(&READY, &[]).await.unwrap()[0].get(0)
        }
        assert_eq!(ready(&config).await, 2);
        assert_eq!(ready(&pooled(&config).await).await, 0);
    }

    /// The same database behind something that has a process id of its own.
    async fn pooled(config: &Config) -> Config {
        use tokio::io::{AsyncWriteExt, copy};
        use tokio::net::{TcpListener, TcpStream};
        let tokio_postgres::config::Host::Tcp(host) = config.get_hosts()[0].clone() else { panic!("a host") };
        let to = (host, config.get_ports().first().copied().unwrap_or(5432));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut from_us, mut to_us) = listener.accept().await.unwrap().0.into_split();
            let (mut from_db, mut to_db) = TcpStream::connect(to).await.unwrap().into_split();
            tokio::spawn(async move { copy(&mut from_us, &mut to_db).await });
            let mut buffer = [0; 4096];
            loop {
                let n = from_db.read(&mut buffer).await.unwrap_or(0);
                // BackendKeyData: K, its length, the process id, a key.
                if let Some(at) = buffer[..n].windows(5).position(|w| w == b"K\0\0\0\x0c") {
                    buffer[at + 8] ^= 1;
                }
                if n == 0 || to_us.write_all(&buffer[..n]).await.is_err() {
                    return;
                }
            }
        });
        let mut pooled = Config::new();
        pooled.host("127.0.0.1").port(port).user(config.get_user().unwrap()).password(config.get_password().unwrap());
        pooled.dbname(config.get_dbname().unwrap());
        pooled
    }

    #[tokio::test]
    async fn keeps_days_as_text() {
        assert_eq!(Day::of(Millis(-1)).to_string(), "1969-12-31");
        assert_eq!(serde_json::to_string(&Day::of(Millis(1_709_164_800_000)).later(1)).unwrap(), r#""2024-03-01""#);
        let Some(config) = for_tests() else { return };
        let db = Db::start(&config, 1);
        let same = Query { name: "same", sql: "SELECT $1 AS day, $1 || '' = '2024-02-29' AS written" };
        let day = Day(19_782);
        let row = db.rows(&same, &[(&day, Type::TEXT)]).await.unwrap().remove(0);
        assert_eq!((row.get::<_, Day>(0), row.get::<_, bool>(1)), (day, true));
        let bad = db.rows(&same, &[(&"2024-02-30", Type::TEXT)]).await.unwrap().remove(0);
        assert!(bad.try_get::<_, Day>(0).is_err());
    }

    #[tokio::test]
    async fn cuts_times_to_milliseconds() {
        let Some(config) = for_tests() else { return };
        let db = Db::start(&config, 1);
        let sql = "SELECT t::timestamptz FROM unnest(ARRAY['2026-12-22 12:41:58.776999+00','1969-12-31 23:59:59.9995+00']) t";
        let rows = db.rows(&Query { name: "times", sql }, &[]).await.unwrap();
        let times: Vec<Millis> = rows.iter().map(|r| r.get(0)).collect();
        assert_eq!(serde_json::to_string(&times).unwrap(), r#"["2026-12-22T12:41:58.776Z","1969-12-31T23:59:59.999Z"]"#);
        // And back.
        for time in times {
            let rows = db.rows(&Query { name: "back", sql: "SELECT $1" }, &[(&time, Type::TIMESTAMPTZ)]).await.unwrap();
            assert_eq!(rows[0].get::<_, Millis>(0), time);
        }
    }

    #[tokio::test]
    async fn a_row_that_does_not_fit_is_an_error() {
        let Some(config) = for_tests() else { return };
        let db = Db::start(&config, 1);
        let ids = async |sql| db.ids::<Vec<i64>>(&Query { name: "ids", sql }, &[]).await.map_err(|e| e.query);
        assert_eq!(ids("SELECT * FROM generate_series(1::int8, 3)").await, Ok(vec![1, 2, 3]));
        for sql in ["SELECT 1::int4", "SELECT NULL::int8"] {
            assert_eq!(ids(sql).await, Err("reading a row"), "{sql}");
        }
    }

    #[tokio::test]
    async fn reads_rows_into_structs() {
        row! {
            #[derive(Serialize)]
            struct Thing { id: crate::id::Id, name: Option<String>, about: Json }
        }
        let Some(config) = for_tests() else { return };
        let db = Db::start(&config, 1);
        let things = Query {
            name: "things",
            sql: r#"SELECT id::int8, name, '{"b": [1.50, null], "a": "x y"}'::jsonb AS about FROM (VALUES (1, 'one'), (2, NULL)) t (id, name)"#,
        };
        let all: Vec<Thing> = db.all(&things, []).await.unwrap();
        let about = r#""about":{"a":"x y","b":[1.5,null]}"#;
        assert_eq!(serde_json::to_string(&all).unwrap(), format!(r#"[{{"id":"1","name":"one",{about}}},{{"id":"2","name":null,{about}}}]"#));
        let c = db.connection().await.unwrap();
        assert!(c.one::<Thing, 0>(&Query { name: "none", sql: "SELECT 1::int8 AS id, '' AS name, '1'::jsonb AS about LIMIT 0" }, []).await.unwrap().is_none());
        for sql in ["SELECT 1::int8 AS id, '1'::jsonb AS about, '' AS name", "SELECT 1::int8 AS id, '' AS name", "SELECT 1 AS id, '' AS name, '1'::jsonb AS about"] {
            assert_eq!(c.all::<Thing, 0>(&Query { name: "other", sql }, []).await.err().unwrap().query, "other", "{sql}");
        }
    }
}
