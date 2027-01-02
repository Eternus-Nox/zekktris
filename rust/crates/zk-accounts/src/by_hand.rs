//! What whoever runs a server does to accounts from its own shell: `zk-server
//! create-admin` and `zk-server reencrypt-fields` (apps/api/src/admin/createAdmin.ts,
//! apps/api/scripts/reencrypt-fields.ts). They could change the database by hand
//! as well, so they are believed. An error is a sentence for them.

use crate::badges::CATALOG;
use crate::names::{display_name, username};
use crate::passwords;
use crate::rules::{fitting, mail, new_password};
use crate::sealed::Keys;
use zk_app::ids::Ids;
use zk_core::db::{Db, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

// ── An admin ────────────────────────────────────────────────────────────────

/// Who is to be one.
#[derive(Clone, Default)]
pub struct Wish {
    pub address: String,
    /// Only for an account that isn't there yet.
    pub password: String,
    /// Otherwise it is made from the address.
    pub username: Option<String>,
    pub display_name: Option<String>,
    /// Nobody who has signed up with that address already: on a new server
    /// that can be anyone.
    pub only_a_new_one: bool,
    /// Also somebody who hasn't shown that the address is theirs.
    pub unconfirmed_too: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Made {
    /// install.sh looks at how it begins: after `Created admin account` the
    /// password is the one that was given.
    pub said: String,
    pub is_banned: bool,
}

row! {
    pub(crate) struct They {
        pub id: Id,
        username: String,
        is_admin: bool,
        is_bot: bool,
        pub is_confirmed: bool,
        pub is_banned: bool,
    }
}

pub(crate) const WHOSE: Query = Query {
    name: "whose address is this",
    sql: "
SELECT id, username, is_admin, is_bot, email_verified AS is_confirmed, banned_at IS NOT NULL AS is_banned
FROM users WHERE email = $1 AND deleted_at IS NULL",
};
/// Only if all that was looked at is still so.
const PROMOTE: Query = Query {
    name: "make somebody an admin",
    sql: "
UPDATE users SET is_admin = true, email_verified = true, email_proven_at = $4, updated_at = $4
WHERE id = $1 AND email = $2 AND (email_verified OR $3) AND deleted_at IS NULL RETURNING 1",
};
/// How old they are can't be asked here. The app does that later, once.
const CREATE: Query = Query {
    name: "create an admin",
    sql: "
INSERT INTO users (id, email, username, display_name, password_hash, is_admin, email_verified, email_proven_at, dob_locked, achievements_seeded, achievements_catalog)
VALUES ($1, $2, $3, $4, $5, true, true, $6, false, true, $7)",
};
const IS_TAKEN: Query = Query { name: "is an address taken", sql: "SELECT 1 FROM users WHERE email = $1" };

pub async fn has_admin(db: &Db) -> Result<bool, String> {
    const HAS_ADMIN: Query = Query { name: "is there an admin", sql: "SELECT 1 FROM users WHERE is_admin AND deleted_at IS NULL LIMIT 1" };
    db.any(&HAS_ADMIN, []).await.map_err(told)
}

fn told(why: Failed) -> String {
    format!("The database did not do that: {why}")
}

pub async fn make_admin(db: &Db, wish: &Wish) -> Result<Made, String> {
    let address = fitting(mail, &wish.address).map_err(|why| format!("Email: {why}"))?;
    let they: Option<They> = db.one(&WHOSE, [(&address, Type::TEXT)]).await.map_err(told)?;
    match they {
        Some(they) => promote(db, &address, they, wish).await,
        None => create(db, &address, wish).await,
    }
}

/// Their password stays as it is.
async fn promote(db: &Db, address: &str, they: They, wish: &Wish) -> Result<Made, String> {
    let They { id, username, is_admin, is_bot, is_confirmed, is_banned } = they;
    if is_bot {
        return Err("That email belongs to a bot account.".into());
    }
    if wish.only_a_new_one {
        return Err(format!(
            "An account with {address} already exists (username {username}), so it was NOT made admin: on a new server it may have been \
             registered by someone else. If it is yours, run create-admin again without --create-only (./install.sh --admin-email {address}); \
             if not, use another email and remove that account from the admin panel."
        ));
    }
    if !is_confirmed && !wish.unconfirmed_too {
        return Err(format!(
            "An account with {address} exists (username {username}) but has not verified its address, so anyone could have registered it. \
             If it is yours, open its verification link first, or run create-admin with --promote-unverified."
        ));
    }
    // They have named the address themselves, so it counts as shown, too.
    let with = [(&id as _, Type::INT8), (&address as _, Type::TEXT), (&wish.unconfirmed_too as _, Type::BOOL), (&Millis::now() as _, Type::TIMESTAMPTZ)];
    if !db.any(&PROMOTE, with).await.map_err(told)? {
        return Err(format!("The account with {address} has just been changed. Run it again."));
    }
    let said = if is_admin {
        format!("{address} (username {username}) is already an admin.")
    } else {
        format!("Made the existing account {address} (username {username}) an admin; its password is unchanged.")
    };
    Ok(Made { said, is_banned })
}

/// So many names are tried.
const NAMES: usize = 50;
const LONGEST_NAME: usize = 32;

async fn create(db: &Db, address: &str, wish: &Wish) -> Result<Made, String> {
    if wish.password.is_empty() {
        return Err("A password is required to create the account.".into());
    }
    let password = fitting(new_password, &wish.password).map_err(|why| format!("Password: {why}"))?;
    let chosen = wish.username.as_ref().map(|name| fitting(username, name).map_err(|why| format!("Username: {why}"))).transpose()?;
    let hash = passwords::hash(&password).await;
    let names = match &chosen {
        Some(name) => vec![name.clone()],
        None => names_from(address).collect(),
    };
    for name in names {
        let shown = fitting(display_name, wish.display_name.as_ref().unwrap_or(&name)).map_err(|why| format!("Display name: {why}"))?;
        let account = [
            (&Ids::unleased().next() as _, Type::INT8),
            (&address as _, Type::TEXT),
            (&name as _, Type::TEXT),
            (&shown as _, Type::TEXT),
            (&hash as _, Type::TEXT),
            (&Millis::now() as _, Type::TIMESTAMPTZ),
            (&CATALOG as _, Type::INT4),
        ];
        match db.run(&CREATE, account).await {
            Ok(()) => return Ok(Made { said: format!("Created admin account {address} (username {name})."), is_banned: false }),
            Err(why) if why.is_taken() => {}
            Err(why) => return Err(told(why)),
        }
        // Of an account that is there we would know.
        if db.any(&IS_TAKEN, [(&address, Type::TEXT)]).await.map_err(told)? {
            return Err("That email belongs to a deleted account; use another one.".into());
        }
    }
    Err(if chosen.is_some() { "That username is already taken." } else { "Could not find a free username; pass one explicitly." }.into())
}

/// What is in front of the @, as far as a username can have it. Then the same
/// with a 2 behind it, and so on.
fn names_from(address: &str) -> impl Iterator<Item = String> {
    let allowed = |c: char| if matches!(c, 'a'..='z' | '0'..='9' | '_' | '.') { c } else { '_' };
    let name: String = address.chars().take_while(|c| *c != '@').take(LONGEST_NAME).map(allowed).collect();
    let name = if name.len() < 2 { "admin".to_owned() } else { name };
    (1..=NAMES).map(move |n| {
        let more = if n == 1 { String::new() } else { n.to_string() };
        name.chars().take(LONGEST_NAME - more.len()).chain(more.chars()).collect()
    })
}

// ── A new key ───────────────────────────────────────────────────────────────

/// What is sealed, and how it is put back if nobody has changed it meanwhile.
struct Kept {
    /// How an error calls it.
    what: &'static str,
    all: Query,
    put_back: Query,
}

macro_rules! kept {
    ($what:literal, $value:literal of $whose:literal in $table:literal) => {
        kept!($what, $value of $whose in $table, "<> ''")
    };
    ($what:literal, $value:literal of $whose:literal in $table:literal, $which:literal) => {
        Kept {
            what: $what,
            all: Query {
                name: concat!("all of ", $table, ".", $value, " ", $which),
                sql: concat!("SELECT ", $whose, " AS whose, ", $value, " AS value FROM ", $table, " WHERE ", $value, " ", $which, " ORDER BY 1, 2"),
            },
            put_back: Query {
                name: concat!("seal ", $table, ".", $value),
                sql: concat!("UPDATE ", $table, " SET ", $value, " = $3 WHERE ", $whose, " = $1 AND ", $value, " = $2 RETURNING 1"),
            },
        }
    };
}

const SECOND_FACTORS: Kept = kept!("", "totp_secret" of "id" in "users");
const OF_BOTS: Kept = kept!("", "bot_event_secret" of "id" in "users");
const CODES: Kept = kept!("a recovery code: ", "code_hash" of "user_id" in "user_recovery_codes");
const OPEN_CODES: Kept = kept!("a recovery code: ", "code_hash" of "user_id" in "user_recovery_codes", "NOT LIKE 'enc:%'");

row! {
    struct Sealed {
        whose: Id,
        value: String,
    }
}

/// What became of one kind.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Again {
    pub of_all: usize,
    pub sealed: usize,
    /// Whose it is, and why it stayed as it was.
    pub lost: Vec<String>,
}

/// Seals everything that isn't sealed with the key of now: the secrets of second
/// factors, those of bots, and recovery codes. As often as one likes.
pub async fn seal_again(db: &Db, keys: &Keys) -> Result<[Again; 3], String> {
    Ok([again(db, keys, &SECOND_FACTORS).await?, again(db, keys, &OF_BOTS).await?, again(db, keys, &CODES).await?])
}

/// At each start: the recovery codes from before they were sealed at all, or before
/// this server had a key. After the first time there are none. Says how many.
pub async fn seal_open_codes(db: &Db, keys: &Keys) -> Result<usize, String> {
    Ok(if keys.is_on() { again(db, keys, &OPEN_CODES).await?.sealed } else { 0 })
}

async fn again(db: &Db, keys: &Keys, kept: &Kept) -> Result<Again, String> {
    let db = db.connection().await.map_err(told)?;
    let all: Vec<Sealed> = db.all_long(&kept.all, []).await.map_err(told)?;
    let mut done = Again { of_all: all.len(), ..Again::default() };
    for Sealed { whose, value } in all {
        match keys.again(&value) {
            Ok(None) => {}
            Ok(Some(sealed)) => {
                let with = [(&whose as _, Type::INT8), (&value as _, Type::TEXT), (&sealed as _, Type::TEXT)];
                done.sealed += usize::from(db.any(&kept.put_back, with).await.map_err(told)?);
            }
            Err(why) => done.lost.push(format!("user {}: {}{why}", whose.0, kept.what)),
        }
    }
    Ok(done)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::somebody::{gone, somebody};
    use zk_app::scene::Scene;
    use zk_core::db::for_tests;

    /// A database with these tables, in which nobody is yet.
    async fn empty(tables: &[&'static str]) -> Option<Db> {
        let db = Db::start(&for_tests()?, 1);
        for sql in tables {
            db.run(&Query { name: "test", sql }, []).await.unwrap();
        }
        Some(db)
    }

    const PEOPLE: &str = "CREATE TEMP TABLE users (LIKE public.users INCLUDING ALL)";

    async fn run(db: &Db, sql: &'static str) {
        db.run(&Query { name: "test", sql }, []).await.unwrap();
    }

    #[tokio::test]
    async fn makes_an_admin_of_a_new_account() {
        let Some(db) = empty(&[PEOPLE]).await else { return };
        assert_eq!(has_admin(&db).await, Ok(false));
        let wish = |address: &str, password: &str| Wish { address: address.into(), password: password.into(), ..Wish::default() };
        for (wish, why) in [
            (wish("nobody", "correct horse"), "Email: Must be a valid email address"),
            (wish("sam@example.test", ""), "A password is required to create the account."),
            (wish("sam@example.test", "horse"), "Password: Password must be at least 8 characters"),
            (Wish { username: Some("Sam!".into()), ..wish("sam@example.test", "correct horse") }, "Username: "),
            (Wish { display_name: Some(" ".into()), ..wish("sam@example.test", "correct horse") }, "Display name: "),
        ] {
            let said = make_admin(&db, &wish).await.unwrap_err();
            assert!(said.starts_with(why), "{said}");
        }
        assert_eq!(has_admin(&db).await, Ok(false));
        for (address, name) in [(" Sam.O+x@Example.test", "sam.o_x"), ("sam.o_x@example.test", "sam.o_x2"), ("s@example.test", "admin"), ("a@example.test", "admin2")] {
            let made = make_admin(&db, &wish(address, "correct horse")).await.unwrap();
            let address = address.trim().to_lowercase();
            assert_eq!(made, Made { said: format!("Created admin account {address} (username {name})."), is_banned: false });
        }
        const AS_IT_SHOULD_BE: Query = Query {
            name: "test",
            sql: "
SELECT 1 FROM users WHERE username = 'sam.o_x' AND display_name = 'Sam.o_x' AND is_admin AND email_verified AND email_proven_at IS NOT NULL
  AND date_of_birth IS NULL AND NOT dob_locked AND achievements_seeded AND achievements_catalog = $1",
        };
        assert!(db.any(&AS_IT_SHOULD_BE, [(&CATALOG, Type::INT4)]).await.unwrap());
        assert_eq!(has_admin(&db).await, Ok(true));
        // One that somebody has chosen gets no number.
        let chosen = Wish { username: Some("sam.o_x".into()), display_name: Some("Sam".into()), ..wish("sam@example.test", "correct horse") };
        assert_eq!(make_admin(&db, &chosen).await, Err("That username is already taken.".into()));
        run(&db, "UPDATE users SET deleted_at = now()").await;
        assert_eq!(has_admin(&db).await, Ok(false));
        assert_eq!(make_admin(&db, &wish("s@example.test", "correct horse")).await, Err("That email belongs to a deleted account; use another one.".into()));
    }

    #[tokio::test]
    async fn makes_one_of_somebody_only_if_the_address_is_theirs() {
        let Some(db) = empty(&[PEOPLE, somebody!(7231)]).await else { return };
        let wish = Wish { address: "7231@example.test".into(), ..Wish::default() };
        for (wish, why) in [(&Wish { only_a_new_one: true, ..wish.clone() }, "so it was NOT made admin"), (&wish, "has not verified its address")] {
            assert!(make_admin(&db, wish).await.unwrap_err().contains(why), "{why}");
        }
        run(&db, "UPDATE users SET is_bot = true").await;
        assert_eq!(make_admin(&db, &Wish { unconfirmed_too: true, ..wish.clone() }).await, Err("That email belongs to a bot account.".into()));
        assert_eq!(has_admin(&db).await, Ok(false));
        run(&db, "UPDATE users SET is_bot = false").await;
        let said = "Made the existing account 7231@example.test (username u7231) an admin; its password is unchanged.";
        assert_eq!(make_admin(&db, &Wish { unconfirmed_too: true, ..wish.clone() }).await, Ok(Made { said: said.into(), is_banned: false }));
        // Now the address is confirmed.
        run(&db, "UPDATE users SET banned_at = now()").await;
        let said = "7231@example.test (username u7231) is already an admin.";
        assert_eq!(make_admin(&db, &wish).await, Ok(Made { said: said.into(), is_banned: true }));
    }

    #[tokio::test]
    async fn whoever_leaves_the_address_at_that_moment_is_no_admin() {
        const THERE: [&str; 2] = [somebody!(7232), "UPDATE users SET email_verified = true WHERE id = 7232"];
        let Some(scene) = Scene::with(&[gone!(7232)], &THERE).await else { return };
        let db = &scene.app.db;
        let wish = Wish { address: "7232@example.test".into(), ..Wish::default() };
        for theirs in ["UPDATE users SET email = 'new7232@example.test' WHERE id = 7232", "UPDATE users SET email = '7232@example.test', email_verified = false WHERE id = 7232"] {
            run(db, "UPDATE users SET email = '7232@example.test', email_verified = true WHERE id = 7232").await;
            let told = scene.meanwhile(&[theirs], make_admin(db, &wish)).await;
            assert_eq!(told, Err("The account with 7232@example.test has just been changed. Run it again.".into()));
        }
        assert!(!db.any(&Query { name: "test", sql: "SELECT 1 FROM users WHERE id = 7232 AND is_admin" }, []).await.unwrap());
        scene.ends().await;
    }

    #[test]
    fn names_keep_within_what_is_allowed() {
        let all: Vec<String> = names_from("a-long.name+that_goes_on_and_on.and.on@example.test").collect();
        assert_eq!((all.len(), all[0].as_str(), all[1].as_str()), (50, "a_long.name_that_goes_on_and_on.", "a_long.name_that_goes_on_and_on2"));
        assert_eq!(all[9], "a_long.name_that_goes_on_and_o10");
        assert!(all.iter().all(|name| fitting(username, name).is_ok()));
    }

    #[tokio::test]
    async fn a_second_factor_set_up_anew_at_that_moment_stays() {
        const THEIRS: Kept = kept!("", "totp_secret" of "id" in "users", "<> '' AND id = 7234");
        const THERE: [&str; 2] = [somebody!(7234), "UPDATE users SET totp_secret = 'before' WHERE id = 7234"];
        let Some(scene) = Scene::with(&[gone!(7234)], &THERE).await else { return };
        let db = &scene.app.db;
        let keys = Keys::read(&mut zk_core::settings::Settings::new(|name| (name == "FIELD_ENCRYPTION_KEY").then(|| "aa".repeat(32))));
        let done = scene.meanwhile(&["UPDATE users SET totp_secret = 'after' WHERE id = 7234"], again(db, &keys, &THEIRS)).await;
        assert_eq!(done, Ok(Again { of_all: 1, ..Again::default() }));
        assert!(db.any(&Query { name: "test", sql: "SELECT 1 FROM users WHERE id = 7234 AND totp_secret = 'after'" }, []).await.unwrap());
        scene.ends().await;
    }

    #[tokio::test]
    async fn seals_what_is_under_an_old_key_or_under_none() {
        const CODES: &str = "CREATE TEMP TABLE user_recovery_codes (LIKE public.user_recovery_codes INCLUDING DEFAULTS)";
        let Some(db) = empty(&[PEOPLE, CODES, somebody!(1), somebody!(2), somebody!(3), somebody!(4)]).await else { return };
        let keys = |now: &str, before: &str| {
            let (now, before) = (now.repeat(32), before.repeat(32));
            Keys::read(&mut zk_core::settings::Settings::new(|name| Some(if name == "FIELD_ENCRYPTION_KEY" { now.clone() } else { before.clone() })))
        };
        let (of_now, old, lost) = (keys("aa", "bb"), keys("bb", ""), keys("cc", ""));
        for (id, kept) in [(1, old.seal("one")), (2, "two".into()), (3, of_now.seal("three")), (4, lost.seal("four"))] {
            const SET: Query = Query { name: "test", sql: "UPDATE users SET totp_secret = CASE WHEN id < 2 THEN $2 ELSE '' END, bot_event_secret = CASE WHEN id > 1 THEN $2 END WHERE id = $1" };
            db.run(&SET, [(&Id(id), Type::INT8), (&kept, Type::TEXT)]).await.unwrap();
            const ADD: Query = Query { name: "test", sql: "INSERT INTO user_recovery_codes (user_id, code_hash) VALUES ($1, $2)" };
            db.run(&ADD, [(&Id(id), Type::INT8), (&kept, Type::TEXT)]).await.unwrap();
        }
        // Without a key there is nothing to seal them with.
        assert_eq!(seal_open_codes(&db, &keys("", "")).await, Ok(0));
        let why = "it was sealed with a key that this server no longer has";
        let (lost, lost_code) = (vec![format!("user 4: {why}")], vec![format!("user 4: a recovery code: {why}")]);
        let done = [
            Again { of_all: 1, sealed: 1, lost: vec![] },
            Again { of_all: 3, sealed: 1, lost: lost.clone() },
            Again { of_all: 4, sealed: 2, lost: lost_code.clone() },
        ];
        assert_eq!(seal_again(&db, &of_now).await, Ok(done));
        // All of it opens without the old one now, and the next time there is
        // nothing left to do.
        const ALL: Query = Query { name: "test", sql: "
SELECT id AS whose, coalesce(nullif(totp_secret, ''), bot_event_secret) AS value FROM users WHERE id < 4
UNION ALL SELECT user_id, code_hash FROM user_recovery_codes WHERE user_id < 4 ORDER BY 1" };
        let kept: Vec<Sealed> = db.all(&ALL, []).await.unwrap();
        let opened: Vec<_> = kept.iter().map(|one| keys("aa", "").open(&one.value).unwrap()).collect();
        assert_eq!(opened, ["one", "one", "two", "two", "three", "three"]);
        let again = seal_again(&db, &of_now).await.unwrap();
        assert!(again.iter().all(|one| one.sealed == 0) && again[1].lost == lost && again[2].lost == lost_code);

        // At the start only those that are open, and never what an old key has sealed.
        run(&db, "UPDATE user_recovery_codes SET code_hash = CASE user_id WHEN 1 THEN 'open' ELSE code_hash END").await;
        assert_eq!((seal_open_codes(&db, &old).await, seal_open_codes(&db, &old).await), (Ok(1), Ok(0)));
        const FIRST: Query = Query { name: "test", sql: "SELECT user_id AS whose, code_hash AS value FROM user_recovery_codes WHERE user_id = 1" };
        assert_eq!(old.open(&db.one::<Sealed, 0>(&FIRST, []).await.unwrap().unwrap().value).as_deref(), Some("open"));
    }
}
