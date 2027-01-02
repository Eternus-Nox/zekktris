//! The number of unread mentions. The website writes it in front of its title, "(3) #general · Zekktris", with
//! every server and every version of it, so the app reads it there.

/// How many are unread, by the page's title. "(99+)" counts as 99.
pub fn unread(title: &str) -> u32 {
    let Some((number, _)) = title.strip_prefix('(').and_then(|rest| rest.split_once(')')) else { return 0 };
    let digits = number.strip_suffix('+').unwrap_or(number);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return 0;
    }
    // Only a number too long for u32 fails here: that is a lot of them.
    digits.parse().unwrap_or(u32::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_number_in_front_counts() {
        assert_eq!(unread("(3) #general · Zekktris"), 3);
        assert_eq!(unread("(12)"), 12);
        assert_eq!(unread("(99+) Zekktris"), 99);
        assert_eq!(unread("(0) Zekktris"), 0);
    }

    #[test]
    fn a_title_without_one_means_nothing_is_unread() {
        for title in ["Zekktris", "", "#general (3)", " (3) x", "(x) y", "() y", "(+) y", "(-3) y", "(3", "(3 4) y", "(３) y"] {
            assert_eq!(unread(title), 0, "{title}");
        }
    }

    #[test]
    fn a_number_that_is_too_long_still_counts_as_many() {
        assert_eq!(unread("(99999999999999999999) x"), u32::MAX);
    }
}
