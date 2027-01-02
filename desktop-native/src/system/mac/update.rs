//! A newer version on the Mac: how somebody hears of it, how it comes here, and how it takes the place of the app that
//! runs.

use super::{ask, handle, place, say, wait_for};
use block2::RcBlock;
use objc2_foundation::{NSError, NSHTTPURLResponse, NSString, NSURL, NSURLResponse, NSURLSession, NSURLSessionConfiguration};
use std::ffi::{CString, c_char, c_int, c_uint};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::{fs, io, sync::mpsc};
use tao::window::Window;
use zekktris_desktop::update::Version;

/// Here the new app is unpacked, and here the old one lies afterwards. Beside the app, because only within one volume
/// two things can change places.
const BESIDE: &str = ".Zekktris-update";
/// How the app is called in the zip, whatever somebody has named theirs.
const APP: &str = "Zekktris.app";

pub fn ask_to_update(window: &Window, text: &str, done: impl FnOnce(bool) + 'static) {
    ask(handle(window), text, done);
}

/// What came of it when somebody looked for a newer version.
pub fn say_about_updates(window: &Window, text: &str) {
    say(handle(window), text, || {});
}

/// Fetches a file of this size, in up to an hour. Not for the main thread.
pub fn fetch(address: &str, to: &Path, size: u64) -> io::Result<()> {
    let url = NSURL::URLWithString(&NSString::from_str(address)).ok_or_else(|| io::Error::other("that is no address"))?;
    let config = NSURLSessionConfiguration::ephemeralSessionConfiguration();
    config.setTimeoutIntervalForResource(3600.0);
    let session = NSURLSession::sessionWithConfiguration(&config);
    let (send, arrived) = mpsc::channel();
    let to = to.to_owned();
    let done = RcBlock::new(move |file: *mut NSURL, response: *mut NSURLResponse, error: *mut NSError| {
        // SAFETY: each is nil or an object that lives for as long as this block runs.
        let (file, response, error) = unsafe { (file.as_ref(), response.as_ref(), error.as_ref()) };
        // When this block ends the file is gone.
        let _ = send.send(good(file, response, error).and_then(|file| move_to(&file, &to, size)));
    });
    // SAFETY: the block takes the three things this method gives it. It may run on any thread: all it holds is a path
    // and the channel, which may move between threads.
    let task = unsafe { session.downloadTaskWithURL_completionHandler(&url, &done) };
    task.resume();
    session.finishTasksAndInvalidate();
    wait_for(&task, &arrived, size).unwrap_or_else(|| Err(io::Error::other("there was no answer")))
}

fn good(file: Option<&NSURL>, response: Option<&NSURLResponse>, error: Option<&NSError>) -> io::Result<PathBuf> {
    if let Some(error) = error {
        return Err(io::Error::other(format!("the network says {}", error.code())));
    }
    let status = response.and_then(|r| r.downcast_ref::<NSHTTPURLResponse>()).map_or(0, |r| r.statusCode());
    let path = file.and_then(|file| file.path()).filter(|_| status == 200);
    path.map(|path| path.to_string().into()).ok_or_else(|| io::Error::other(format!("the server answers {status}")))
}

fn move_to(from: &Path, to: &Path, size: u64) -> io::Result<()> {
    if fs::metadata(from)?.len() != size {
        return Err(io::Error::other("it has another size"));
    }
    // The system's folder for such files may be on another volume.
    fs::rename(from, to).or_else(|_| fs::copy(from, to).map(drop))
}

/// Puts the app from this zip in the place of the one that runs, and starts it. It waits until this program has ended.
pub fn take(zip: &Path, version: Version) -> io::Result<()> {
    let app = place()?;
    exchange(&app, zip, version)?;
    let mut open = Command::new("/usr/bin/open");
    open.arg("-n").arg(&app).args(["--args", crate::AGAIN, "--updated"]);
    run(&mut open).map(drop).inspect_err(|_| {
        // The old one runs, so it is the one to keep.
        let _ = swap(&beside(&app).join(APP), &app);
    })
}

