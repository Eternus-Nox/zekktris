//! A newer version on Windows: how somebody hears of it, how it comes here, and how it takes the place of the app that runs.

use super::{BAR, aside, asked, before_this_one, close, last_address, parts, question_is_there, registry, split, status, unless_empty, with_com};
use std::ffi::c_void;
use std::io::{self, Write};
use std::process::Command;
use std::sync::Mutex;
use std::sync::atomic::{AtomicIsize, Ordering};
use std::{env, fs, path::Path, thread, time::Duration};
use tao::window::Window;
use url::Url;
use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, WPARAM};
use windows::Win32::System::Threading::{OpenMutexW, SYNCHRONIZATION_SYNCHRONIZE};
use windows::Win32::UI::Controls::*;
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::{ASFW_ANY, AllowSetForegroundWindow, SW_SHOWNORMAL};
use windows::core::{HRESULT, HSTRING, PCWSTR, w};
use zekktris_desktop::config::Colour;
use zekktris_desktop::update::Version;

// ── Words ──
//
// They look as in the Electron app, and belong to no window as there: they also come while the app is closed, and nothing
// waits for an answer.

/// The dialog that is open.
static OPEN: AtomicIsize = AtomicIsize::new(0);

/// What the buttons of ours have as their numbers, beginning with this one. Windows' own have lower ones.
const FIRST: i32 = 100;

pub fn ask_to_update(_: &Window, text: &str, done: impl FnOnce(bool) + 'static) {
    show("Update ready", split(text), &["Restart now", "Later"], done);
}

/// What came of it when somebody looked for a newer version.
pub fn say_about_updates(_: &Window, text: &str) {
    show("Zekktris", ("", text), &[], |_| {});
}

/// Without buttons of its own it has one that says "OK". `done` hears whether the first one was pressed.
fn show(title: &str, (heading, text): (&str, &str), buttons: &'static [&'static str], done: impl FnOnce(bool) + 'static) {
    static TURN: Mutex<()> = Mutex::new(());
    #[cfg(feature = "stand-in")]
    super::stand_in::says(&[heading, text]);
    let (title, heading, text) = (HSTRING::from(title), HSTRING::from(heading), HSTRING::from(text));
    let Colour(red, green, blue) = BAR.get();
    let show = move || {
        let _turn = TURN.lock();
        let labels: Vec<HSTRING> = buttons.iter().map(|&label| label.into()).collect();
        let numbered = labels.iter().zip(FIRST..);
        let buttons: Vec<TASKDIALOG_BUTTON> =
            numbered.map(|(label, number)| TASKDIALOG_BUTTON { nButtonID: number, pszButtonText: PCWSTR(label.as_ptr()) }).collect();
        let dialog = TASKDIALOGCONFIG {
            cbSize: size_of::<TASKDIALOGCONFIG>() as u32,
            // Esc is "later".
            dwFlags: TDF_ALLOW_DIALOG_CANCELLATION | TDF_SIZE_TO_CONTENT | TDF_USE_COMMAND_LINKS,
            dwCommonButtons: if buttons.is_empty() { TDCBF_OK_BUTTON } else { TASKDIALOG_COMMON_BUTTON_FLAGS(0) },
            pszWindowTitle: PCWSTR(title.as_ptr()),
            Anonymous1: TASKDIALOGCONFIG_0 { pszMainIcon: TD_INFORMATION_ICON },
            pszMainInstruction: unless_empty(&heading),
            pszContent: unless_empty(&text),
            cButtons: buttons.len() as u32,
            pButtons: buttons.as_ptr(),
            pfCallback: Some(is_open),
            lpCallbackData: i32::from_le_bytes([red, green, blue, 0]) as isize,
            ..Default::default()
        };
        let mut pressed = 0;
        // SAFETY: texts and buttons live until the dialog is closed, and that is when the call is over.
        let shown = unsafe { TaskDialogIndirect(&dialog, Some(&mut pressed), None, None) };
        shown.is_ok() && pressed == FIRST
    };
    // One is enough. Somebody may have left the one before it open, hours ago.
    close(HWND(OPEN.load(Ordering::Relaxed) as *mut c_void));
    aside(show, done);
}

unsafe extern "system" fn is_open(dialog: HWND, what: TASKDIALOG_NOTIFICATIONS, a: WPARAM, b: LPARAM, bar: isize) -> HRESULT {
    match what {
        TDN_CREATED => OPEN.store(dialog.0 as isize, Ordering::Relaxed),
        TDN_DESTROYED => OPEN.store(0, Ordering::Relaxed),
        _ => {}
    }
    // SAFETY: passes on what came.
    unsafe { question_is_there(dialog, what, a, b, bar) }
}

/// For a test.
#[cfg(feature = "stand-in")]
pub fn open_dialog() -> Option<HWND> {
    Some(OPEN.load(Ordering::Relaxed)).filter(|open| *open != 0).map(|open| HWND(open as *mut c_void))
}

// ── The installer ──

