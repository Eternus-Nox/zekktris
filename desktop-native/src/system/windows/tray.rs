//! The icon beside the clock, and its menu.

use super::pictures::{BUILT_IN, Icon, Picture};
use super::{drawn, hidden_window};
use std::cell::RefCell;
use std::ffi::c_void;
use std::rc::Rc;
use std::sync::LazyLock;
use std::sync::atomic::{AtomicIsize, Ordering::Relaxed};
use windows::Win32::Foundation::*;
use windows::Win32::UI::HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi};
use windows::Win32::UI::Shell::*;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::core::{HSTRING, Result, w};
use zekktris_desktop::bridge::Icons;
use zekktris_desktop::menu::{self, Choice, Entry};

/// Hears of the clicks.
pub struct Tray(HWND);

/// Windows gives a window's procedure nothing but numbers, so what it needs lies here.
struct Shown {
    tell: Rc<dyn Fn(Choice)>,
    entries: Vec<Entry>,
    unread: u32,
    /// What Windows shows right now.
    drawn: Option<Icon>,
}

thread_local! {
    static SHOWN: RefCell<Option<Shown>> = const { RefCell::new(None) };
}

/// The window of `Tray`, for other threads.
static WINDOW: AtomicIsize = AtomicIsize::new(0);

/// The Electron app's icon has the same number. By it and by the place of the exe Windows remembers whether somebody
/// wants to see the icon all the time.
const NUMBER: u32 = 3;
const CLICKED: u32 = WM_APP;
/// Where there is no taskbar yet, as in the first seconds after the login, it tries again this often.
const AGAIN: u32 = 2_000;

/// Said to everybody when the taskbar is new. All icons are gone then.
static NEW_TASKBAR: LazyLock<u32> = LazyLock::new(|| {
    // SAFETY: hands over a name that lives forever.
    unsafe { RegisterWindowMessageW(w!("TaskbarCreated")) }
});

impl Tray {
    /// What somebody chooses goes to `tell`.
    pub fn new(tell: impl Fn(Choice) + 'static) -> Tray {
        SHOWN.set(Some(Shown { tell: Rc::new(tell), entries: vec![], unread: 0, drawn: None }));
        let window = hidden_window(w!("ZekktrisTray"), None, heard);
        WINDOW.store(window.0 as isize, Relaxed);
        put(window);
        Tray(window)
    }

    /// The menu is made of them when somebody opens it.
    pub fn fill(&self, entries: &[Entry]) {
        change(|shown| shown.entries = entries.to_vec());
    }

    /// On Windows this icon has the same colours in every theme, as in the Electron app.
    pub fn show_icons(&self, _: &Icons) {}

    /// The icon stays as it is, as in the Electron app. The number stands in the words that come beside the mouse.
    pub fn show_unread(&self, count: u32) {
        change(|shown| shown.unread = count);
        put(self.0);
    }
}

/// Otherwise the icon stays until somebody moves the mouse over it.
impl Drop for Tray {
    fn drop(&mut self) {
        // SAFETY: both go by what was made in `new`.
        unsafe {
            let _ = Shell_NotifyIconW(NIM_DELETE, &about(self.0));
            let _ = DestroyWindow(self.0);
        }
        SHOWN.set(None);
    }
}

/// The program is in front from now on, also while its big window isn't there yet.
pub fn come_forward() {
    // SAFETY: a window that is gone is refused.
    let _ = unsafe { SetForegroundWindow(HWND(WINDOW.load(Relaxed) as *mut c_void)) };
}

fn change(how: impl FnOnce(&mut Shown)) {
    SHOWN.with_borrow_mut(|shown| shown.as_mut().map(how));
}