/// Whether something else is about to put a newer version in the place of this program. Here the old one does it itself
/// before it ends.
pub fn is_being_replaced() -> bool {
    false
}

/// Whether the system asks for an administrator before this program can be replaced. A Mac doesn't: there `take` fails.
pub fn is_guarded() -> bool {
    false
}

/// Deletes what an update has left. At the start, when the program that ran before has ended.
pub fn tidy() {
    let _ = place().and_then(|app| fs::remove_dir_all(beside(&app)));
}

fn beside(app: &Path) -> PathBuf {
    app.with_file_name(BESIDE)
}

/// Afterwards the old app lies in the new one's place, beside it.
fn exchange(app: &Path, zip: &Path, version: Version) -> io::Result<()> {
    let beside = beside(app);
    let _ = fs::remove_dir_all(&beside);
    // Where this isn't allowed, or the app runs from its disk image, it ends here.
    fs::create_dir(&beside)?;
    let new = beside.join(APP);
    run(Command::new("/usr/bin/ditto").args(["-x", "-k"]).args([zip, &*beside]))
        .and_then(|_| is_the_same_app(&new, app, version))
        .and_then(|()| swap(&new, app))
        .inspect_err(|_| drop(fs::remove_dir_all(&beside)))
}

/// An app that is signed takes only one of the same maker. And this is for our own mistakes: a version signed wrongly would
/// lose the microphone, the camera and the sign-in, and one that can't run here would leave nothing that does.
fn is_the_same_app(new: &Path, old: &Path, version: Version) -> io::Result<()> {
    let id = "CFBundleIdentifier";
    if says(new, id)? != says(old, id)? {
        return Err(io::Error::other("it is another app"));
    }
    if says(new, "CFBundleShortVersionString")? != version.to_string() {
        return Err(io::Error::other("it is another version"));
    }
    let mut verify = Command::new("/usr/bin/codesign");
    verify.args(["--verify", "--deep", "--strict"]);
    if let Some(whoever) = whoever_signed(old)? {
        verify.arg("-R").arg(format!("={whoever}"));
    }
    run(verify.arg(new))?;
    run(Command::new(new.join("Contents/MacOS").join(says(new, "CFBundleExecutable")?)).arg(crate::WORKS)).map(drop)
}

/// What an app says about itself. `NSBundle` would know it too, but it remembers what was at a place before.
fn says(app: &Path, name: &str) -> io::Result<String> {
    let mut read = Command::new("/usr/bin/plutil");
    run(read.args(["-extract", name, "raw", "-o", "-"]).arg(app.join("Contents/Info.plist"))).map(|it| it.trim().to_owned())
}

/// What macOS asks of every later version of an app before it counts as the same one. `None`: nobody has signed this
/// one, as in our tests.
fn whoever_signed(app: &Path) -> io::Result<Option<String>> {
    let says = run(Command::new("/usr/bin/codesign").args(["-d", "-r-"]).arg(app))?;
    let asks = says.lines().find_map(|line| line.split_once("designated => ")).map(|(_, asks)| asks.to_owned());
    Ok(asks.filter(|asks| !asks.starts_with("cdhash")))
}

/// Gives what it prints. Not its complaints: the log gets the error, and they name folders, so also people.
fn run(command: &mut Command) -> io::Result<String> {
    let done = command.output()?;
    if done.status.success() {
        return Ok(String::from_utf8_lossy(&done.stdout).into_owned());
    }
    let name = Path::new(command.get_program()).file_name().unwrap_or_default().to_string_lossy();
    Err(io::Error::other(format!("{name}: {}", done.status)))
}

unsafe extern "C" {
    fn renamex_np(from: *const c_char, to: *const c_char, flags: c_uint) -> c_int;
}
const RENAME_SWAP: c_uint = 2;

