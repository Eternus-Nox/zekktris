//! A small file that says what the app did, for the day something goes wrong: versions, steps and numbers of errors.
//! People hand it to others, so it holds no names, no addresses and nothing that somebody wrote.

use crate::app::{Computer, Do, Event, FromPage, Step};
use crate::bridge::{ServerAsk, Word};
use crate::downloads;
use crate::update::when;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use std::{fs, io, io::Write, panic, sync::Mutex};

const FILE: &str = "log.txt";
const BEFORE: &str = "log-before.txt";
/// A file larger than this is put aside, and the one put aside before goes.
const MOST: u64 = 256 * 1024;
const DAY: u64 = 24 * 60 * 60;

/// One for the whole program: everywhere in it something can go wrong.
static LOG: Mutex<Option<Log>> = Mutex::new(None);

/// Where it is, for whoever wants to read it.
pub fn file(folder: &Path) -> PathBuf {
    folder.join(FILE)
}

/// From here on lines are kept. Where no file can be written the app runs without.
pub fn begin(folder: &Path) {
    if let Ok(mut log) = LOG.lock() {
        *log = Log::open(folder).ok();
    }
    let print = panic::take_hook();
    panic::set_hook(Box::new(move |fault| {
        // Not what it says: that can hold anything.
        if let Some(at) = fault.location() {
            add(&format!("a fault in the program at {}:{}", at.file(), at.line()));
        }
        print(fault);
    }));
}

pub fn add(text: &str) {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    if let Ok(mut log) = LOG.lock()
        && let Some(log) = &mut *log
    {
        let _ = log.add(&format!("{} {text}\n", stamp(now.as_secs())));
    }
}

struct Log {
    folder: PathBuf,
    file: fs::File,
    size: u64,
}

impl Log {
    fn open(folder: &Path) -> io::Result<Log> {
        let file = fs::OpenOptions::new().create(true).append(true).open(file(folder))?;
        let size = file.metadata()?.len();
        Ok(Log { folder: folder.to_owned(), file, size })
    }

    fn add(&mut self, line: &str) -> io::Result<()> {
        if self.size + line.len() as u64 > MOST {
            fs::rename(file(&self.folder), self.folder.join(BEFORE))?;
            *self = Log::open(&self.folder)?;
        }
        self.file.write_all(line.as_bytes())?;
        self.size += line.len() as u64;
        Ok(())
    }
}

/// The time at Greenwich, as `2027-01-01 18:30:05`. Rust has no calendar.
fn stamp(seconds: u64) -> String {
    let (mut days, rest) = (seconds / DAY, seconds % DAY);
    let mut year = 1970;
    while days >= days_of(year) {
        days -= days_of(year);
        year += 1;
    }
    let mut month = 1;
    for length in [31, days_of(year) - 337, 31, 30, 31, 30, 31, 31, 30, 31, 30] {
        if days < length {
            break;
        }
        days -= length;
        month += 1;
    }
    format!("{year}-{month:02}-{:02} {:02}:{:02}:{:02}", days + 1, rest / 3600, rest / 60 % 60, rest % 60)
}

fn days_of(year: u64) -> u64 {
    let leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    if leap { 366 } else { 365 }
}

/// What the log says about something that happened. Of most things nothing: they come all the time, or one of `order`
/// says it.
pub fn event(event: &Event) -> Option<String> {
    let words = match event {
        Event::Called(Some(_)) => "opened with a link",
        Event::Clicked(_) => "a notification was clicked",
        Event::StartedAtLogin => "started at login",
        Event::StartsAtLogin(is) => return Some(format!("starts at login: {is}")),
        Event::ServerWindow(ServerAsk::Connect(_)) => "looks for another server",
        Event::Found(Err(_)) => "didn't find it",
        Event::Checked(same) => return Some(format!("the new address belongs to the same server: {same}")),
        Event::Computer(Computer::Locked) => "the computer is locked",
        Event::Computer(Computer::Unlocked(_)) => "the computer is unlocked",
        Event::Computer(Computer::Asleep) => "the computer or its screen sleeps",
        Event::Computer(Computer::Awake(_)) => "the computer is awake",
        Event::Page(page) => return from_page(page),
        Event::Update(update) => return from_update(update),
        _ => return None,
    };
    Some(words.to_owned())
}

/// Why a newer version didn't come or couldn't take over, `program.rs` says itself: the event doesn't know it.
fn from_update(event: &when::Event) -> Option<String> {
    let words = match event {
        when::Event::Found(Ok(Some(offer))) => return Some(format!("there is version {}", offer.version)),
        when::Event::Found(Ok(None)) => "there is no newer version",
        when::Event::Found(Err(why)) => return Some(format!("no word about a newer version: {why}")),
        when::Event::Fetched(true) => "the newer version is here",
        _ => return None,
    };
    Some(words.to_owned())
}

