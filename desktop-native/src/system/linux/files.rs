//! The dialog for files on a desktop that has none for other programs. Chromium asks the desktop for it (the "portal"), and
//! where nobody answers nothing at all would happen when somebody attaches or saves a file. Whoever has put their desktop
//! together themselves often has no portal, but GTK 3 is there for other programs. Its dialog gets a process of its own,
//! this same program once more, so that GTK and Chromium don't meet.

use super::{bus, folder_for_files, gtk::from_gtk, question};
use crate::frame::event_loop::aside;
use crate::frame::window::Handle;
use serde_json::{Value, json};
use std::cell::RefCell;
use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{self, Command, ExitCode, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::{env, mem::transmute, ptr::null, ptr::null_mut, thread};

/// Started with this, the program shows one dialog, says what was chosen, and ends.
pub const CHOOSE: &str = "--choose-a-file";
const NOT_THERE: &str = "This desktop has no dialog for files\n\nInstall the package xdg-desktop-portal-gtk, then start Zekktris again.";
/// From this version on Chromium takes the desktop's own.
const WANTED: u32 = 3;

static HAS_ITS_OWN: AtomicBool = AtomicBool::new(true);

/// What a dialog is for. The numbers are GTK's.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Kind {
    Open = 0,
    Save = 1,
    Folder = 2,
}

pub struct Wish {
    pub kind: Kind,
    pub several: bool,
    /// What a new file is called at first. A folder may stand before it.
    pub name: String,
    /// What counts: what such files are called, and how their names end (".png").
    pub only: Vec<(String, Vec<String>)>,
}

thread_local! {
    /// Where somebody was last.
    static LAST: RefCell<Option<PathBuf>> = const { RefCell::new(None) };
}

/// Asks the desktop once. Until it has answered, Chromium asks it as well.
pub fn look_for_the_dialog() {
    thread::spawn(|| HAS_ITS_OWN.store(has_a_portal(), Ordering::Relaxed));
}

pub fn desktop_has_a_dialog() -> bool {
    HAS_ITS_OWN.load(Ordering::Relaxed)
}

fn has_a_portal() -> bool {
    let Some(line) = bus::desktop() else { return false };
    let what = ("org.freedesktop.portal.FileChooser", "version");
    let asked = line.call_method(
        Some("org.freedesktop.portal.Desktop"),
        "/org/freedesktop/portal/desktop",
        Some("org.freedesktop.DBus.Properties"),
        "Get",
        &what,
    );
    match asked {
        Ok(answer) => answer.body().deserialize::<zbus::zvariant::Value<'_>>().ok().and_then(|it| it.downcast::<u32>().ok()).is_some_and(|it| it >= WANTED),
        Err(zbus::Error::MethodError(..)) => false,
        // It is there, and takes its time.
        Err(_) => true,
    }
}

/// `done` gets what was chosen, which is nothing if somebody has changed their mind.
pub fn choose_files(window: Handle, wish: Wish, done: impl FnOnce(Vec<PathBuf>) + 'static) {
    let named = Path::new(&wish.name);
    let folder = named.parent().filter(|folder| folder.is_absolute()).map(Path::to_owned).or_else(|| LAST.with_borrow(Clone::clone));
    let about = json!({
        "kind": wish.kind as c_int,
        "several": wish.several,
        "name": named.file_name().map(|name| name.to_string_lossy()),
        "folder": folder.or_else(|| (wish.kind == Kind::Save).then(folder_for_files)),
        "only": wish.only,
    });
    aside(move || ask(&about), move |chosen| {
        let files = chosen.unwrap_or_else(|_| {
            question::say(window, NOT_THERE, || {});
            vec![]
        });
        if let Some(folder) = files.first().and_then(|file| file.parent()) {
            LAST.set(Some(folder.to_owned()));
        }
        done(files);
    });
}

fn ask(about: &Value) -> io::Result<Vec<PathBuf>> {
    let mut asks = Command::new(env::current_exe()?).arg(CHOOSE).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn()?;
    // It is open until somebody has chosen: the other one ends when it hears nothing more of this one.
    let mut line = asks.stdin.take();
    if let Some(line) = &mut line {
        writeln!(line, "{about}")?;
    }
    let said = asks.wait_with_output()?;
    Ok(serde_json::from_slice(&said.stdout)?)
}

// ── In the process of its own ──

pub fn show_the_dialog() -> ExitCode {
    let mut line = String::new();
    let about = io::stdin().read_line(&mut line).ok().and_then(|_| serde_json::from_str::<Value>(&line).ok());
    thread::spawn(|| {
        let _ = io::stdin().read(&mut [0]);
        process::exit(0);
    });
    let Some(files) = about.and_then(|about| dialog(&about)) else { return ExitCode::FAILURE };
    println!("{}", json!(files));
    ExitCode::SUCCESS
}

type Thing = *mut c_void;
/// How GTK gives several names.
#[repr(C)]
struct Names {
    name: *const c_char,
    next: *const Names,
}

