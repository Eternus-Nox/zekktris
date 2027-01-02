//! Brings the database up to date: every file of packages/db/migrations that it
//! hasn't had yet, in the order of their list.
//!
//! The Node server does that with drizzle. What is done is noted where drizzle
//! notes it, and the same way: either can go on where the other has stopped.

use crate::db::{Config, connect, in_words};
use crate::hex;
use serde::Deserialize;
use sha2::{Digest as _, Sha256};
use std::path::Path;
use tokio::fs::read_to_string;
use tokio_postgres::Client;

#[derive(Deserialize)]
struct List {
    entries: Vec<Entry>,
}

#[derive(Deserialize)]
struct Entry {
    /// What its file is called.
    tag: String,
    /// Its place in the order: the greatest one that is noted was the last.
    when: i64,
}

/// How many there are, and how many of them are new here.
#[derive(Debug, PartialEq, Eq)]
pub struct Done {
    pub all: usize,
    pub new: usize,
}

/// All or nothing. An error is for whoever runs the server.
pub async fn run(database: &Config, folder: &Path) -> Result<Done, String> {
    let all = list(folder).await?;
    let (mut client, line) = connect(database).await?;
    let new = catch_up(&mut client, folder, &all).await;
    drop(client);
    line.await.ok();
    Ok(Done { all: all.len(), new: new? })
}

async fn list(folder: &Path) -> Result<Vec<Entry>, String> {
    let List { entries } = serde_json::from_str(&read(&folder.join("meta/_journal.json")).await?).map_err(|e| format!("the list of migrations is unreadable: {e}"))?;
    match entries.iter().zip(entries.iter().skip(1)).find(|(one, next)| one.when >= next.when) {
        Some((one, next)) => Err(format!("{} would be left out: its \"when\" has to be greater than that of {}", next.tag, one.tag)),
        None => Ok(entries),
    }
}

async fn read(file: &Path) -> Result<String, String> {
    read_to_string(file).await.map_err(|e| format!("{}: {e}", file.display()))
}

/// Another server that starts at the same moment waits for the first line, and
/// then finds everything done.
const NOTES: &str = "
SELECT pg_advisory_xact_lock(hashtextextended('migrations', 0));
CREATE SCHEMA IF NOT EXISTS drizzle;
CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)";

