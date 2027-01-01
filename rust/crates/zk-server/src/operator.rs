//! What whoever runs the server can have it do, in its container: `zk-server
//! create-admin --email …` and the like (ops/zekktris.sh, apps/api/scripts).

use crate::checks;
use std::collections::HashMap;
use std::io::IsTerminal as _;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt as _, AsyncReadExt as _, BufReader, Stdin, stdin};
use tokio::signal::ctrl_c;
use tokio::time::timeout;
use zk_accounts::by_hand::{self, Wish};
use zk_admin::voice_health;
use zk_app::config::{AppConfig, Config};
use zk_app::push::new_keys;
use zk_core::db::Db;
use zk_core::migrations;

/// The exit code, or what went wrong.
type Done = Result<i32, String>;

/// A new pair of keys for notifications in browsers. Nothing has to be set up
/// for that yet.
pub fn vapid_keys() {
    let [public, private] = new_keys();
    println!("VAPID_PUBLIC_KEY={public}\nVAPID_PRIVATE_KEY={private}");
}

pub async fn run(command: &str, words: &[String], config: Config) -> i32 {
    let done = match command {
        "check" => check(words, &config).await,
        _ => match config.app {
            Some(app) => with_app(command, words, app).await,
            None => Err("Nothing is set up.".into()),
        },
    };
    done.unwrap_or_else(|why| {
        eprintln!("{why}");
        1
    })
}

async fn with_app(command: &str, words: &[String], app: AppConfig) -> Done {
    match command {
        "create-admin" => create_admin(words, app).await,
        "migrate" => migrate(words, app).await,
        "reencrypt-fields" => reencrypt_fields(words, app).await,
        "voice-health" => voice_health(words, app).await,
        _ => Err("That isn't a command. There are: check, create-admin, job <name>, migrate, reencrypt-fields, vapid-keys, voice-health.".into()),
    }
}

/// `--name value` or `--name=value` for the first ones, and `--name` alone for
/// the others.
fn options<'a>(words: &'a [String], with_value: &[&str], alone: &[&str]) -> Result<HashMap<&'a str, &'a str>, String> {
    let mut found = HashMap::new();
    let mut words = words.iter().map(String::as_str);
    while let Some(word) = words.next() {
        let (name, value) = word.split_once('=').map_or((word, None), |(name, value)| (name, Some(value)));
        let value = if with_value.contains(&name) {
            value.or_else(|| words.next().filter(|next| !next.starts_with("--"))).ok_or_else(|| format!("{name} needs a value."))?
        } else if alone.contains(&word) {
            ""
        } else {
            let all = [with_value, alone].concat();
            return Err(format!("There is no option {word}. There are: {}", if all.is_empty() { "none".into() } else { all.join(", ") }));
        };
        found.insert(name, value);
    }
    Ok(found)
}

async fn check(words: &[String], config: &Config) -> Done {
    let only_settings = options(words, &[], &["--settings"])?.contains_key("--settings");
    Ok(i32::from(!checks::pass(config, only_settings).await))
}

async fn migrate(words: &[String], app: AppConfig) -> Done {
    options(words, &[], &[])?;
    let begun = Instant::now();
    let migrations::Done { all, new } = migrations::run(&app.database, &app.migrations).await.map_err(|why| format!("✗ Migration failed: {why}"))?;
    println!("✓ Migrations applied in {} ms: {new} new, {all} in all", begun.elapsed().as_millis());
    Ok(0)
}

// ── An admin ────────────────────────────────────────────────────────────────

/// `--check` answers with the exit code as well: 3 if there is none.
async fn create_admin(words: &[String], app: AppConfig) -> Done {
    let options = options(words, &["--email", "--username", "--display-name"], &["--create-only", "--promote-unverified", "--check"])?;
    let db = Db::start(&app.database, 1);
    if options.contains_key("--check") {
        let has_one = by_hand::has_admin(&db).await?;
        println!("{}", if has_one { "This server has an admin." } else { "This server has no admin yet." });
        return Ok(if has_one { 0 } else { 3 });
    }
    let own = |name: &str| options.get(name).map(|value| (*value).to_owned());
    let wish = Wish {
        address: own("--email").filter(|address| !address.is_empty()).ok_or("--email is required.")?,
        password: password().await?,
        username: own("--username"),
        display_name: own("--display-name"),
        only_a_new_one: options.contains_key("--create-only"),
        unconfirmed_too: options.contains_key("--promote-unverified"),
    };
    let made = by_hand::make_admin(&db, &wish).await?;
    println!("{}", made.said);
    if made.is_banned {
        eprintln!("Note: this account is banned and cannot sign in until it is unbanned.");
    }
    Ok(0)
}