/// Fetches a file of this size. WinHTTP gives up when nothing comes for ten seconds. Not for the main thread.
pub fn fetch(address: &str, to: &Path, size: u64) -> io::Result<()> {
    let mut file = fs::File::create(to)?;
    let mut left = size;
    let arrived = asked(address, |request| {
        // Also not from another place, whoever leads there.
        let good = status(request)? == 200 && Url::parse(&last_address(request)?) == Url::parse(address);
        parts(request, |part| {
            // More is coming than was said. That is another file, and it may never end.
            let fits = part.len() as u64 <= left;
            left = left.saturating_sub(part.len() as u64);
            good && fits && file.write_all(part).is_ok()
        })
    });
    let arrived = arrived.map_err(|why| io::Error::other(format!("{why:?}")))?;
    if arrived && left == 0 { file.sync_all() } else { Err(io::Error::other("it isn't the file that was asked for")) }
}

/// Starts the installer and leaves the rest to it. It waits until this program has ended, exchanges everything, and
/// starts the new one with `--updated`.
pub fn take(installer: &Path, _: Version) -> io::Result<()> {
    const HOW: [&str; 3] = ["--updated", "/S", "--force-run"];
    if is_guarded() {
        as_administrator(installer, &HOW.join(" "))?;
    } else {
        Command::new(installer).args(HOW).spawn()?;
    }
    let_the_next_come_forward();
    Ok(())
}

/// Whether the app is there for everybody on this computer. Then Windows asks for an administrator before it can be
/// replaced. The installer writes down where it is.
pub fn is_guarded() -> bool {
    let place = registry::text(registry::HKEY_LOCAL_MACHINE, r"Software\c066b0b5-61e5-5f1d-af63-a8bed8e4367e", "InstallLocation");
    place.zip(env::current_exe().ok()).is_some_and(|(place, program)| program.starts_with(place))
}

/// Starts this program when an administrator has said yes. The app is still there meanwhile, and goes on if they don't.
fn as_administrator(program: &Path, how: &str) -> io::Result<()> {
    let (program, how) = (HSTRING::from(program), HSTRING::from(how));
    with_com(|| {
        // SAFETY: both texts live until the call is over.
        let it = unsafe { ShellExecuteW(None, w!("runas"), &program, &how, None, SW_SHOWNORMAL) };
        // Up to this number it is an error.
        if it.0 as usize > 32 { Ok(()) } else { Err(io::Error::last_os_error()) }
    })
}

/// Somebody has just clicked on something here, or on this program. So the one that takes its place may come to the front
/// as this one could, unless they go on with something else meanwhile.
fn let_the_next_come_forward() {
    // SAFETY: hands on a right of this program. If it has none, nothing happens.
    let _ = unsafe { AllowSetForegroundWindow(ASFW_ANY) };
}

/// Whether an installer of ours is at work and about to replace this program. Windows knows it by the `guid` in
/// pack/windows/installer.yml for as long as it runs.
pub fn is_being_replaced() -> bool {
    let is = is_at_work(w!("c066b0b5-61e5-5f1d-af63-a8bed8e4367e"));
    if is {
        let_the_next_come_forward();
    }
    is
}

/// It needs a moment until Windows knows of it. And one that has failed starts the app again, and is about to end.
fn is_at_work(name: PCWSTR) -> bool {
    let is = || {
        // SAFETY: asks for something by a name that lives until the call is over, and gives it back.
        unsafe { OpenMutexW(SYNCHRONIZATION_SYNCHRONIZE, false, name).map(|it| CloseHandle(it)) }.is_ok()
    };
    let stays = |so: bool, tenths: u32| {
        (0..tenths).all(|_| {
            let stays = is() == so;
            if stays {
                thread::sleep(Duration::from_millis(100));
            }
            stays
        })
    };
    !stays(false, 5) && stays(true, 10)
}

/// Deletes what stays of an update besides our own: each installer puts a copy of itself away for the updater of the
/// Electron app, and that one keeps what it has loaded. Nobody needs them any more.
pub fn tidy() {
    let all = env::var_os("LOCALAPPDATA").filter(|_| before_this_one().is_some());
    let Some(folder) = all.map(|all| Path::new(&all).join("zekktris-desktop-updater")) else { return };
    let is_gone = move || fs::remove_dir_all(&folder).is_ok() || !folder.exists();
    if !is_gone() {
        // The installer that has just started this program is about to end.
        thread::spawn(move || {
            (0..60).any(|_| {
                thread::sleep(Duration::from_millis(500));
                is_gone()
            })
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::System::Threading::CreateMutexW;

    /// Whether one counts that Windows knows from this moment to that one, in milliseconds.
    fn counts(from: u64, to: u64) -> bool {
        let name = HSTRING::from(format!("zekktris-{from}-{to}-{}", std::process::id()));
        let works = name.clone();
        let installer = thread::spawn(move || {
            thread::sleep(Duration::from_millis(from));
            // SAFETY: the name lives until the call is over, and the handle is given back once.
            unsafe {
                let it = CreateMutexW(None, false, &works).unwrap();
                thread::sleep(Duration::from_millis(to - from));
                CloseHandle(it).unwrap();
            }
        });
        let is = is_at_work(PCWSTR(name.as_ptr()));
        installer.join().unwrap();
        is
    }

    #[test]
    fn an_installer_counts_as_soon_as_it_has_begun_and_as_long_as_it_stays() {
        assert!(counts(0, 2_500));
        assert!(counts(200, 2_500));
        assert!(!counts(0, 400), "it has failed");
        assert!(!counts(2_000, 2_100), "there is none");
    }
}
