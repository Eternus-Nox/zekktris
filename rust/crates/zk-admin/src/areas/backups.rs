//! All servers in one file, and new ones out of such a file
//! (`/admin/backup` in apps/api/src/routes/admin.ts, services/instanceBackup.ts).
//!
//! With their pictures they may be more than what fits into memory. So a file is
//! made while it goes out, one server after the other, and of one that comes back
//! no more than a server at a time is taken apart.

use crate::backup::{self, Backup};
use crate::download::Pieces;
use crate::names::name_from_file;
use crate::refusal::{Refusal, bad_request, internal};
use crate::request::{Answer, Cx, Reply, ok_with};
use crate::routes::{Route, routes};
use crate::rules::{Fields, Given, Notes, string};
use crate::staff::{Staff, staff};
use serde::Serialize;
use serde::de::IgnoredAny;
use serde_json::value::RawValue;
use std::mem::take;
use std::ops::Range;
use tokio::sync::mpsc;
use tokio::task::spawn_blocking;
use zk_core::db::{Failed, Millis, Query};
use zk_core::id::Id;
use zk_core::json::{self, Value, print_number};

pub static ROUTES: &[Route] = routes![
    GET "/api/v1/admin/backup" => staff(give),
    POST "/api/v1/admin/backup/restore" => staff(restore),
];

const FORMAT: &str = "zekktris.instance-backup";
/// The oldest. One more than a file takes, to see whether there are others.
const SERVERS: Query = Query { name: "servers for a backup", sql: "SELECT id FROM guilds WHERE deleted_at IS NULL ORDER BY id LIMIT 1001" };
const MOST: usize = 1000;

// ── Into a file ─────────────────────────────────────────────────────────────

async fn give(cx: &Cx, _: Staff) -> Answer {
    let mut query = cx.query();
    let with_pictures = query.maybe_one_of("includeImages", &["true", "false"]) != Some("false");
    query.done()?;
    // Node would hold all of it.
    cx.stays_ours();
    let mut servers: Vec<i64> = cx.searches.ids(&SERVERS, &[]).await?;
    let truncated = servers.len() > MOST;
    servers.truncate(MOST);
    let now = serde_json::to_string(&Millis::now()).map_err(internal)?;
    let about = format!(r#"{{"backup":{{"format":"{FORMAT}","version":1,"exportedAt":{now},"truncated":{truncated},"includeImages":{with_pictures},"guilds":["#);
    let app = cx.app();
    let read = move |guild| {
        let app = app.clone();
        async move { backup::of(&app, app.searches.connection().await?, guild, with_pictures).await }
    };
    Ok(Reply { made: Some(one_by_one(cx, about, servers, read).await?), ..Reply::default() })
}

/// Each server is read once the one before it is on its way. If one can't be,
/// the answer breaks off: with a server missing nobody would know, until the day
/// they need it.
async fn one_by_one<S, F>(cx: &Cx, about: String, servers: Vec<i64>, read: impl Fn(Id) -> F + Send + 'static) -> Result<Pieces, Refusal>
where
    S: Serialize + Send,
    F: Future<Output = Result<Option<S>, Failed>> + Send,
{
    let (out, mut made) = mpsc::channel(1);
    let id = cx.id().to_owned();
    cx.tasks.run(async move {
        let (mut piece, mut many) = (about.into_bytes(), 0);
        for server in servers {
            match read(Id(server)).await {
                // Deleted meanwhile.
                Ok(None) => continue,
                Ok(Some(server)) => {
                    if many > 0 {
                        piece.push(b',');
                    }
                    serde_json::to_writer(&mut piece, &server).expect("names, texts and numbers");
                }
                Err(why) => return log!(Error, "a backup broke off", requestId = id, err = why.to_string()),
            }
            many += 1;
            if out.send(take(&mut piece)).await.is_err() {
                return; // Nobody wants the rest.
            }
        }
        piece.extend(format!("],\"guildCount\":{many}}}}}").into_bytes());
        for last in [piece, Vec::new()] {
            out.send(last).await.ok();
        }
    });
    // Until then it can still be said that something went wrong.
    let first = made.recv().await.ok_or_else(|| internal("not one server of a backup"))?;
    Ok(Pieces::Made { first: Some(first), others: made })
}

// ── And out of it ───────────────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Restored {
    source_guild_id: String,
    name: String,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    guild_id: Option<Id>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

/// Each server becomes a new one, and belongs to whoever asks. What is there
/// already stays as it is.
async fn restore(cx: &Cx, me: Staff) -> Answer {
    let text = cx.backup().await.map_err(|why| if why.status == 400 { no_json() } else { why })?;
    me.must_still_be_admin(cx).await?;
    // That is much to look through: others would have to wait for this thread.
    let (text, servers) = spawn_blocking(move || servers_in(&text).map(|servers| (text, servers))).await.map_err(internal)??;
    let mut created = Vec::with_capacity(servers.len());
    for server in servers {
        created.push(one_back(cx, me.who, &text[server]).await);
    }
    ok_with("created", &created)
}

fn no_json() -> Refusal {
    bad_request("Request body must be a JSON instance backup")
}

/// Where in the text they stand.
fn servers_in(text: &str) -> Result<Vec<Range<usize>>, Refusal> {
    let whole: &RawValue = serde_json::from_str(text).map_err(|_| no_json())?;
    let [format, version, servers] = json::fields(whole.get(), ["format", "version", "guilds"]).unwrap_or_default();
    if format.and_then(json::string).as_deref() != Some(FORMAT) {
        return Err(bad_request("Unrecognized instance backup file"));
    }
    let version = match version.and_then(|version| Value::parse(version.get())) {
        Some(Value::Number(version)) => print_number(version),
        _ => "?".to_owned(),
    };
    if version != "1" {
        return Err(bad_request(&format!("Unsupported instance backup version {version} (expected 1)")));
    }
    let none = || bad_request("Instance backup is missing its guilds array");
    let list = servers.ok_or_else(none)?.get();
    // Counted before any is kept: each takes many times the two bytes it may have.
    if serde_json::from_str::<Vec<IgnoredAny>>(list).map_err(|_| none())?.len() > MOST {
        return Err(bad_request(&format!("An instance backup holds at most {MOST} servers")));
    }
    let servers: Vec<&RawValue> = serde_json::from_str(list).map_err(|_| none())?;
    let place = |server: &&RawValue| {
        let start = server.get().as_ptr() as usize - text.as_ptr() as usize;
        start..start + server.get().len()
    };
    Ok(servers.iter().map(place).collect())
}

/// Whatever is wrong with this one, the others come back all the same.
async fn one_back(cx: &Cx, me: Id, file: &str) -> Restored {
    let file = Value::parse(file).unwrap_or(Value::Null);
    let source_guild_id = said(&file, &["sourceGuildId"]).unwrap_or("?").to_owned();
    let name = said(&file, &["guild", "name"]).unwrap_or("(unknown)").to_owned();
    let made = match read(file) {
        Some(file) => backup::restore(cx, me, &file, None).await,
        None => Err(bad_request("invalid or wrong-version guild backup")),
    };
    let (guild_id, error) = match made {
        Ok(made) => (Some(made.guild), None),
        Err(why) => {
            if let Some(fault) = why.fault {
                log!(Error, "could not restore a server", requestId = cx.id(), err = fault.why);
            }
            (None, Some(why.message))
        }
    };
    Restored { source_guild_id, name, ok: guild_id.is_some(), guild_id, error }
}

/// The text under these names, each inside the one before it.
fn said<'v>(mut value: &'v Value, names: &[&str]) -> Option<&'v str> {
    for wanted in names {
        let Value::Object(fields) = value else { return None };
        value = fields.iter().find(|(name, _)| name == wanted).map(|(_, value)| value)?;
    }
    if let Value::Text(text) = value { Some(text) } else { None }
}

