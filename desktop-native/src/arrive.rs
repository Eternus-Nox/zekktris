//! Windows only: the first start after the app of Electron, which people had before this one. It takes along which server
//! somebody uses, that they are signed in there, and what the website has stored. Goes when nobody comes from there any more.
//!
//! Both browsers are Chromium, and ours reads the files of the other one. So they are copied before ours starts for the
//! first time. The old folder stays as it was for a month, for whoever goes back.

use std::time::{Duration, SystemTime};
use std::{fs, io, path::Path};

const SETTINGS: &str = "zekktris-desktop.json";
/// Where the browser of this app keeps everything, below its own folder.
const BROWSER: &str = "EBWebView";
/// A copy that isn't finished yet. An earlier start may have ended in the middle of it.
const UNFINISHED: &str = "arriving";
/// Who is signed in, and what the website remembers.
const COOKIES: [&str; 2] = ["Network/Cookies", "Network/Cookies-journal"];
const STORED: &str = "Local Storage/leveldb";
/// For so long the old folder waits for somebody who goes back.
const WAITS: Duration = Duration::from_secs(30 * 24 * 60 * 60);

/// `from` is the folder of the other app, `to` that of this one. Gives what is to be written down, if anything was done.
pub fn arrive(from: &Path, to: &Path) -> Option<String> {
    let was_used = from.join(SETTINGS).is_file() || from.join(COOKIES[0]).is_file();
    if !was_used || to.join(SETTINGS).exists() || to.join(BROWSER).exists() {
        return None;
    }
    // Without what the browser stored they sign in once more. Settings are missing where nobody ever changed any.
    let stored = stored(from, to);
    let settings = fs::copy(from.join(SETTINGS), to.join(SETTINGS)).map(drop);
    let said = |it: io::Result<()>| it.map_or_else(|error| format!("no ({error})"), |()| "yes".to_owned());
    Some(format!("from the app before this one: sign-in {}, settings {}", said(stored), said(settings)))
}

/// All or nothing: half of it would be worse than an empty browser.
fn stored(from: &Path, to: &Path) -> io::Result<()> {
    let unfinished = to.join(UNFINISHED);
    let done = copy(from, &unfinished).and_then(|()| fs::rename(&unfinished, to.join(BROWSER)));
    let _ = fs::remove_dir_all(&unfinished);
    done
}

fn copy(from: &Path, unfinished: &Path) -> io::Result<()> {
    let _ = fs::remove_dir_all(unfinished);
    let profile = unfinished.join("Default");
    fs::create_dir_all(profile.join("Network"))?;
    fs::create_dir_all(profile.join(STORED))?;
    for file in COOKIES.iter().filter(|file| from.join(file).exists()) {
        fs::copy(from.join(file), profile.join(file))?;
    }
    for file in fs::read_dir(from.join(STORED))?.collect::<io::Result<Vec<_>>>()? {
        // The other browser holds this one to say that the folder is its own.
        if file.file_name() != "LOCK" && file.file_type()?.is_file() {
            fs::copy(file.path(), profile.join(STORED).join(file.file_name()))?;
        }
    }
    Ok(())
}

