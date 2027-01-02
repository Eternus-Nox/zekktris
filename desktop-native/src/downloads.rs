//! What is shown while files are saved: one bar on the Dock or the taskbar for all of them, and a small card in the
//! page for each. The page hears names and sizes, never where a file went.

use crate::Ms;

/// One file that is being saved.
#[derive(Debug, Clone, PartialEq)]
pub struct File {
    pub name: String,
    pub received: u64,
    /// 0 when the server didn't say.
    pub total: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Progressing,
    Completed,
    Cancelled,
    Interrupted,
}

impl State {
    /// The word the website knows it by.
    pub fn name(self) -> &'static str {
        match self {
            State::Progressing => "progressing",
            State::Completed => "completed",
            State::Cancelled => "cancelled",
            State::Interrupted => "interrupted",
        }
    }
}

/// The bar that stands for every file that is being saved.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Bar {
    None,
    /// Something comes, but nobody knows how much.
    Unknown,
    /// From 0 to 1.
    Part(f64),
}

/// The files with a known size count by their size. The others only count when there is nothing else.
pub fn bar<'a>(files: impl IntoIterator<Item = &'a File>) -> Bar {
    let (mut some, mut received, mut total) = (false, 0, 0);
    for file in files {
        some = true;
        if file.total > 0 {
            received += file.received.min(file.total);
            total += file.total;
        }
    }
    match (some, total) {
        (false, _) => Bar::None,
        (true, 0) => Bar::Unknown,
        (true, _) => Bar::Part(received as f64 / total as f64),
    }
}

/// Whether a `Content-Disposition` header says: this is a file to save, not a page to show.
pub fn is_attachment(disposition: &str) -> bool {
    disposition.split(';').next().is_some_and(|kind| kind.trim().eq_ignore_ascii_case("attachment"))
}

/// The least time between two words to the page about the same file.
pub const TELL_EVERY: Ms = 250;

/// How long a file may stand still before nobody waits for it any longer. A browser would wait for ever.
pub const PATIENCE: Ms = 60_000;

/// Notices when nothing more comes of a file. It counts how often somebody has looked, four times a second: while the
/// computer sleeps nobody does.
#[derive(Debug, Default)]
pub struct Patience {
    received: u64,
    looks: Ms,
}

impl Patience {
    /// `total` as in `File`. Of a file that is all there the system may still take a long look.
    pub fn is_over(&mut self, received: u64, total: u64) -> bool {
        let stands = received == self.received && received < total;
        self.looks = if stands { self.looks + 1 } else { 0 };
        self.received = received;
        self.looks * TELL_EVERY >= PATIENCE
    }
}

/// Whether the page is told now: at the first word, at the end, and otherwise four times a second at most.
pub fn worth_telling(last: Option<Ms>, now: Ms, state: State) -> bool {
    state != State::Progressing || last.is_none_or(|last| now - last >= TELL_EVERY)
}

// The cases of desktop/test/downloads.test.ts.
#[cfg(test)]
mod tests {
    use super::*;

    fn file(received: u64, total: u64) -> File {
        File { name: String::new(), received, total }
    }

    #[test]
    fn no_downloads_removes_the_bar() {
        assert_eq!(bar(&[]), Bar::None);
    }

    #[test]
    fn one_download_with_a_size_is_its_own_part() {
        assert_eq!(bar(&[file(25, 100)]), Bar::Part(0.25));
        assert_eq!(bar(&[file(100, 100)]), Bar::Part(1.0));
    }

    #[test]
    fn several_downloads_share_one_bar_by_their_size() {
        // 10 of 20 and 30 of 180: 40 of 200.
        assert_eq!(bar(&[file(10, 20), file(30, 180)]), Bar::Part(0.2));
    }

    #[test]
    fn downloads_without_a_size_count_only_when_alone() {
        assert_eq!(bar(&[file(5_000, 0)]), Bar::Unknown);
        assert_eq!(bar(&[file(5_000, 0), file(50, 100)]), Bar::Part(0.5));
    }

    #[test]
    fn the_part_stays_within_0_and_1_whatever_the_counts_say() {
        assert_eq!(bar(&[file(150, 100)]), Bar::Part(1.0));
        assert_eq!(bar(&[file(0, 100)]), Bar::Part(0.0));
    }

    #[test]
    fn only_an_attachment_is_a_file_to_save() {
        for file in ["attachment", "attachment; filename=\"a.pdf\"", " Attachment ;filename=x"] {
            assert!(is_attachment(file), "{file}");
        }
        for page in ["inline", "inline; filename=\"attachment\"", "", "attachments"] {
            assert!(!is_attachment(page), "{page}");
        }
    }

    #[test]
    fn the_page_is_told_now_and_then_and_always_at_the_end() {
        assert!(worth_telling(None, 1_000, State::Progressing));
        assert!(!worth_telling(Some(1_000), 1_000 + TELL_EVERY - 1, State::Progressing));
        assert!(worth_telling(Some(1_000), 1_000 + TELL_EVERY, State::Progressing));
        for end in [State::Completed, State::Cancelled, State::Interrupted] {
            assert!(worth_telling(Some(1_000), 1_001, end));
        }
    }

    #[test]
    fn nobody_waits_for_ever_for_a_file_that_stands_still() {
        let over = |patience: &mut Patience, looks: Ms, received, total| (0..looks).any(|_| patience.is_over(received, total));
        let minute = PATIENCE / TELL_EVERY;
        let mut patience = Patience::default();
        assert!(!over(&mut patience, minute - 1, 0, 9), "the first byte takes its time");
        // One more byte, and everybody waits again.
        assert!(!over(&mut patience, minute, 5, 9));
        assert!(over(&mut patience, 1, 5, 9));
        // Nobody knows how much is missing, or nothing is.
        assert!(!over(&mut Patience::default(), 2 * minute, 5, 0));
        assert!(!over(&mut Patience::default(), 2 * minute, 9, 9));
    }
}
