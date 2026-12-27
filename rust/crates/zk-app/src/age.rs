//! How old somebody is, by their birthday and the day in UTC
//! (apps/api/src/lib/age.ts).

use crate::rules::{Given, Notes, string};
use zk_core::db::Millis;
use zk_core::{js, time};

/// Nobody younger may have an account.
const YOUNGEST: f64 = 13.0;

/// A day, as an account keeps it: `2010-12-26`.
pub fn date_of_birth(value: Given, notes: &mut Notes) -> String {
    let Some(born) = string(value, notes) else { return String::new() };
    for (code, message) in wrong_about(&born, &time::iso(Millis::now().0)) {
        notes.wrong(code, message);
    }
    born
}

/// Each rule is asked, whatever the one before says. The first is what people
/// get to read.
fn wrong_about(born: &str, now: &str) -> Vec<(&'static str, &'static str)> {
    let looks_like_a_day = born.len() == 10 && born.bytes().enumerate().all(|(at, b)| if at == 4 || at == 7 { b == b'-' } else { b.is_ascii_digit() });
    // JavaScript has a year 0. It is a leap year.
    let known = born.strip_prefix("0000").map_or_else(|| born.to_owned(), |day| format!("2000{day}"));
    let is_a_day = looks_like_a_day && time::from_iso(&format!("{known}T00:00:00.000Z")).is_some();
    let born = parts(born);
    let now = parts(now);
    let was_before = now[1] < born[1] || now[1] == born[1] && now[2] < born[2];
    let age = now[0] - born[0] - f64::from(u8::from(was_before));
    [
        (looks_like_a_day, "invalid_format", "Enter your date of birth."),
        (is_a_day, "custom", "Enter a valid date of birth."),
        (born[0] >= 1900.0, "custom", "Enter a valid date of birth."),
        (age >= YOUNGEST, "custom", "You must be at least 13 years old to use Zekktris."),
    ]
    .into_iter()
    .filter_map(|(fits, code, message)| (!fits).then_some((code, message)))
    .collect()
}

/// Year, month and day, wherever they should stand. In what isn't a day they
/// are what JavaScript takes them for.
fn parts(day: &str) -> [f64; 3] {
    let units: Vec<u16> = day.encode_utf16().collect();
    [0..4, 5..7, 8..10].map(|at| {
        let part = &units[at.start.min(units.len())..at.end.min(units.len())];
        js::number(&String::from_utf16_lossy(part))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: &str = "2026-02-28T23:59:59.999Z";

    #[test]
    fn knows_who_is_old_enough() {
        for born in ["2013-02-28", "2013-02-27", "2012-12-31", "2008-02-29", "1900-01-01"] {
            assert_eq!(wrong_about(born, NOW), [], "{born}");
        }
        for (born, first, how_many) in [
            ("2013-03-01", "You must be at least 13 years old to use Zekktris.", 1),
            ("2026-02-28", "You must be at least 13 years old to use Zekktris.", 1),
            ("9999-12-31", "You must be at least 13 years old to use Zekktris.", 1),
            ("1899-12-31", "Enter a valid date of birth.", 1),
            ("1900-02-29", "Enter a valid date of birth.", 1),
            ("0000-02-29", "Enter a valid date of birth.", 1),
            ("0000-02-30", "Enter a valid date of birth.", 2),
            ("2012-13-01", "Enter a valid date of birth.", 1),
            ("2012-00-10", "Enter a valid date of birth.", 1),
            ("2012-1-1", "Enter your date of birth.", 2),
            ("2012-01-01T00:00:00Z", "Enter your date of birth.", 2),
            ("", "Enter your date of birth.", 3),
            ("x", "Enter your date of birth.", 4),
        ] {
            let wrong = wrong_about(born, NOW);
            assert_eq!((wrong[0].1, wrong.len()), (first, how_many), "{born}");
        }
    }
}