async fn catch_up(client: &mut Client, folder: &Path, all: &[Entry]) -> Result<usize, String> {
    let tx = client.transaction().await.map_err(|e| in_words(&e))?;
    tx.batch_execute(NOTES).await.map_err(|e| in_words(&e))?;
    let last = tx.query_one("SELECT max(created_at) FROM drizzle.__drizzle_migrations", &[]).await;
    let last: Option<i64> = last.and_then(|row| row.try_get(0)).map_err(|e| in_words(&e))?;
    let new: Vec<&Entry> = all.iter().filter(|one| last.is_none_or(|last| one.when > last)).collect();
    for Entry { tag, when } in &new {
        let sql = read(&folder.join(format!("{tag}.sql"))).await?;
        tx.batch_execute(&sql).await.map_err(|e| format!("{tag}: {}", in_words(&e)))?;
        let hash = hex::of(&Sha256::digest(&sql));
        tx.execute("INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)", &[&hash, when]).await.map_err(|e| in_words(&e))?;
    }
    tx.commit().await.map_err(|e| in_words(&e))?;
    Ok(new.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::for_tests;
    use std::fs::{create_dir_all, remove_dir_all, write};
    use std::path::PathBuf;
    use tokio_postgres::NoTls;

    /// Gives `test` a database in which nothing is, and a folder.
    async fn in_a_new_place<T: Future<Output = ()> + Send + 'static>(name: &str, test: impl FnOnce(Config, PathBuf) -> T) {
        let Some(mut database) = for_tests() else { return };
        let name = format!("zk_unit_{name}_{}", std::process::id());
        let (client, line) = database.connect(NoTls).await.unwrap();
        tokio::spawn(line);
        client.batch_execute(&format!("CREATE DATABASE {name}")).await.unwrap();
        let folder = std::env::temp_dir().join(&name);
        create_dir_all(folder.join("meta")).unwrap();
        database.dbname(&name);
        let ended = tokio::spawn(test(database, folder.clone())).await;
        client.batch_execute(&format!("DROP DATABASE {name} WITH (FORCE)")).await.unwrap();
        remove_dir_all(folder).unwrap();
        ended.unwrap();
    }

    fn put(folder: &Path, all: &[(&str, i64, &str)]) {
        let entries: Vec<_> = all.iter().enumerate().map(|(idx, (tag, when, _))| serde_json::json!({ "idx": idx, "version": "7", "when": when, "tag": tag, "breakpoints": true })).collect();
        write(folder.join("meta/_journal.json"), serde_json::json!({ "version": "7", "dialect": "postgresql", "entries": entries }).to_string()).unwrap();
        for (tag, _, sql) in all {
            write(folder.join(format!("{tag}.sql")), sql).unwrap();
        }
    }

    async fn ask(database: &Config, sql: &str) -> Vec<String> {
        let (client, line) = database.connect(NoTls).await.unwrap();
        tokio::spawn(line);
        client.query(sql, &[]).await.unwrap().iter().map(|row| row.get(0)).collect()
    }

    const ONE: (&str, i64, &str) = ("0000_one", 5, "CREATE TABLE a (n int);\n--> statement-breakpoint\nINSERT INTO a VALUES (1), (2);");
    const TWO: (&str, i64, &str) = ("0001_two", 7, "ALTER TABLE a ADD COLUMN m int DEFAULT 3");
    /// As drizzle writes it: `sha256sum` of each file.
    const NOTED: [&str; 2] = [
        "1 5 972f3b60312a0679b2c8004142f3da2257f3be39dc9bd7a711836e4787c9b130",
        "2 7 81a9aa9ef6a9ea1035d5a877fbf172a8f59a7ec9cf9ea5a69c31162309027490",
    ];
    const NOTES_KEPT: &str = "SELECT id || ' ' || created_at || ' ' || hash FROM drizzle.__drizzle_migrations ORDER BY id";

    #[tokio::test]
    async fn each_runs_once_and_is_noted() {
        in_a_new_place("once", async |database, folder| {
            put(&folder, &[ONE]);
            assert_eq!(run(&database, &folder).await, Ok(Done { all: 1, new: 1 }));
            put(&folder, &[ONE, TWO]);
            assert_eq!(run(&database, &folder).await, Ok(Done { all: 2, new: 1 }));
            assert_eq!(run(&database, &folder).await, Ok(Done { all: 2, new: 0 }));
            assert_eq!(ask(&database, "SELECT n || ' ' || m FROM a ORDER BY n").await, ["1 3", "2 3"]);
            assert_eq!(ask(&database, NOTES_KEPT).await, NOTED);
        })
        .await;
    }

    #[tokio::test]
    async fn one_that_fails_leaves_everything_as_it_was() {
        in_a_new_place("fails", async |database, folder| {
            put(&folder, &[ONE]);
            run(&database, &folder).await.unwrap();
            put(&folder, &[ONE, TWO, ("0002_three", 8, "INSERT INTO a VALUES (4); SELECT nothing FROM a")]);
            assert_eq!(run(&database, &folder).await, Err("0002_three: column \"nothing\" does not exist".into()));
            assert_eq!(ask(&database, "SELECT to_jsonb(a)::text FROM a ORDER BY n").await, [r#"{"n": 1}"#, r#"{"n": 2}"#]);
            assert_eq!(ask(&database, NOTES_KEPT).await, NOTED[..1]);
        })
        .await;
    }

    #[tokio::test]
    async fn two_servers_that_start_at_once_do_it_once() {
        in_a_new_place("both", async |database, folder| {
            put(&folder, &[("0000_one", 5, "CREATE TABLE a (n int); SELECT pg_sleep(0.2)"), TWO]);
            let mut done: Vec<usize> = Vec::new();
            for one in [tokio::join!(run(&database, &folder), run(&database, &folder))].into_iter().flat_map(<[_; 2]>::from) {
                done.push(one.unwrap().new);
            }
            done.sort();
            assert_eq!(done, [0, 2]);
        })
        .await;
    }

    #[tokio::test]
    async fn nothing_is_left_out_without_a_word() {
        in_a_new_place("order", async |database, folder| {
            for when in [4, 5] {
                put(&folder, &[ONE, ("0001_late", when, "SELECT 1")]);
                assert_eq!(run(&database, &folder).await, Err("0001_late would be left out: its \"when\" has to be greater than that of 0000_one".into()));
            }
            std::fs::remove_file(folder.join("meta/_journal.json")).unwrap();
            assert!(run(&database, &folder).await.unwrap_err().contains("_journal.json: No such file"));
        })
        .await;
    }
}
