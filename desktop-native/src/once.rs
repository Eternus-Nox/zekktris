//! Only one Zekktris runs for a person: two would write the same stored data. Whoever starts it again gets the window of
//! the first one, and a link goes there too.
//!
//! The lock is a file the system holds for as long as the program lives, however it ends. The door beside it is a
//! socket, through which the second one hands over its link. (Windows has no such socket and will need a pipe.)

use std::fs::{self, File, TryLockError};
use std::io::{self, Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::{path::Path, thread, time::Duration, time::Instant};

const LOCK: &str = "running";
const DOOR: &str = "door";

/// No link is longer than this.
const LONGEST: u64 = 4_096;
const PATIENCE: Duration = Duration::from_secs(1);

/// The place of the first one. It is free again when this is gone.
///
/// A disk may know no locks, and the way to the door may be too long for a socket. That is no reason not to start: then
/// either part is missing.
pub struct Once {
    _lock: Option<File>,
    door: Option<UnixListener>,
}

/// Takes the place. `None`: another one has it. `wait`: that one is about to end, so there is time for it.
pub fn first(folder: &Path, wait: bool) -> Option<Once> {
    let lock = File::options().create(true).truncate(false).write(true).open(folder.join(LOCK)).ok();
    let end = Instant::now() + if wait { Duration::from_secs(10) } else { Duration::ZERO };
    while let Some(Err(TryLockError::WouldBlock)) = lock.as_ref().map(File::try_lock) {
        if Instant::now() >= end {
            return None;
        }
        thread::sleep(Duration::from_millis(50));
    }
    Some(Once { _lock: lock, door: open_door(folder).ok() })
}

/// From here on visitors wait at the door, also before `listen`.
fn open_door(folder: &Path) -> io::Result<UnixListener> {
    let path = folder.join(DOOR);
    // One that was ended by force leaves its door behind. Nobody is there: this one has the lock.
    let _ = fs::remove_file(&path);
    UnixListener::bind(path)
}

/// Hands the link to the first one. Without a link it only shows its window.
pub fn hand_over(folder: &Path, link: Option<&str>) -> io::Result<()> {
    let mut door = UnixStream::connect(folder.join(DOOR))?;
    door.set_write_timeout(Some(PATIENCE))?;
    door.write_all(link.unwrap_or_default().as_bytes())
}

impl Once {
    /// Calls `heard` for everybody who comes, on a thread of its own.
    pub fn listen(&self, heard: impl Fn(Option<String>) + Send + 'static) {
        let Some(door) = self.door.as_ref().and_then(|door| door.try_clone().ok()) else { return };
        thread::spawn(move || {
            for visitor in door.incoming() {
                match visitor {
                    Ok(visitor) => heard(read(visitor)),
                    // The system has no room for one more. It may have soon.
                    Err(_) => thread::sleep(PATIENCE),
                }
            }
        });
    }
}

fn read(visitor: UnixStream) -> Option<String> {
    let mut link = String::new();
    // macOS refuses this when the visitor has gone already. Then there is nothing to wait for either.
    let _ = visitor.set_read_timeout(Some(PATIENCE));
    visitor.take(LONGEST).read_to_string(&mut link).ok()?;
    (!link.is_empty()).then_some(link)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{path::PathBuf, sync::mpsc};

    /// Short, because the path of a socket has a limit.
    fn folder(name: &str) -> PathBuf {
        let folder = PathBuf::from(format!("/tmp/zk-{}-{name}", std::process::id()));
        fs::create_dir_all(&folder).unwrap();
        folder
    }

    #[test]
    fn the_second_one_hands_its_link_to_the_first() {
        let folder = folder("two");
        let once = first(&folder, false).expect("nobody else is there");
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
        let once = first(&folder, false).unwrap();
        let (tell, told) = mpsc::channel();
        once.listen(move |link| tell.send(link).unwrap());
        let silent = UnixStream::connect(folder.join(DOOR)).unwrap();
        let _ = hand_over(&folder, Some(&"x".repeat(100_000)));
        hand_over(&folder, Some("zekktris://channel/1")).unwrap();
        let next = || told.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(next(), None);
        assert_eq!(next().map(|link| link.len()), Some(LONGEST as usize));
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
        let once = first(&folder, false).unwrap();
        assert!(once.door.is_none() && first(&folder, false).is_none());
        once.listen(|_| {});
        fs::remove_dir_all(folder.parent().unwrap()).unwrap();
    }
}
