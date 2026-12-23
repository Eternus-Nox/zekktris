//! Clocks, and times as the apps get them.

use std::sync::OnceLock;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

/// Milliseconds since this process started. Never goes back; for everything
/// that measures how long something takes or is due.
pub fn ticks_ms() -> u64 {
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_millis() as u64
}

/// The wall clock, for what other processes compare with theirs.
pub fn unix_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

/// `2026-12-22T07:05:09.040Z`, as JavaScript's `toISOString` writes it.
pub fn iso(unix_ms: i64) -> String {
    let (days, ms) = (unix_ms.div_euclid(86_400_000), unix_ms.rem_euclid(86_400_000));
    let (year, month, day) = date(days);
    let (h, m, s, ms) = (ms / 3_600_000, ms / 60_000 % 60, ms / 1000 % 60, ms % 1000);
    format!("{year:04}-{month:02}-{day:02}T{h:02}:{m:02}:{s:02}.{ms:03}Z")
}

/// The other way round. `None` for a time written in another way, and for one
/// that there isn't (nor is there a year 0, for Postgres).
pub fn from_iso(text: &str) -> Option<i64> {
    let number = |at: std::ops::Range<usize>| text.get(at)?.parse::<u32>().ok().map(i64::from);
    let (year, month, day) = (number(0..4)?, number(5..7)?, number(8..10)?);
    // `days_from_civil`: a year begins in March.
    let (y, m) = if month > 2 { (year, month - 3) } else { (year - 1, month + 9) };
    let (era, yoe) = (y.div_euclid(400), y.rem_euclid(400));
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + (153 * m + 2) / 5 + day - 1 - 719_468;
    let ms = (((days * 24 + number(11..13)?) * 60 + number(14..16)?) * 60 + number(17..19)?) * 1000 + number(20..23)?;
    (year > 0 && iso(ms) == text).then_some(ms)
}

/// Year, month and day of a day counted from 1970-01-01. (Howard Hinnant's
/// `civil_from_days`.)
fn date(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(month <= 2), month, doy - (153 * mp + 2) / 5 + 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_times_as_javascript_does() {
        for (ms, want) in [
            (0, "1970-01-01T00:00:00.000Z"),
            (1_797_942_752_776, "2026-12-22T12:32:32.776Z"),
            (951_782_399_999, "2000-02-28T23:59:59.999Z"),
            (951_782_400_000, "2000-02-29T00:00:00.000Z"),
            (4_107_542_399_001, "2100-02-28T23:59:59.001Z"),
            (4_107_542_400_000, "2100-03-01T00:00:00.000Z"),
            (-1, "1969-12-31T23:59:59.999Z"),
        ] {
            assert_eq!(iso(ms), want);
            assert_eq!(from_iso(want), Some(ms));
        }
    }

    #[test]
    fn reads_only_what_it_writes() {
        for days in -800_000..2_900_000 {
            let ms = days * 86_400_000 + 3_723_004;
            assert_eq!(from_iso(&iso(ms)), (days >= -719_162).then_some(ms), "{}", iso(ms));
        }
        for text in [
            "", "2026", "2026-12-22", "2026-12-22T07:05:09Z", "2026-12-22T07:05:09.040+00:00", "2026-12-22 07:05:09.040Z", "2026-02-29T00:00:00.000Z",
            "2026-13-01T00:00:00.000Z", "2026-00-01T00:00:00.000Z", "2026-12-22T24:00:00.000Z", "2026-12-22T07:05:60.000Z", "2026-12-22T07:05:09.040Zé",
            "+026-12-22T07:05:09.040Z", "2026-12-22T07:05:09.04éZ", "99999-12-22T07:05:09.040Z",
        ] {
            assert_eq!(from_iso(text), None, "{text}");
        }
    }
}