fn read(file: Value) -> Option<Backup> {
    let mut file = Fields::of(file).ok()?;
    let read = backup::read(&mut file, any_name);
    file.done().ok().map(|()| read)
}

/// Nobody can be asked for a better one here, and a server isn't to be lost for a
/// name that was allowed when it was made.
fn any_name(value: Given, notes: &mut Notes) -> String {
    name_from_file(string(value, notes).as_deref(), 100, "Server")
}

#[cfg(test)]
mod tests {
    use super::*;
    use zk_app::app::App;
    use zk_app::upload::all_of;

    #[tokio::test]
    async fn half_of_it_is_never_taken_for_the_whole() {
        let Some(app) = App::for_tests() else { return };
        let cx = Cx::for_tests(&app, Vec::new(), "");
        let read = |Id(server)| async move {
            match server {
                2 => Ok(None),
                4 => Err(Failed { query: "a try", code: "XX000".into() }),
                _ => Ok(Some(server)),
            }
        };
        let file = async |servers: &[i64]| {
            let pieces = one_by_one(&cx, "{\"guilds\":[".into(), servers.to_vec(), read).await.ok()?;
            Some(all_of(pieces, 1000).await.ok().map(|file| String::from_utf8(file.into()).unwrap()))
        };
        for (servers, whole) in [(&[1, 2, 3][..], "[1,3],\"guildCount\":2"), (&[2], "[],\"guildCount\":0"), (&[], "[],\"guildCount\":0")] {
            assert_eq!(file(servers).await, Some(Some(format!("{{\"guilds\":{whole}}}}}"))));
        }
        // The answer is on its way already, or it isn't.
        assert_eq!(file(&[1, 4, 3]).await, Some(None));
        assert_eq!(file(&[2, 4, 1]).await, None);
    }
}