/// Takes the folder of the other app away when people left it a month ago and haven't used it since. Gives what is to be
/// written down, if anything was done.
pub fn clear_away(from: &Path, to: &Path, now: SystemTime) -> Option<String> {
    let long_ago = |time: io::Result<SystemTime>| time.is_ok_and(|it| now.duration_since(it).is_ok_and(|since| since > WAITS));
    let left = fs::metadata(to.join(BROWSER)).and_then(|browser| browser.created());
    // Whenever that app runs it writes into some of the files that lie right there.
    let mut files = fs::read_dir(from).ok()?.flatten().filter_map(|it| it.metadata().ok()).filter(fs::Metadata::is_file);
    if !long_ago(left) || !files.all(|file| long_ago(file.modified())) {
        return None;
    }
    Some(match fs::remove_dir_all(from) {
        Ok(()) => "the folder of the app before this one is gone".to_owned(),
        Err(error) => format!("the folder of the app before this one stays: {error}"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    /// Two folders for one test: what the other app has left, and an empty one.
    fn folders(name: &str) -> (PathBuf, PathBuf) {
        let all = std::env::temp_dir().join(format!("zekktris-arrive-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&all);
        let (from, to) = (all.join("zekktris-desktop"), all.join("new"));
        for folder in [from.join("Network"), from.join(STORED).join("lost"), to.clone()] {
            fs::create_dir_all(folder).unwrap();
        }
        for (file, text) in [
            (SETTINGS, r#"{"serverUrl":"https://chat.example.com"}"#),
            ("Network/Cookies", "who is signed in"),
            ("Local Storage/leveldb/000003.log", "what is stored"),
            ("Local Storage/leveldb/LOCK", ""),
        ] {
            fs::write(from.join(file), text).unwrap();
        }
        (from, to)
    }
    fn read(file: PathBuf) -> String {
        fs::read_to_string(file).unwrap_or_default()
    }
    fn forget(from: &Path) {
        fs::remove_dir_all(from.parent().unwrap()).unwrap();
    }

    #[test]
    fn everything_comes_along_and_the_old_folder_stays() {
        let (from, to) = folders("all");
        assert_eq!(arrive(&from, &to).unwrap(), "from the app before this one: sign-in yes, settings yes");
        let profile = to.join("EBWebView/Default");
        assert_eq!(read(profile.join("Network/Cookies")), "who is signed in");
        assert_eq!(read(profile.join("Local Storage/leveldb/000003.log")), "what is stored");
        assert!(!profile.join("Local Storage/leveldb/LOCK").exists());
        assert!(read(to.join(SETTINGS)).contains("chat.example.com"));
        assert!(!to.join(UNFINISHED).exists());
        assert_eq!(read(from.join("Network/Cookies")), "who is signed in");
        forget(&from);
    }

    #[test]
    fn it_happens_once_and_never_over_something_newer() {
        let (from, to) = folders("once");
        assert!(arrive(&from, &to).is_some());
        fs::write(to.join(SETTINGS), "newer").unwrap();
        assert_eq!(arrive(&from, &to), None);
        assert_eq!(read(to.join(SETTINGS)), "newer");
        // Somebody who began with this app, and had the other one long ago.
        fs::remove_file(to.join(SETTINGS)).unwrap();
        assert_eq!(arrive(&from, &to), None);
        forget(&from);
    }

    #[test]
    fn nobody_has_to_have_changed_a_setting() {
        let (from, to) = folders("plain");
        fs::remove_file(from.join(SETTINGS)).unwrap();
        assert!(arrive(&from, &to).unwrap().contains("sign-in yes, settings no ("));
        assert_eq!(read(to.join("EBWebView/Default/Network/Cookies")), "who is signed in");
        assert_eq!(arrive(&from, &to), None);
        forget(&from);
    }

    #[test]
    fn nobody_comes_from_anywhere() {
        let (from, to) = folders("nobody");
        fs::remove_file(from.join(SETTINGS)).unwrap();
        fs::remove_file(from.join(COOKIES[0])).unwrap();
        assert_eq!(arrive(&from, &to), None);
        assert_eq!(fs::read_dir(&to).unwrap().count(), 0);
        forget(&from);
    }

    #[test]
    fn without_the_sign_in_the_server_still_comes_along() {
        let (from, to) = folders("half");
        fs::remove_dir_all(from.join(STORED)).unwrap();
        // What an earlier start has left in the middle of it.
        fs::create_dir_all(to.join(UNFINISHED).join("Default")).unwrap();
        let said = arrive(&from, &to).unwrap();
        assert!(said.contains("sign-in no (") && said.ends_with("settings yes"), "{said}");
        assert!(!to.join(BROWSER).exists() && !to.join(UNFINISHED).exists());
        assert!(to.join(SETTINGS).exists());
        forget(&from);
    }

    const DAY: Duration = Duration::from_secs(24 * 60 * 60);

    #[test]
    fn a_month_later_nothing_is_left_of_the_other_app() {
        let (from, to) = folders("month");
        let now = SystemTime::now();
        // They never came from there.
        assert_eq!(clear_away(&from, &to, now + 31 * DAY), None);
        arrive(&from, &to).unwrap();
        assert_eq!(clear_away(&from, &to, now + 29 * DAY), None);
        assert_eq!(read(from.join("Network/Cookies")), "who is signed in");
        assert!(clear_away(&from, &to, now + 31 * DAY).unwrap().ends_with("is gone"));
        assert!(!from.exists());
        assert_eq!(read(to.join("EBWebView/Default/Network/Cookies")), "who is signed in");
        assert_eq!(clear_away(&from, &to, now + 32 * DAY), None);
        forget(&from);
    }

    #[test]
    fn whoever_went_back_to_the_other_app_keeps_it() {
        let (from, to) = folders("back");
        let now = SystemTime::now();
        arrive(&from, &to).unwrap();
        fs::File::options().write(true).open(from.join(SETTINGS)).unwrap().set_modified(now + 10 * DAY).unwrap();
        assert_eq!(clear_away(&from, &to, now + 39 * DAY), None);
        assert!(from.join("Network/Cookies").exists());
        assert!(clear_away(&from, &to, now + 41 * DAY).is_some());
        forget(&from);
    }
}
