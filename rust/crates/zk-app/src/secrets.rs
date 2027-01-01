//! Settings that have to be secret and aren't: too short, one for two purposes,
//! left as they are in .env.example, or published together with this code. Who
//! knows them can sign in as anybody, or listen to any call. So nothing starts
//! with them (apps/api/src/env.ts and startup-checks.ts).

use aws_lc_rs::constant_time::verify_slices_are_equal;
use zk_core::db;
use zk_core::settings::Settings;

/// By which voice is known to LiveKit: an earlier version came with these. The
/// secret of the second isn't here, of all places.
const PUBLISHED_KEYS: [&str; 2] = ["devkey", "APIAMD7Sj5psuK4"];
const PUBLISHED_SECRET: &str = "devsecret-do-not-use-in-production-32chars";

/// Whether somebody has the right one. Takes as long for two that differ in the first
/// character as for two that differ in the last one.
pub fn same(a: &str, b: &str) -> bool {
    verify_slices_are_equal(a.as_bytes(), b.as_bytes()).is_ok()
}

/// What is wrong goes to the other problems.
pub fn check(s: &mut Settings<impl Fn(&str) -> Option<String>>, database: Option<&db::Config>) {
    let [access, refresh, fields, metrics] = ["JWT_SECRET", "JWT_REFRESH_SECRET", "FIELD_ENCRYPTION_KEY", "METRICS_TOKEN"].map(|name| s.text(name));
    for (name, secret, least) in [("JWT_SECRET", &access, 32), ("JWT_REFRESH_SECRET", &refresh, 32), ("METRICS_TOKEN", &metrics, 16)] {
        if secret.as_ref().is_some_and(|secret| secret.chars().count() < least) {
            s.problems.push(format!("{name}: must be at least {least} characters"));
        }
    }
    if access.is_some() && access == refresh {
        s.problems.push("JWT_SECRET and JWT_REFRESH_SECRET must differ".into());
    }
    if fields.is_some() && [access, refresh].contains(&fields) {
        s.problems.push("FIELD_ENCRYPTION_KEY must differ from the JWT secrets".into());
    }
    let placeholders = placeholders(s, database);
    s.problems.extend(placeholders);
    let voice = voice(s);
    s.problems.extend(voice);
}

fn voice(s: &Settings<impl Fn(&str) -> Option<String>>) -> Option<String> {
    let problem = match (s.text("LIVEKIT_API_KEY"), s.text("LIVEKIT_API_SECRET")) {
        (None, None) => return None,
        (Some(key), Some(secret)) if !PUBLISHED_KEYS.contains(&key.as_str()) && secret != PUBLISHED_SECRET => return None,
        (Some(_), Some(_)) => {
            "LIVEKIT_API_KEY and LIVEKIT_API_SECRET are values that were published with this code: with them
    anyone can join any call on this server. Make new ones and restart:
        LIVEKIT_API_KEY=lk_$(openssl rand -hex 8)
        LIVEKIT_API_SECRET=$(openssl rand -hex 32)"
        }
        _ => "LIVEKIT_API_KEY and LIVEKIT_API_SECRET must be set together: both, or neither, and then there are no calls",
    };
    Some(problem.into())
}

/// A test run is no server, and its database may well have that password.
fn placeholders(s: &Settings<impl Fn(&str) -> Option<String>>, database: Option<&db::Config>) -> Option<String> {
    if s.text("NODE_ENV").as_deref() == Some("test") {
        return None;
    }
    let for_tokens: Vec<&str> = ["JWT_SECRET", "JWT_REFRESH_SECRET"].into_iter().filter(|name| s.text(name).is_some_and(|text| is_placeholder(&text))).collect();
    let for_tokens = Some(for_tokens.join(" and ")).filter(|names| !names.is_empty());
    let password = database.and_then(db::Config::get_password).is_some_and(|password| is_placeholder(&String::from_utf8_lossy(password)));
    let mut all = for_tokens.iter().map(String::as_str).chain(password.then_some("DB_PASSWORD"));
    let mut problem = format!("{} still hold placeholder values (see .env.example).", [all.next()?].into_iter().chain(all).collect::<Vec<_>>().join(" and "));
    if let Some(names) = &for_tokens {
        problem += &format!(
            "
    {names}: the placeholder is public, so anyone could sign in as any user on this
    server, admins included. Give each its own random value in .env (they must differ):
        openssl rand -hex 32
    Everyone will have to sign in again afterwards."
        );
    }
    if password {
        let user = database.and_then(db::Config::get_user).unwrap_or("commune");
        problem += &format!(
            "
    DB_PASSWORD (the password in DATABASE_URL): set a new one in .env,
        openssl rand -hex 24
    and in Postgres too, which keeps the password it was created with. With the bundled database:
        docker compose exec db psql -U {user} -d postgres -c \"ALTER USER {user} PASSWORD '<new password>'\""
        );
    }
    Some(problem + "\n    Then restart.")
}