extern "system" fn heard(window: HWND, message: u32, at: WPARAM, what: LPARAM) -> LRESULT {
    /// The same as `NIN_SELECT`, but with a key.
    const BY_KEY: u32 = NIN_SELECT | NINF_KEY;
    match message {
        CLICKED if trace(what.0 as u32 & 0xffff) => match what.0 as u32 & 0xffff {
            NIN_SELECT | BY_KEY => choose(Choice::Open),
            // The right button, or its key. Two numbers in one: where on the screen.
            WM_CONTEXTMENU => open_menu(window, POINT { x: (at.0 as i16).into(), y: ((at.0 >> 16) as i16).into() }),
            _ => {}
        },
        // The second one: the screen has another scale now, and the icon is as sharp as it is drawn.
        WM_TIMER | WM_DPICHANGED => put(window),
        // Nobody can see this window. So it is an installer that wants to replace the program (pack/windows/installer.nsh).
        WM_CLOSE => choose(Choice::Quit),
        _ if message == *NEW_TASKBAR => put(window),
        // SAFETY: passes on what came.
        _ => return drawn::answer(message, what).unwrap_or_else(|| unsafe { DefWindowProcW(window, message, at, what) }),
    }
    LRESULT(0)
}

fn choose(choice: Choice) {
    if let Some(tell) = SHOWN.with_borrow(|shown| shown.as_ref().map(|shown| shown.tell.clone())) {
        tell(choice);
    }
}

// ── The icon ──

/// By which Windows knows the icon.
fn about(window: HWND) -> NOTIFYICONDATAW {
    NOTIFYICONDATAW { cbSize: size_of::<NOTIFYICONDATAW>() as u32, hWnd: window, uID: NUMBER, ..Default::default() }
}

/// Puts the icon there, or changes the one that is there.
fn put(window: HWND) {
    // SAFETY: asks about the window, and how wide a small icon is on its screen.
    let wide = unsafe { GetSystemMetricsForDpi(SM_CXSMICON, GetDpiForWindow(window)) } as u32;
    let Some(unread) = SHOWN.with_borrow(|shown| shown.as_ref().map(|shown| shown.unread)) else { return };
    let (icon, tip) = (Picture::of(BUILT_IN, wide).and_then(|picture| picture.icon()), menu::tip(unread));
    let mut is = about(window);
    is.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP | NIF_SHOWTIP;
    is.uCallbackMessage = CLICKED;
    is.hIcon = icon.as_ref().map(|icon| icon.0).unwrap_or_default();
    // The last place stays free: the text ends with a zero.
    for (place, letter) in is.szTip[..127].iter_mut().zip(tip.encode_utf16()) {
        *place = letter;
    }
    is.Anonymous.uVersion = NOTIFYICON_VERSION_4;
    // SAFETY: a value that says itself how large it is, and the icon in it outlives the calls. A timer belongs to this window.
    unsafe {
        // Windows may have added it although it didn't answer in time. So first this.
        let there = Shell_NotifyIconW(NIM_MODIFY, &is).as_bool()
            || Shell_NotifyIconW(NIM_ADD, &is).as_bool() && Shell_NotifyIconW(NIM_SETVERSION, &is).as_bool();
        if there {
            let _ = KillTimer(Some(window), 1);
        } else {
            SetTimer(Some(window), 1, AGAIN, None);
        }
    }
    change(|shown| shown.drawn = icon);
}

// ── The menu ──

struct Menu(HMENU);

impl Drop for Menu {
    fn drop(&mut self) {
        // SAFETY: it was made here, and it isn't open any more.
        let _ = unsafe { DestroyMenu(self.0) };
    }
}

impl Menu {
    /// Each entry has its place in the list as its number, beginning with 1: 0 means that nothing was chosen.
    fn of(entries: &[Entry]) -> Result<Menu> {
        // SAFETY: each text lives until the menu has its own copy.
        unsafe {
            let menu = Menu(CreatePopupMenu()?);
            for (n, entry) in entries.iter().enumerate() {
                match entry {
                    Entry::Line => AppendMenuW(menu.0, MF_SEPARATOR, 0, None)?,
                    Entry::Item { label, ticked, .. } => {
                        let tick = if *ticked == Some(true) { MF_CHECKED } else { MF_UNCHECKED };
                        // One alone would be taken away, and the letter after it underlined.
                        AppendMenuW(menu.0, MF_STRING | tick, n + 1, &HSTRING::from(label.replace('&', "&&")))?;
                    }
                }
            }
            Ok(menu)
        }
    }
}