fn from_page(page: &FromPage) -> Option<String> {
    let words = match page {
        FromPage::Opened => "the website is open",
        FromPage::Failed { why, .. } => return Some(format!("no website: {why:?}")),
        FromPage::Moved(_) => "the server sends the app to another address",
        FromPage::Silent(true) => "the page doesn't answer",
        FromPage::Silent(false) => "the page answers again",
        FromPage::Ended => "the page's process is gone",
        FromPage::NewEngine => "there is a newer engine",
        FromPage::Download { step: Step::Ends(state), .. } if *state != downloads::State::Progressing => {
            return Some(format!("a download: {state:?}"));
        }
        _ => return None,
    };
    Some(words.to_owned())
}

/// The same for what the app decided.
pub fn order(order: &Do) -> Option<&'static str> {
    Some(match order {
        Do::StayAwake(true) => "a call begins",
        Do::StayAwake(false) => "the call is over",
        Do::Tell(Word::OnScreen { is: true, now: false }) => "somebody can see the window",
        Do::Tell(Word::OnScreen { is: false, now: false }) => "nobody can see the window",
        Do::EndPage => "the page hangs and is loaded again",
        Do::Take(_) => "the newer version takes over",
        Do::StartAgain { .. } => "starts again",
        Do::Quit => "ends",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::Window;
    use crate::downloads::File;
    use crate::notice::Why;
    use std::{env, process, thread};

    const SECRET: &str = "https://sam.example.com/secret";

    fn folder(name: &str) -> PathBuf {
        let folder = env::temp_dir().join(format!("zk-log-{}-{name}", process::id()));
        fs::create_dir_all(&folder).unwrap();
        folder
    }

    #[test]
    fn the_time_is_right_in_every_kind_of_year() {
        for (seconds, is) in [
            (0, "1970-01-01 00:00:00"),
            (951_782_399, "2000-02-28 23:59:59"),
            (951_782_400, "2000-02-29 00:00:00"),
            (951_868_800, "2000-03-01 00:00:00"),
            (1_798_761_600, "2027-01-01 00:00:00"),
            (1_798_828_205, "2027-01-01 18:30:05"),
            (1_830_297_599, "2027-12-31 23:59:59"),
            (4_107_542_400, "2100-03-01 00:00:00"),
        ] {
            assert_eq!(stamp(seconds), is);
        }
    }

    #[test]
    fn there_are_never_more_than_two_files_of_that_size() {
        let folder = folder("size");
        let line = format!("{}\n", "a".repeat(999));
        let mut log = Log::open(&folder).unwrap();
        for _ in 0..700 {
            log.add(&line).unwrap();
        }
        let size = |name: &str| fs::metadata(folder.join(name)).unwrap().len();
        assert_eq!((size(BEFORE), size(FILE)), (262_000, 700_000 - 2 * 262_000));
        // The next start goes on where this one ended.
        drop(log);
        Log::open(&folder).unwrap().add(&line).unwrap();
        assert_eq!(size(FILE), 177_000);
        assert_eq!(fs::read_dir(&folder).unwrap().count(), 2);
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn a_fault_says_where_it_was_and_not_what_it_was_about() {
        let folder = folder("fault");
        begin(&folder);
        add("a line");
        assert!(thread::spawn(|| panic!("{SECRET}")).join().is_err());
        let text = fs::read_to_string(file(&folder)).unwrap();
        assert!(text.contains(" a line\n") && text.contains(concat!("a fault in the program at ", file!(), ":")), "{text}");
        assert!(!text.contains("secret"));
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn it_names_nobody_and_no_address() {
        let secret = || SECRET.to_owned();
        let file = File { name: secret(), received: 0, total: 0 };
        for about in [
            Event::Called(Some(secret())),
            Event::Clicked(secret()),
            Event::ServerWindow(ServerAsk::Connect(secret())),
            Event::Found(Err(secret())),
            Event::Found(Ok(secret())),
            Event::Page(FromPage::Title(secret())),
            Event::Page(FromPage::Failed { why: Why::Other(-1003), address: secret() }),
            Event::Page(FromPage::Leaves(secret())),
            Event::Page(FromPage::Moved(secret())),
            Event::Page(FromPage::Download { id: 1, step: Step::Begins(file) }),
            Event::Page(FromPage::Download { id: 1, step: Step::Ends(downloads::State::Interrupted) }),
            Event::Window(Window::CloseAsked),
        ] {
            let line = event(&about).unwrap_or_default();
            assert!(!line.contains("secret") && !line.contains("example"), "{line}");
        }
        assert_eq!(event(&Event::Page(FromPage::Failed { why: Why::Busy(502), address: secret() })).unwrap(), "no website: Busy(502)");
    }
}