/// As .env.example writes them: `replace-with-…`, `change-me-…`. But not
/// "exchangemeeting": no other letter touches the words.
fn is_placeholder(text: &str) -> bool {
    let text = text.to_ascii_lowercase();
    let is_letter = |c: char| c.is_ascii_lowercase();
    ["-", "_", " ", ""].iter().flat_map(|gap| [format!("replace{gap}with"), format!("change{gap}me")]).any(|phrase| {
        text.match_indices(&phrase).any(|(at, _)| !text[..at].ends_with(is_letter) && !text[at + phrase.len()..].starts_with(is_letter))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const ONE: &str = "0011223344556677889900112233445566778899";
    const OTHER: &str = "ffeeddccbbaa99887766554433221100ffeeddcc";

    /// With `settings` in place of good ones.
    fn problems(settings: &[(&str, &str)], database: &str) -> Vec<String> {
        let good = [("JWT_SECRET", ONE), ("JWT_REFRESH_SECRET", OTHER)];
        let mut s = Settings::new(|name| settings.iter().chain(&good).find(|(n, _)| *n == name).map(|(_, text)| (*text).to_owned()));
        check(&mut s, Some(&db::address(database, "").unwrap()));
        s.problems
    }

    const DATABASE: &str = "postgres://sam:0a1b2c3d@db/zekktris";

    #[test]
    fn what_is_secret_passes() {
        assert_eq!(problems(&[], DATABASE), [""; 0]);
        let more = [("FIELD_ENCRYPTION_KEY", "ab"), ("LIVEKIT_API_KEY", "lk_1"), ("LIVEKIT_API_SECRET", "devsecret")];
        assert_eq!(problems(&more, "postgres://db/zekktris"), [""; 0]);
    }

    #[test]
    fn what_isnt_is_named() {
        let (longest, same) = (&ONE[..31], "JWT_SECRET and JWT_REFRESH_SECRET must differ");
        for (settings, problem) in [
            (&[("JWT_SECRET", longest)][..], "JWT_SECRET: must be at least 32 characters"),
            (&[("JWT_REFRESH_SECRET", longest)], "JWT_REFRESH_SECRET: must be at least 32 characters"),
            (&[("METRICS_TOKEN", "🦊🦊🦊🦊🦊🦊🦊🦊🦊🦊🦊🦊🦊🦊🦊")], "METRICS_TOKEN: must be at least 16 characters"),
            (&[("JWT_SECRET", OTHER)], same),
            (&[("FIELD_ENCRYPTION_KEY", ONE)], "FIELD_ENCRYPTION_KEY must differ from the JWT secrets"),
            (&[("FIELD_ENCRYPTION_KEY", OTHER)], "FIELD_ENCRYPTION_KEY must differ from the JWT secrets"),
            (&[("LIVEKIT_API_KEY", "lk_1")], "must be set together"),
            (&[("LIVEKIT_API_SECRET", ONE)], "must be set together"),
            (&[("LIVEKIT_API_KEY", "devkey"), ("LIVEKIT_API_SECRET", ONE)], "published with this code"),
            (&[("LIVEKIT_API_KEY", "lk_1"), ("LIVEKIT_API_SECRET", PUBLISHED_SECRET)], "published with this code"),
        ] {
            let found = problems(settings, DATABASE);
            assert!(found.len() == 1 && found[0].contains(problem), "{settings:?}: {found:?}");
        }
    }

    #[test]
    fn nor_are_the_values_of_the_example() {
        let example = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../.env.example")).unwrap_or_default();
        for line in example.lines().filter(|line| ["JWT_SECRET=", "JWT_REFRESH_SECRET=", "DB_PASSWORD="].iter().any(|name| line.starts_with(name))) {
            assert!(is_placeholder(line.split_once('=').unwrap().1), "{line}");
        }
        for (settings, database, begins) in [
            (&[("JWT_SECRET", "replace-with-32-bytes-of-random-hex")][..], DATABASE, "JWT_SECRET still hold"),
            (&[("JWT_SECRET", "please CHANGE_ME, whoever reads this line"), ("JWT_REFRESH_SECRET", "replace-with-different-32-bytes-of-random-hex")], DATABASE, "JWT_SECRET and JWT_REFRESH_SECRET still hold"),
            (&[], "postgres://sam:change-me-to-a-long-random-string@db/zekktris", "DB_PASSWORD still hold"),
            (&[("JWT_SECRET", "replace-with-32-bytes-of-random-hex")], "postgres://sam:changeme@db/zekktris", "JWT_SECRET and DB_PASSWORD still hold"),
        ] {
            let found = problems(settings, database);
            assert!(found.len() == 1 && found[0].starts_with(begins), "{found:?}");
            assert_eq!(found[0].contains("psql -U sam"), begins.contains("DB_"));
        }
        for fine in ["exchangemeeting", "changement", "xchange-me", "replace without"] {
            assert!(!is_placeholder(fine), "{fine}");
        }
        let in_a_test = [("NODE_ENV", "test"), ("JWT_SECRET", "replace-with-32-bytes-of-random-hex")];
        assert_eq!(problems(&in_a_test, "postgres://sam:changeme@db/zekktris"), [""; 0]);
    }
}