/// Never as one of the words: those end up in the shell's history, and everybody
/// on the machine can see them. It is the first line of what is piped in, or
/// typed.
async fn password() -> Result<String, String> {
    let mut input = BufReader::new(stdin());
    if !std::io::stdin().is_terminal() {
        let mut all = Vec::new();
        input.read_to_end(&mut all).await.map_err(|why| why.to_string())?;
        return Ok(first_line(&String::from_utf8_lossy(&all)));
    }
    let _hidden = Hidden::new()?;
    let first = typed("Password for the new account (leave empty if it exists): ", &mut input).await?;
    if !first.is_empty() && typed("Repeat the password: ", &mut input).await? != first {
        return Err("The passwords did not match.".into());
    }
    Ok(first)
}

fn first_line(text: &str) -> String {
    let line = text.split('\n').next().unwrap_or_default();
    line.strip_suffix('\r').unwrap_or(line).to_owned()
}

async fn typed(question: &str, input: &mut BufReader<Stdin>) -> Result<String, String> {
    eprint!("{question}");
    let mut line = Vec::new();
    let read = tokio::select! {
        read = input.read_until(b'\n', &mut line) => read.map(|_| ()).map_err(|why| why.to_string()),
        _ = ctrl_c() => Err("Cancelled.".into()),
    };
    eprintln!();
    read.map(|()| first_line(&String::from_utf8_lossy(&line)))
}

/// While this is there, the terminal doesn't show what is typed.
struct Hidden;

impl Hidden {
    fn new() -> Result<Hidden, String> {
        if Hidden::tell("-echo") { Ok(Hidden) } else { Err("The terminal would show the password. Pipe it in instead.".into()) }
    }

    /// The program for it: in here it would take code that can go wrong badly.
    fn tell(what: &str) -> bool {
        Command::new("stty").arg(what).stdin(Stdio::inherit()).status().is_ok_and(|ended| ended.success())
    }
}

impl Drop for Hidden {
    fn drop(&mut self) {
        Hidden::tell("echo");
    }
}

// ── Secrets and voice ───────────────────────────────────────────────────────

async fn reencrypt_fields(words: &[String], app: AppConfig) -> Done {
    options(words, &[], &[])?;
    if !app.sealed.is_on() {
        return Err("FIELD_ENCRYPTION_KEY is not set — nothing to re-encrypt. Set the primary key first.".into());
    }
    let [factors, bots, codes] = by_hand::seal_again(&Db::start(&app.database, 1), &app.sealed).await?;
    let lost = [&factors.lost[..], &bots.lost, &codes.lost].concat();
    println!(
        "re-encrypt complete: scanned {} user(s), updated {} (totp {}, bot {}), recovery codes {}, failed {}.",
        factors.of_all + bots.of_all,
        factors.sealed + bots.sealed,
        factors.sealed,
        bots.sealed,
        codes.sealed,
        lost.len()
    );
    if lost.is_empty() {
        return Ok(0);
    }
    Err(format!("  {}\nSome rows could not be decrypted with any configured key. Add the original key to FIELD_ENCRYPTION_KEYS_OLD and re-run.", lost.join("\n  ")))
}

/// Whatever hangs.
const LONGEST: Duration = Duration::from_secs(8);

async fn voice_health(words: &[String], app: AppConfig) -> Done {
    options(words, &[], &[])?;
    match timeout(LONGEST, voice_health::look(app)).await {
        Ok(line) => {
            println!("{line}");
            Ok(0)
        }
        // It doesn't say `sfu`, so nothing is LiveKit's fault.
        Err(_) => {
            println!("{{\"probe\":\"gave-up\",\"afterMs\":{}}}", LONGEST.as_millis());
            Ok(2)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_options_the_way_people_write_them() {
        let read = |words: &[&str]| {
            let words: Vec<String> = words.iter().map(|word| (*word).to_owned()).collect();
            let found = options(&words, &["--email", "--name"], &["--check"])?;
            let mut found: Vec<_> = found.into_iter().map(|(name, value)| format!("{name} {value}")).collect();
            found.sort();
            Ok::<_, String>(found)
        };
        assert_eq!(read(&["--email", "a@b.c", "--check", "--name=x=y"]), Ok(vec!["--check ".into(), "--email a@b.c".into(), "--name x=y".into()]));
        assert_eq!(read(&["--email=", "--email", "-x"]), Ok(vec!["--email -x".into()]));
        for (words, why) in [
            (&["--email"][..], "--email needs a value."),
            (&["--email", "--check"], "--email needs a value."),
            (&["--chek"], "There is no option --chek. There are: --email, --name, --check"),
            (&["--check=1"], "There is no option --check=1. There are: --email, --name, --check"),
            (&["a@b.c"], "There is no option a@b.c. There are: --email, --name, --check"),
        ] {
            assert_eq!(read(words), Err(why.into()));
        }
        assert_eq!(options(&["--now".into()], &[], &[]), Err("There is no option --now. There are: none".into()));
    }

    #[test]
    fn takes_the_first_line() {
        for (text, line) in [("a b \r\nmore", "a b "), ("a\r\r\n", "a\r"), ("a", "a"), ("", ""), ("\na", "")] {
            assert_eq!(first_line(text), line, "{text:?}");
        }
    }
}