from_gtk! {
    fn gtk_init_check(*mut c_int, *mut c_void) -> c_int;
    fn gtk_file_chooser_native_new(*const c_char, Thing, c_int, *const c_char, *const c_char) -> Thing;
    fn gtk_file_chooser_set_do_overwrite_confirmation(Thing, c_int);
    fn gtk_file_chooser_set_select_multiple(Thing, c_int);
    fn gtk_file_chooser_set_current_folder(Thing, *const c_char) -> c_int;
    fn gtk_file_chooser_set_current_name(Thing, *const c_char);
    fn gtk_file_chooser_add_filter(Thing, Thing);
    fn gtk_file_filter_new() -> Thing;
    fn gtk_file_filter_set_name(Thing, *const c_char);
    fn gtk_file_filter_add_pattern(Thing, *const c_char);
    fn gtk_native_dialog_run(Thing) -> c_int;
    fn gtk_file_chooser_get_filenames(Thing) -> *const Names;
}

/// What GTK says when somebody has chosen.
const CHOSEN: c_int = -3;

/// `None`: there is no GTK, or nobody is at the screen.
fn dialog(about: &Value) -> Option<Vec<String>> {
    let gtk = Gtk::load()?;
    let text = |it: &Value| it.as_str().and_then(|it| CString::new(it).ok());
    let kind = about["kind"].as_i64()? as c_int;
    let title = ["Open File", "Save File", "Select Folder"].get(kind as usize).and_then(|it| CString::new(*it).ok())?;
    // SAFETY: what GTK's documentation asks for: everything happens on this thread, each thing is used for what it is, the
    // texts are copied before the call is over, and the list is read while it is there. Nothing is given back: the process
    // ends right after this.
    unsafe {
        if (gtk.gtk_init_check)(null_mut(), null_mut()) == 0 {
            return None;
        }
        // Without names of ours the two buttons speak the language of the computer.
        let dialog = (gtk.gtk_file_chooser_native_new)(title.as_ptr(), null_mut(), kind, null(), null());
        (gtk.gtk_file_chooser_set_do_overwrite_confirmation)(dialog, 1);
        (gtk.gtk_file_chooser_set_select_multiple)(dialog, about["several"].as_bool().unwrap_or(false).into());
        if let Some(folder) = text(&about["folder"]) {
            (gtk.gtk_file_chooser_set_current_folder)(dialog, folder.as_ptr());
        }
        if let Some(name) = text(&about["name"]).filter(|_| kind == Kind::Save as c_int) {
            (gtk.gtk_file_chooser_set_current_name)(dialog, name.as_ptr());
        }
        for (name, patterns) in filters(&about["only"]) {
            let filter = (gtk.gtk_file_filter_new)();
            (gtk.gtk_file_filter_set_name)(filter, name.as_ptr());
            for pattern in patterns {
                (gtk.gtk_file_filter_add_pattern)(filter, pattern.as_ptr());
            }
            (gtk.gtk_file_chooser_add_filter)(dialog, filter);
        }
        let mut chosen = vec![];
        if (gtk.gtk_native_dialog_run)(dialog) == CHOSEN {
            let mut next = (gtk.gtk_file_chooser_get_filenames)(dialog);
            while let Some(Names { name, next: after }) = next.as_ref() {
                chosen.push(CStr::from_ptr(*name).to_string_lossy().into_owned());
                next = *after;
            }
        }
        Some(chosen)
    }
}

/// What somebody can choose from, and last of all every file. Nothing if everything counts anyway.
fn filters(only: &Value) -> Vec<(CString, Vec<CString>)> {
    let only: Vec<(String, Vec<String>)> = serde_json::from_value(only.clone()).unwrap_or_default();
    let mut all: Vec<_> = only.into_iter().map(|(name, ends)| (name, ends.iter().map(|end| pattern(end)).collect::<Vec<_>>())).collect();
    all.retain(|(_, patterns)| !patterns.is_empty());
    if !all.is_empty() {
        all.push(("All Files".into(), vec!["*".into()]));
    }
    let text = |it: String| CString::new(it).unwrap_or_default();
    all.into_iter().map(|(name, patterns)| (text(name), patterns.into_iter().map(text).collect())).collect()
}

/// GTK tells large letters from small ones.
fn pattern(end: &str) -> String {
    let letter = |it: char| if it.is_ascii_alphabetic() { format!("[{}{}]", it.to_ascii_lowercase(), it.to_ascii_uppercase()) } else { it.to_string() };
    format!("*{}", end.chars().map(letter).collect::<String>())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_counts_ends_like_this_in_large_letters_too() {
        assert_eq!(pattern(".mp4"), "*.[mM][pP]4");
        let all = filters(&json!([["Pictures", [".png"]], ["nothing known", []]]));
        assert_eq!(all, [(c"Pictures".into(), vec![c"*.[pP][nN][gG]".into()]), (c"All Files".into(), vec![c"*".into()])]);
        assert_eq!(filters(&json!([])), []);
    }
}
