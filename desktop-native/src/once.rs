//! Only one Zekktris runs for a person: two would write the same stored data. Whoever starts it again gets the window of
//! the first one, and a link goes there too.
//!
//! The lock is a file the system holds for as long as the program lives, however it ends. The door beside it is how the
//! second one hands over its link. Each system has its own kind: a socket here, a pipe on Windows (system/windows.rs).

use std::fs::{File, TryLockError};
use std::{io, path::Path, thread, time::Duration, time::Instant};

const LOCK: &str = "running";

/// No link is longer than this.
pub const LONGEST: usize = 4_096;
/// A visitor who says nothing for this long keeps nobody else waiting.
pub const PATIENCE: Duration = Duration::from_secs(1);

pub trait Door: Sized + Send + 'static {
    /// From here on visitors wait at the door, also before anybody listens.
    fn open(folder: &Path) -> io::Result<Self>;
    /// Waits for the next visitor. What they say is a link, or nothing: then they only want to see the window.
    fn hear(&self) -> io::Result<Option<String>>;
    /// As a visitor.
    fn say(folder: &Path, what: &str) -> io::Result<()>;
}

/// The place of the first one. It is free again when this is gone.
///
/// A disk may know no locks, and a door may not open. That is no reason not to start: then either part is missing.
pub struct Once<D> {
    _lock: Option<File>,
    door: Option<D>,
}

/// Takes the place. `None`: another one has it. `wait`: that one is about to end, so there is time for it.
pub fn first<D: Door>(folder: &Path, wait: bool) -> Option<Once<D>> {
    let lock = File::options().create(true).truncate(false).write(true).open(folder.join(LOCK)).ok();
    let end = Instant::now() + if wait { Duration::from_secs(10) } else { Duration::ZERO };
    while let Some(Err(TryLockError::WouldBlock)) = lock.as_ref().map(File::try_lock) {
        if Instant::now() >= end {
            return None;
        }
        thread::sleep(Duration::from_millis(50));
    }
    Some(Once { _lock: lock, door: D::open(folder).ok() })
}

/// Hands the link to the first one. Without a link it only shows its window.
pub fn hand_over<D: Door>(folder: &Path, link: Option<&str>) -> io::Result<()> {
    D::say(folder, link.unwrap_or_default())
}

impl<D: Door> Once<D> {
    /// Calls `heard` for everybody who comes, on a thread of its own.
    pub fn listen(&mut self, heard: impl Fn(Option<String>) + Send + 'static) {
        let Some(door) = self.door.take() else { return };
        thread::spawn(move || {
            loop {
                match door.hear() {
                    Ok(link) => heard(link),
                    // The system has no room for one more. It may have soon.
                    Err(_) => thread::sleep(PATIENCE),
                }
            }
        });
    }
}

#[cfg(unix)]
pub use socket::Socket;

#[cfg(unix)]
mod socket {
    use super::*;
    use std::fs;
    use std::io::{Read, Write};
    use std::os::unix::net::{UnixListener, UnixStream};

    pub const DOOR: &str = "door";

    /// A socket beside the lock. The way to it may be too long for one.
    pub struct Socket(UnixListener);

    impl Door for Socket {
        fn open(folder: &Path) -> io::Result<Socket> {
            let path = folder.join(DOOR);
            // One that was ended by force leaves its door behind. Nobody is there: this one has the lock.
            let _ = fs::remove_file(&path);
            UnixListener::bind(path).map(Socket)
        }

        fn hear(&self) -> io::Result<Option<String>> {
            self.0.accept().map(|(visitor, _)| read(visitor))
        }

        fn say(folder: &Path, what: &str) -> io::Result<()> {
            let mut door = UnixStream::connect(folder.join(DOOR))?;
            door.set_write_timeout(Some(PATIENCE))?;
            door.write_all(what.as_bytes())
        }
    }

    fn read(visitor: UnixStream) -> Option<String> {
        let mut link = String::new();
        // macOS refuses this when the visitor has gone already. Then there is nothing to wait for either.
        let _ = visitor.set_read_timeout(Some(PATIENCE));
        visitor.take(LONGEST as u64).read_to_string(&mut link).ok()?;
        (!link.is_empty()).then_some(link)
    }
}

// Those of the pipe are in system/windows.rs.
#[cfg(all(test, unix))]
mod tests {
    use super::socket::DOOR;
    use super::*;
    use std::os::unix::net::UnixStream;
    use std::{fs, path::PathBuf, sync::mpsc};

    fn first(folder: &Path, wait: bool) -> Option<Once<Socket>> {
        super::first(folder, wait)
    }
    fn hand_over(folder: &Path, link: Option<&str>) -> io::Result<()> {
        super::hand_over::<Socket>(folder, link)
    }

    /// Short, because the path of a socket has a limit.
    fn folder(name: &str) -> PathBuf {
        let folder = PathBuf::from(format!("/tmp/zk-{}-{name}", std::process::id()));
        fs::create_dir_all(&folder).unwrap();
        folder
    }

    #[test]
    fn the_second_one_hands_its_link_to_the_first() {
        let folder = folder("two");
        let mut once = first(&folder, false).expect("nobody else is there");
        assert!(first(&folder, false).is_none());
        // Before the first one listens, and after.
        hand_over(&folder, Some("zekktris://channel/1")).unwrap();
        let (tell, told) = mpsc::channel();
        once.listen(move |link| tell.send(link).unwrap());
        hand_over(&folder, None).unwrap();
        hand_over(&folder, Some("zekktris://channel/2")).unwrap();
        let next = || told.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(next().as_deref(), Some("zekktris://channel/1"));
        assert_eq!(next(), None);
        assert_eq!(next().as_deref(), Some("zekktris://channel/2"));
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn a_visitor_who_says_too_much_or_nothing_at_all_stops_nobody() {
        let folder = folder("odd");
        let mut once = first(&folder, false).unwrap();
        let (tell, told) = mpsc::channel();
        once.listen(move |link| tell.send(link).unwrap());
        let silent = UnixStream::connect(folder.join(DOOR)).unwrap();
        let _ = hand_over(&folder, Some(&"x".repeat(100_000)));
        hand_over(&folder, Some("zekktris://channel/1")).unwrap();
        let next = || told.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(next(), None);
        assert_eq!(next().map(|link| link.len()), Some(LONGEST));
        assert_eq!(next().as_deref(), Some("zekktris://channel/1"));
        drop(silent);
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn the_place_is_free_once_the_first_one_is_gone() {
        let folder = folder("again");
        let once = first(&folder, false).unwrap();
        let ends = thread::spawn(move || {
            thread::sleep(Duration::from_millis(300));
            drop(once);
        });
        // Started again for another server: it waits for the one that is about to end.
        assert!(first(&folder, true).is_some());
        ends.join().unwrap();
        // The door it left behind is in nobody's way.
        assert!(folder.join(DOOR).exists());
        assert!(first(&folder, false).is_some());
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn a_folder_that_allows_nothing_of_this_stops_nobody() {
        assert!(first(Path::new("/nowhere at all"), false).is_some());
        // Too long for a socket, but the lock holds.
        let folder = folder("long").join("x".repeat(120));
        fs::create_dir_all(&folder).unwrap();
        let mut once = first(&folder, false).unwrap();
        assert!(once.door.is_none() && first(&folder, false).is_none());
        once.listen(|_| {});
        fs::remove_dir_all(folder.parent().unwrap()).unwrap();
    }
}