/// Both at once: whatever happens, there is a whole app in its place.
fn swap(one: &Path, other: &Path) -> io::Result<()> {
    let (one, other) = (CString::new(one.as_os_str().as_bytes())?, CString::new(other.as_os_str().as_bytes())?);
    // SAFETY: both end with a zero and live for as long as this call.
    match unsafe { renamex_np(one.as_ptr(), other.as_ptr(), RENAME_SWAP) } {
        0 => Ok(()),
        _ => Err(io::Error::last_os_error()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::{env, thread, time::Duration, time::Instant};
    use zekktris_desktop::server::NoReply;

    /// A folder of its own for each test.
    fn folder(name: &str) -> PathBuf {
        let folder = env::temp_dir().join(format!("zekktris-update-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&folder);
        fs::create_dir(&folder).unwrap();
        folder
    }

    /// An app that does nothing. `mark` is something in it by which it is known again.
    fn app(at: &Path, id: &str, version: &str, mark: &str) {
        fs::create_dir_all(at.join("Contents/MacOS")).unwrap();
        fs::create_dir_all(at.join("Contents/Resources")).unwrap();
        fs::copy("/usr/bin/true", at.join("Contents/MacOS/app")).unwrap();
        fs::write(at.join("Contents/Resources/mark"), mark).unwrap();
        let info = include_str!("../../../pack/mac/Info.plist")
            .replace("com.zekktris.desktop", id)
            .replace("zekktris-desktop", "app")
            .replace("2.0.0", version);
        fs::write(at.join("Contents/Info.plist"), info).unwrap();
        sign(at);
    }

    fn sign(app: &Path) {
        run(Command::new("/usr/bin/codesign").args(["--force", "--sign", "-"]).arg(app)).unwrap();
    }

    fn mark(app: &Path) -> String {
        fs::read_to_string(app.join("Contents/Resources/mark")).unwrap()
    }

    fn zip(app: &Path, to: &Path) {
        run(Command::new("/usr/bin/ditto").args(["-c", "-k", "--keepParent"]).args([app, to])).unwrap();
    }

    const ID: &str = "test.zekktris.update";

    /// An installed app with this name, and a zip with what `change` makes of a good new one.
    fn exchanged(name: &str, change: impl Fn(&Path)) -> (PathBuf, io::Result<()>) {
        let folder = folder(name);
        let (old, new) = (folder.join("My Zekktris.app"), folder.join("new").join(APP));
        app(&old, ID, "2.0.0", "old");
        app(&new, ID, "2.0.1", "new");
        // An attempt before this one was cut off.
        fs::create_dir_all(beside(&old).join(APP)).unwrap();
        change(&new);
        let file = folder.join("it.zip");
        if new.exists() { zip(&new, &file) } else { fs::write(&file, "no zip").unwrap() }
        let done = exchange(&old, &file, Version::read("2.0.1").unwrap());
        (old, done)
    }

    #[test]
    fn the_new_app_takes_the_place_of_the_old_one() {
        let (app, done) = exchanged("good", |_| {});
        done.unwrap();
        assert_eq!((mark(&app), mark(&beside(&app).join(APP))), ("new".into(), "old".into()));
        fs::remove_dir_all(app.parent().unwrap()).unwrap();
    }

    #[test]
    fn with_anything_wrong_the_old_one_stays() {
        let info = |app: &Path, from: &str, to: &str| {
            let path = app.join("Contents/Info.plist");
            let text = fs::read_to_string(&path).unwrap();
            assert!(text.contains(from));
            fs::write(path, text.replace(from, to)).unwrap();
            sign(app);
        };
        type Spoil<'a> = &'a dyn Fn(&Path);
        let cant_run = |app: &Path| {
            fs::copy("/usr/bin/false", app.join("Contents/MacOS/app")).unwrap();
            sign(app);
        };
        let wrong: [(&str, Spoil, &str); 6] = [
            ("id", &|app| info(app, ID, "test.zekktris.other"), "another app"),
            ("version", &|app| info(app, "2.0.1", "2.0.2"), "another version"),
            ("changed", &|app| fs::write(app.join("Contents/Resources/mark"), "bad").unwrap(), "codesign"),
            ("unsigned", &|app| drop(fs::remove_dir_all(app.join("Contents/_CodeSignature"))), "codesign"),
            ("no-zip", &|app| fs::remove_dir_all(app).unwrap(), "ditto"),
            ("cant-run", &cant_run, "app: exit status: 1"),
        ];
        for (name, change, why) in wrong {
            let (app, done) = exchanged(name, change);
            let error = done.expect_err(name).to_string();
            assert!(error.contains(why), "{name}: {error}");
            // The log gets it, and people hand that to others.
            assert!(!error.contains('/'), "{error}");
            assert_eq!(mark(&app), "old", "{name}");
            assert!(!beside(&app).exists(), "{name}");
            fs::remove_dir_all(app.parent().unwrap()).unwrap();
        }
    }

    #[test]
    fn where_nothing_may_be_written_the_old_one_stays() {
        let folder = folder("locked");
        let old = folder.join("Zekktris.app");
        app(&old, ID, "2.0.0", "old");
        let lock = |mode: u32| fs::set_permissions(&folder, std::os::unix::fs::PermissionsExt::from_mode(mode)).unwrap();
        lock(0o500);
        let done = exchange(&old, Path::new("/nowhere.zip"), Version::read("2.0.1").unwrap());
        lock(0o700);
        assert_eq!(done.unwrap_err().kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(mark(&old), "old");
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn whoever_signed_an_app_is_known() {
        assert_eq!(whoever_signed(Path::new("/System/Applications/Calculator.app")).unwrap().unwrap(), "identifier \"com.apple.calculator\" and anchor apple");
        let folder = folder("nobody");
        app(&folder.join(APP), ID, "2.0.0", "");
        assert_eq!(whoever_signed(&folder.join(APP)).unwrap(), None);
        fs::remove_dir_all(folder).unwrap();
    }

    /// A server for one question. It answers with this and then, if `more`, goes on for ten seconds, or until whoever
    /// asked hangs up. Never without end: if nobody hangs up, the disk fills.
    fn serve(answer: &'static str, more: bool) -> String {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}/a.zip", server.local_addr().unwrap());
        thread::spawn(move || {
            let (mut asks, _) = server.accept().unwrap();
            for line in BufReader::new(asks.try_clone().unwrap()).lines() {
                if line.unwrap().is_empty() {
                    break;
                }
            }
            asks.write_all(answer.as_bytes()).unwrap();
            for _ in 0..if more { 2000 } else { 0 } {
                if asks.write_all(&[7; 4096]).is_err() {
                    break;
                }
                thread::sleep(Duration::from_millis(5));
            }
        });
        address
    }

    #[test]
    fn a_file_is_fetched_whole_or_not_at_all() {
        let folder = folder("fetch");
        let to = folder.join("it.zip");
        fetch(&serve("HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\na program", false), &to, 9).unwrap();
        assert_eq!(fs::read_to_string(&to).unwrap(), "a program");
        fs::remove_file(&to).unwrap();
        let begun = Instant::now();
        for (answer, more) in [
            ("HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\n\r\na program", false),
            ("HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\na program", false),
            ("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\na program?", false),
            ("HTTP/1.1 200 OK\r\nContent-Length: 8\r\n\r\na progra", false),
            ("HTTP/1.1 200 OK\r\n\r\n", true),
        ] {
            let error = fetch(&serve(answer, more), &to, 9).expect_err(answer);
            assert!(!to.exists(), "{error}");
        }
        assert!(begun.elapsed() < Duration::from_secs(5), "it didn't hang up");
        assert!(fetch("http://127.0.0.1:9/a.zip", &to, 9).is_err());
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn a_server_that_talks_without_end_isnt_listened_to() {
        let begun = Instant::now();
        assert_eq!(super::super::get(&serve("HTTP/1.1 200 OK\r\n\r\n", true)), Err(NoReply::Unreachable));
        assert!(begun.elapsed() < Duration::from_secs(5), "it didn't hang up");
    }
}