fn open_menu(window: HWND, at: POINT) {
    let entries = SHOWN.with_borrow(|shown| shown.as_ref().map(|shown| shown.entries.clone())).unwrap_or_default();
    let Ok(menu) = Menu::of(&entries) else { return };
    // Whoever has set Windows to high contrast has chosen all colours for themselves.
    if !super::has_strong_contrasts() {
        let _ = drawn::dress(menu.0, at, &entries);
    }
    let how = TPM_RETURNCMD | TPM_NONOTIFY | TPM_RIGHTBUTTON | TPM_BOTTOMALIGN | TPM_VERTICAL;
    // It may not lie over this line above the mouse. So it opens to the right of it, and to the left where there is no room.
    let line = RECT { left: at.x - 1, top: at.y - 2_000, right: at.x, bottom: at.y };
    let beside = TPMPARAMS { cbSize: size_of::<TPMPARAMS>() as u32, rcExclude: line };
    // SAFETY: menu and window are there until the call is over, and that is when the menu is closed.
    let chosen = unsafe {
        // Otherwise a click elsewhere doesn't close it.
        let _ = SetForegroundWindow(window);
        let chosen = TrackPopupMenuEx(menu.0, how.0, at.x, at.y, window, Some(&beside)).0;
        // And the next time it would close at once. Microsoft asks for both.
        let _ = PostMessageW(Some(window), WM_NULL, WPARAM(0), LPARAM(0));
        chosen
    };
    drop(menu);
    drawn::done();
    if let Some(Entry::Item { choice, .. }) = entries.get((chosen as usize).wrapping_sub(1)) {
        choose(*choice);
    }
}

/// What a test looks at and chooses. That the real icon is there and can be clicked, another one tries.
#[cfg(feature = "stand-in")]
impl Tray {
    /// Read from the menu itself: "✓ " before what is ticked, "-" for a line.
    pub fn lines(&self) -> Vec<String> {
        let entries = SHOWN.with_borrow(|shown| shown.as_ref().map(|shown| shown.entries.clone())).unwrap_or_default();
        let menu = Menu::of(&entries).expect("Windows makes a menu");
        // SAFETY: asks for what is in the menu, and writes into `text`, which is as long as it says.
        unsafe {
            (0..GetMenuItemCount(Some(menu.0)).max(0) as u32)
                .map(|n| {
                    let state = MENU_ITEM_FLAGS(GetMenuState(menu.0, n, MF_BYPOSITION));
                    let mut text = [0; 200];
                    let long = GetMenuStringW(menu.0, n, Some(&mut text), MF_BYPOSITION).max(0) as usize;
                    let label = String::from_utf16_lossy(&text[..long]).replace("&&", "&");
                    if state.contains(MF_SEPARATOR) { "-".to_owned() } else if state.contains(MF_CHECKED) { format!("✓ {label}") } else { label }
                })
                .collect()
        }
    }

    pub fn choose(&self, title: &str) -> bool {
        let entries = SHOWN.with_borrow(|shown| shown.as_ref().map(|shown| shown.entries.clone())).unwrap_or_default();
        let chosen = entries.iter().find_map(|entry| match entry {
            Entry::Item { label, choice, .. } if label == title => Some(*choice),
            _ => None,
        });
        chosen.map(choose).is_some()
    }
}

/// For now.
fn trace(what: u32) -> bool {
    use std::io::Write;
    let file = std::fs::File::options().create(true).append(true).open(super::data_folder().join("tray.txt"));
    let _ = file.and_then(|mut file| writeln!(file, "{what:x}"));
    true
}
