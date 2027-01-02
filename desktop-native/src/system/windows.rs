//! Windows. Everything here belongs to the main thread, except `get`, `fetch` and `Door`. What fills a file of its own
//! lies in the folder with the same name.

mod computer;
mod drawn;
mod login;
mod notes;
mod pictures;
mod registry;
mod taskbar;
mod tray;
mod update;

use super::split;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::ffi::{OsStr, c_void};
use std::fs::{self, File};
use std::io::{self, Write};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::process::{self, Command};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, mpsc};
use std::time::{Duration, Instant};
use std::{env, ptr, thread};
use tao::dpi::{LogicalSize, PhysicalPosition, PhysicalSize};
use tao::event_loop::EventLoop;
use tao::monitor::MonitorHandle;
use tao::platform::windows::{IconExtWindows, MonitorHandleExtWindows, WindowBuilderExtWindows, WindowExtWindows};
use tao::window::{Icon, ResizeDirection, Window, WindowBuilder};
use url::Url;
use webview2_com::Microsoft::Web::WebView2::Win32::GetAvailableCoreWebView2BrowserVersionString;
use webview2_com::take_pwstr;
use windows::Win32::Foundation::*;
use windows::Win32::Globalization::{ISpellCheckerFactory, SpellCheckerFactory};
use windows::Win32::Graphics::Dwm::{
    DWMWA_BORDER_COLOR, DWMWA_CAPTION_COLOR, DWMWA_USE_IMMERSIVE_DARK_MODE, DWMWINDOWATTRIBUTE, DwmSetWindowAttribute,
};
use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, HMONITOR, MONITORINFO};
use windows::Win32::Networking::WinHttp::*;
use windows::Win32::Storage::FileSystem::{FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_INBOUND, ReadFile, SECURITY_IDENTIFICATION};
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoCreateInstance, CoInitializeEx, CoUninitialize,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, GetNamedPipeServerProcessId, PIPE_REJECT_REMOTE_CLIENTS,
    PeekNamedPipe,
};
use windows::Win32::System::SystemServices::APPCOMMAND_ID;
use windows::Win32::UI::Accessibility::{HCF_HIGHCONTRASTON, HIGHCONTRASTW};
use windows::Win32::UI::Controls::*;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, INPUT, INPUT_MOUSE, IsWindowEnabled, SendInput, SetFocus, VK_LBUTTON, VK_RBUTTON,
};
use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
use windows::Win32::UI::Shell::{
    DefSubclassProc, FOS_FORCEFILESYSTEM, FileSaveDialog, IFileSaveDialog, IShellItem, SHCreateItemFromParsingName,
    SIGDN_FILESYSPATH, SetCurrentProcessExplicitAppUserModelID, SetWindowSubclass, ShellExecuteW,
};
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::core::{HRESULT, HSTRING, PCWSTR, PWSTR, w};
use zekktris_desktop::app::Start;
use zekktris_desktop::bridge::Edge;
use zekktris_desktop::config::{Colour, Point, Screen, Size, Theme};
use zekktris_desktop::menu::Choice;
use zekktris_desktop::once::{self, LONGEST, PATIENCE};
use zekktris_desktop::server::{LONGEST_REPLY, NoReply, Reply};

pub use computer::{read_computer, stay_awake, watch_computer};
pub use login::{start_at_login, started_at_login, starts_at_login};
pub use notes::Notes;
pub use taskbar::{ask_for_a_look, show_icons, show_unread};
pub use tray::Tray;
pub use update::{fetch, take, tidy};

/// The id Windows knows this program by. Everything that is stored lies under it. Only a finished build has the real
/// one: nobody's real settings are touched by accident.
pub fn id() -> String {
    let for_tests = cfg!(any(feature = "stand-in", debug_assertions));
    if for_tests { "test.zekktris.desktop" } else { "com.zekktris.desktop" }.to_owned()
}

/// Where the program keeps its own files, and the browser what the website stores.
pub fn data_folder() -> PathBuf {
    let local = env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let folder = local.unwrap_or_else(|| env::home_dir().unwrap_or_default().join("AppData").join("Local")).join(id());
    // Where this isn't allowed the program forgets its settings, but it runs.
    let _ = fs::create_dir_all(&folder);
    folder
}

/// The folder of the app of Electron, which people had before this one. A test build is nobody's heir.
pub fn before_this_one() -> Option<PathBuf> {
    let all = env::var_os("APPDATA").filter(|_| id() == "com.zekktris.desktop")?;
    Some(PathBuf::from(all).join("zekktris-desktop"))
}

type Procedure = extern "system" fn(HWND, u32, WPARAM, LPARAM) -> LRESULT;

/// A window that is never seen, for messages. They reach the main thread whatever it does, also while somebody moves the
/// real window. One without a parent hears what Windows tells everybody, too.
fn hidden_window(name: PCWSTR, parent: Option<HWND>, procedure: Procedure) -> HWND {
    // SAFETY: `procedure` takes what every window's procedure takes, and both names live until the calls are over.
    let window = unsafe {
        let program = GetModuleHandleW(None).unwrap_or_default().into();
        RegisterClassW(&WNDCLASSW { lpfnWndProc: Some(procedure), hInstance: program, lpszClassName: name, ..Default::default() });
        CreateWindowExW(WINDOW_EX_STYLE(0), name, None, WS_POPUP, 0, 0, 0, 0, parent, None, Some(program), None)
    };
    window.unwrap_or_default()
}

/// Hands an address to the browser or the mail program. `trust::outside` has looked at it.
pub fn open_outside(address: &str) {
    open(HSTRING::from(address));
}

/// In the program for files of this kind.
pub fn open_file(file: &Path) {
    open(HSTRING::from(file));
}

fn open(what: HSTRING) {
    if cfg!(feature = "stand-in") {
        return;
    }
    // It waits for the other program, and that may take its time.
    thread::spawn(move || {
        // SAFETY: both texts live until the call is over.
        with_com(|| unsafe { ShellExecuteW(None, w!("open"), &what, None, None, SW_SHOWNORMAL) });
    });
}

/// The system and the engine, for the log. Windows 11 begins with the build 22000.
pub fn about() -> String {
    let build = registry::text(registry::HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows NT\CurrentVersion", "CurrentBuildNumber");
    let mut engine = PWSTR::null();
    // SAFETY: a text that is made there and given back by `take_pwstr`.
    let engine = unsafe { GetAvailableCoreWebView2BrowserVersionString(None, &mut engine) }.map(|()| take_pwstr(engine));
    format!("Windows build {}, WebView2 {}", build.unwrap_or_default(), engine.unwrap_or_default())
}

/// Starts the program once more. The new one waits until this one is gone (`once.rs`).
pub fn start_again(given: &[&str]) -> io::Result<()> {
    if cfg!(feature = "stand-in") {
        return Ok(());
    }
    Command::new(env::current_exe()?).args(given).spawn().map(drop)
}

/// Without one there is no way to show anything in the window either.
pub fn no_web_view<T>(error: wry::Error) -> T {
    let words = HSTRING::from(format!(
        "The part of Windows that shows web pages is missing or doesn't start: Microsoft Edge WebView2.\n\n\
         You get it from Microsoft: https://go.microsoft.com/fwlink/p/?LinkId=2124703\n\
         Then start Zekktris again.\n\n{error}"
    ));
    // SAFETY: both texts live until somebody has closed the box.
    unsafe { MessageBoxW(None, &words, w!("Zekktris"), MB_ICONERROR) };
    process::exit(1);
}

// ── The window ──

/// Before the event loop runs. The taskbar and everything the program says later stand under this id.
pub fn prepare<T>(_: &mut EventLoop<T>, _: &Start) {
    // SAFETY: hands over a text. Without it Windows makes up an id from the place of the program.
    let _ = unsafe { SetCurrentProcessExplicitAppUserModelID(&HSTRING::from(id())) };
    taskbar::offer_the_window();
}

pub fn handle(window: &Window) -> HWND {
    HWND(window.hwnd() as *mut c_void)
}

/// Windows has no menu bar for all programs. The window of this one has none either: its keys do what stands there.
pub fn menu_bar(_: impl Fn(Choice) + 'static) {}

/// Without the bar of Windows: the page draws one (bar.js). Shadow and edges stay, and so does everything Windows does with
/// a window that somebody moves.
pub fn framed(window: WindowBuilder) -> WindowBuilder {
    window.with_decorations(false).with_undecorated_shadow(true)
}

/// Always in front of the big window, and without a button of its own in the taskbar.
pub fn dialog_of(big: Option<&Window>, dialog: WindowBuilder) -> WindowBuilder {
    match big {
        Some(big) => dialog.with_owner_window(handle(big).0 as isize),
        None => dialog,
    }
}

/// While its dialog is open the big window takes neither clicks nor keys.
pub fn waits(big: &Window, is: bool) {
    big.set_enable(!is);
}

/// Its colours, and the icons: without them Windows shows a blank sheet. The website brings its own later.
pub fn dress(window: &Window, theme: &Theme) {
    let dots = |size: f64| (size * window.scale_factor()) as u32;
    // Number 1 in the exe: build.rs.
    let icon = |size| Icon::from_resource(1, Some(PhysicalSize::new(dots(size), dots(size)))).ok();
    window.set_window_icon(icon(16.0));
    window.set_taskbar_icon(icon(32.0));
    colour(window, theme);
    let window = handle(window);
    fit_the_menu(window);
    // SAFETY: `heard` is there as long as the program, and it gets nothing but numbers.
    let _ = unsafe { SetWindowSubclass(window, Some(heard), 1, 0) };
}

/// Hears that a window has another size, or that its screen shows everything larger or smaller now.
unsafe extern "system" fn heard(window: HWND, message: u32, one: WPARAM, two: LPARAM, _: usize, _: usize) -> LRESULT {
    match message {
        WM_SIZE => fit_the_menu(window),
        // Alt or F10, and nothing with it. There is no menu for them, but Windows would look for the next letter in one, and
        // whoever is writing would miss it.
        WM_SYSCOMMAND if one.0 as u32 & 0xfff0 == SC_KEYMENU && two.0 == 0 => return LRESULT(0),
        _ => {}
    }
    // SAFETY: passes on what came. With this one comes a pointer to a rectangle, and it is good until the answer.
    unsafe {
        let belongs = (message == WM_DPICHANGED).then(|| *(two.0 as *const RECT));
        let answer = DefSubclassProc(window, message, one, two);
        if let Some(place) = belongs {
            keep_its_size(window, place);
        }
        answer
    }
}

/// Windows says where a window belongs on a screen with another scale. Before Windows 11 tao goes its own way and forgets
/// the frame that nobody sees: with each change, and on the way to another screen, the window would get smaller.
fn keep_its_size(window: HWND, place: RECT) {
    // SAFETY: asks about the window, and moves it.
    unsafe {
        // Without a caption it fills the whole screen.
        let has_a_size = WINDOW_STYLE(GetWindowLongW(window, GWL_STYLE) as u32).contains(WS_CAPTION);
        if has_a_size && !IsZoomed(window).as_bool() && !IsIconic(window).as_bool() {
            let (wide, high) = (place.right - place.left, place.bottom - place.top);
            let _ = SetWindowPos(window, None, place.left, place.top, wide, high, SWP_NOZORDER | SWP_NOACTIVATE);
        }
    }
}

/// What its menu offers has to fit how large a window is. Where Windows draws the bar, it sees to that by itself.
fn fit_the_menu(window: HWND) {
    // SAFETY: asks about the window, and changes entries of its own menu.
    unsafe {
        let style = WINDOW_STYLE(GetWindowLongW(window, GWL_STYLE) as u32);
        let can_be_sized = style.contains(WS_THICKFRAME);
        let (is_large, can_be_large) = (IsZoomed(window).as_bool(), style.contains(WS_MAXIMIZEBOX));
        let menu = GetSystemMenu(window, false);
        for (entry, is_there) in [
            (SC_RESTORE, is_large),
            (SC_MOVE, !is_large),
            (SC_SIZE, can_be_sized && !is_large),
            (SC_MINIMIZE, style.contains(WS_MINIMIZEBOX)),
            (SC_MAXIMIZE, can_be_large && !is_large),
        ] {
            let _ = EnableMenuItem(menu, entry, if is_there { MF_ENABLED } else { MF_GRAYED });
        }
        // In bold: what a double click on the bar does.
        let usual = if is_large { SC_RESTORE } else if can_be_large { SC_MAXIMIZE } else { SC_CLOSE };
        let _ = SetMenuDefaultItem(menu, usual, 0);
    }
}

thread_local! {
    /// The questions have it as well.
    static BAR: Cell<Colour> = const { Cell::new(Theme::BUILT_IN.bar) };
}

pub fn colour(window: &Window, theme: &Theme) {
    BAR.set(theme.bar);
    paint(handle(window), theme.bar);
}

/// What Windows itself draws: the thin line around a window, and the bar of a question. Windows 11 takes any colour.
/// Windows 10 doesn't know that, and its bar is at least dark, as all themes of the website are.
fn paint(window: HWND, Colour(red, green, blue): Colour) {
    if has_strong_contrasts() {
        return;
    }
    let is = |what: DWMWINDOWATTRIBUTE, number: u32| {
        // SAFETY: hands over one number.
        let _ = unsafe { DwmSetWindowAttribute(window, what, (&raw const number).cast(), size_of::<u32>() as u32) };
    };
    let colour = u32::from_le_bytes([red, green, blue, 0]);
    is(DWMWA_USE_IMMERSIVE_DARK_MODE, 1);
    is(DWMWA_CAPTION_COLOR, colour);
    is(DWMWA_BORDER_COLOR, colour);
}

/// Whoever has set Windows to high contrast has chosen all colours for themselves.
fn has_strong_contrasts() -> bool {
    let mut is = HIGHCONTRASTW { cbSize: size_of::<HIGHCONTRASTW>() as u32, ..Default::default() };
    // SAFETY: fills in what says how large it is.
    let read = unsafe { SystemParametersInfoW(SPI_GETHIGHCONTRAST, is.cbSize, Some((&raw mut is).cast()), Default::default()) };
    read.is_ok() && is.dwFlags.contains(HCF_HIGHCONTRASTON)
}

/// Somebody holds the window by its upper edge, and it follows the mouse until they let go.
pub fn pull(window: &Window, edge: Edge) {
    // The word of the page takes a moment. Whoever has let go by now would drag the window along until the next click.
    // SAFETY: asks about two keys.
    let held = [VK_LBUTTON, VK_RBUTTON].iter().any(|button| unsafe { GetAsyncKeyState(button.0.into()) } < 0);
    if held {
        let _ = window.drag_resize_window(match edge {
            Edge::Top => ResizeDirection::North,
            Edge::TopLeft => ResizeDirection::NorthWest,
            Edge::TopRight => ResizeDirection::NorthEast,
        });
    }
}

thread_local! {
    /// The title of the window, for as long as it shows none (`leave_out`).
    static TITLE: RefCell<Option<String>> = const { RefCell::new(None) };
}

pub fn show_title(window: &Window, title: &str) {
    TITLE.with_borrow_mut(|later| match later {
        Some(later) => title.clone_into(later),
        None => window.set_title(title),
    });
}

/// While somebody chooses what to share, the browser takes a picture of every window again and again, and closes that
/// list only when the last one is done. A window of this program is done only when the browser helps to paint it, so
/// both could wait for each other, for ever. One without a title doesn't come into the list.
pub fn leave_out(window: &Window, is: bool) {
    if is {
        TITLE.set(Some(window.title()));
        window.set_title("");
    } else if let Some(title) = TITLE.take() {
        window.set_title(&title);
    }
}

/// Windows does what somebody wants from it with a key of its own.
pub fn pass_on(window: HWND, command: APPCOMMAND_ID) {
    // SAFETY: what Windows does by itself for a window that doesn't know this key.
    unsafe { DefWindowProcW(window, WM_APPCOMMAND, WPARAM(window.0 as usize), LPARAM((command.0 << 16) as isize)) };
}

/// Brings a window that is shown to the front, and the keyboard to it or to the question that hangs on it. Windows allows
/// it to whoever was used last, and to those it names (`Door::say`).
pub fn come_forward(window: &Window) {
    use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    use windows::Win32::UI::Input::KeyboardAndMouse::*;
    let way = env::var("ZK_WAY").unwrap_or_default();
    // SAFETY: a trial.
    unsafe {
        let wanted = GetLastActivePopup(handle(window));
        let who = || {
            let mut name = [0; 80];
            let long = GetClassNameW(GetForegroundWindow(), &mut name);
            String::from_utf16_lossy(&name[..long as usize])
        };
        let before = who();
        let first = SetForegroundWindow(wanted).as_bool();
        let clicked = notes::was_clicked();
        zekktris_desktop::log::add(&format!("FRONT {way}: before {before}, plain {first}, clicked {clicked}, now {}", who()));
        if way == "later" {
            let wanted = wanted.0 as usize;
            thread::spawn(move || {
                let wanted = HWND(wanted as *mut _);
                let mut last = String::new();
                for n in 0..40 {
                    thread::sleep(Duration::from_millis(100));
                    let mut name = [0; 80];
                    let long = GetClassNameW(GetForegroundWindow(), &mut name);
                    let is = String::from_utf16_lossy(&name[..long as usize]);
                    if is != last {
                        zekktris_desktop::log::add(&format!("FRONT later {n}: {is}"));
                    }
                    last = is;
                    let done = SetForegroundWindow(wanted).as_bool();
                    if GetForegroundWindow() == wanted {
                        zekktris_desktop::log::add(&format!("FRONT later {n}: done {done}"));
                        return;
                    }
                }
            });
            return;
        }
        if way == "above" {
            let flags = SWP_NOMOVE | SWP_NOSIZE;
            let is = [HWND_TOPMOST, HWND_NOTOPMOST].map(|place| SetWindowPos(wanted, Some(place), 0, 0, 0, 0, flags).is_ok());
            let again = SetForegroundWindow(wanted).as_bool();
            zekktris_desktop::log::add(&format!("FRONT above {is:?}, {again}, now {}", who()));
            return;
        }
        if !clicked || matches!(way.as_str(), "activator" | "protocol") {
            return;
        }
        let mouse = INPUT { r#type: INPUT_MOUSE, ..Default::default() };
        let key = |key: u16, up: bool| INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VIRTUAL_KEY(key), dwFlags: if up { KEYEVENTF_KEYUP } else { Default::default() }, ..Default::default() } },
        };
        let send = |what: &[INPUT]| SendInput(what, size_of::<INPUT>() as i32);
        let all = if way.is_empty() { vec!["again", "mouse", "mouse-later", "key", "key-later", "attach", "switch", "alt"] } else { vec![way.as_str()] };
        for way in all {
            if GetForegroundWindow() == wanted {
                return;
            }
            let done = match way {
                "again" => {
                    thread::sleep(Duration::from_millis(150));
                    SetForegroundWindow(wanted).as_bool()
                }
                "mouse" => {
                    send(&[mouse]);
                    SetForegroundWindow(wanted).as_bool()
                }
                "mouse-later" => {
                    send(&[mouse]);
                    thread::sleep(Duration::from_millis(50));
                    SetForegroundWindow(wanted).as_bool()
                }
                "key" => {
                    send(&[key(0xfc, false), key(0xfc, true)]);
                    SetForegroundWindow(wanted).as_bool()
                }
                "key-later" => {
                    send(&[key(0xfc, false), key(0xfc, true)]);
                    thread::sleep(Duration::from_millis(50));
                    SetForegroundWindow(wanted).as_bool()
                }
                "attach" => {
                    let other = GetWindowThreadProcessId(GetForegroundWindow(), None);
                    let is = AttachThreadInput(GetCurrentThreadId(), other, true).as_bool();
                    let done = SetForegroundWindow(wanted).as_bool();
                    let _ = AttachThreadInput(GetCurrentThreadId(), other, false);
                    zekktris_desktop::log::add(&format!("FRONT attached {is}"));
                    done
                }
                "switch" => {
                    SwitchToThisWindow(wanted, true);
                    true
                }
                "alt" => {
                    send(&[key(0x12, false)]);
                    let done = SetForegroundWindow(wanted).as_bool();
                    send(&[key(0x12, true)]);
                    done
                }
                "small" => {
                    let _ = ShowWindow(wanted, SW_MINIMIZE);
                    ShowWindow(wanted, SW_RESTORE).as_bool()
                }
                _ => false,
            };
            zekktris_desktop::log::add(&format!("FRONT {way}: {done}, now {}", who()));
        }
    }
}

/// Gives the keyboard to the window, and by that to its page: wry passes it on. Windows has done so already, but a page that
/// still waited for an answer never heard of it, and then not even a click into it helps.
pub fn give_the_keyboard(window: HWND) {
    // SAFETY: asks for a window of this program, on its own thread.
    unsafe {
        if GetForegroundWindow() == window {
            let _ = SetFocus(Some(window));
        }
    }
}

/// Whether the keyboard may go into the window. Otherwise it belongs to what hangs on it.
pub fn is_free(window: HWND) -> bool {
    // SAFETY: asks about a window of this program.
    unsafe { IsWindowEnabled(window) }.as_bool()
}

/// A hidden window may go on filling the screen: nothing of it stays behind.
pub fn leaves_the_full_screen_first(_: &Window) -> bool {
    false
}

/// Places are counted in dots here: between two screens of different scales nothing else is without doubt.
pub fn screen(of: MonitorHandle) -> Screen {
    let (room, scale) = (room(&of), of.scale_factor());
    let long = |dots: i32| f64::from(dots) / scale;
    Screen {
        at: Point { x: room.left.into(), y: room.top.into() },
        size: Size { width: long(room.right - room.left), height: long(room.bottom - room.top) },
        scale,
    }
}

/// A screen without its taskbar, in dots.
fn room(screen: &MonitorHandle) -> RECT {
    let mut about = MONITORINFO { cbSize: size_of::<MONITORINFO>() as u32, ..Default::default() };
    // SAFETY: fills in a value that says itself how large it is.
    let known = unsafe { GetMonitorInfoW(HMONITOR(screen.hmonitor() as *mut c_void), &mut about) };
    if known.as_bool() { about.rcWork } else { rect(screen.position(), screen.size()) }
}

fn rect(at: PhysicalPosition<i32>, size: PhysicalSize<u32>) -> RECT {
    RECT { left: at.x, top: at.y, right: at.x + size.width as i32, bottom: at.y + size.height as i32 }
}

/// A window has edges that nobody sees, to take it by. They don't count: its place is where its page begins.
pub fn place_of(window: &Window) -> Option<Point> {
    let at = window.inner_position().ok()?;
    Some(Point { x: at.x.into(), y: at.y.into() })
}

pub fn put_at(window: &Window, at: Point) {
    // Twice: on a screen of another scale the edges are wider or narrower, and only there is it known how much.
    for _ in 0..2 {
        if let (Ok(window_at), Ok(page_at)) = (window.outer_position(), window.inner_position()) {
            let (left, top) = (page_at.x - window_at.x, page_at.y - window_at.y);
            window.set_outer_position(PhysicalPosition::new(at.x as i32 - left, at.y as i32 - top));
        }
    }
}

/// Where a window goes that has no place of its own: in front of the one it belongs to, or into the middle of the screen.
pub fn put_in_the_middle(window: &Window, big: Option<&Window>) {
    let Some(screen) = big.unwrap_or(window).current_monitor() else { return };
    let room = room(&screen);
    let of = big.and_then(|big| Some(rect(big.inner_position().ok()?, big.inner_size()))).unwrap_or(room);
    let PhysicalSize { width, height } = window.inner_size().cast::<i32>();
    // All of it on the screen, even if the big window reaches beyond that.
    let x = ((of.left + of.right - width) / 2).min(room.right - width).max(room.left);
    let y = ((of.top + of.bottom - height) / 2).min(room.bottom - height).max(room.top);
    put_at(window, Point { x: x.into(), y: y.into() });
}

pub fn hide(window: HWND) {
    // SAFETY: for a window of this program.
    let _ = unsafe { ShowWindow(window, SW_HIDE) };
}

/// Goes on with what comes in until something is done, for a second at most. Only for the end of the program: nothing else
/// may wait.
pub fn go_on_until(done: impl Fn() -> bool) {
    let end = Instant::now() + Duration::from_secs(1);
    let is_over = || done() || Instant::now() >= end;
    // Nothing is painted any more: tao would ask for it again and again.
    let (wait_for, take) = (QS_ALLINPUT & !QS_PAINT, PM_REMOVE | PM_QS_INPUT | PM_QS_POSTMESSAGE | PM_QS_SENDMESSAGE);
    let mut message = MSG::default();
    while !is_over() {
        // SAFETY: what every program with a window does: each message goes to the window it is for.
        unsafe {
            MsgWaitForMultipleObjects(None, false, 50, wait_for);
            while !is_over() && PeekMessageW(&mut message, None, 0, 0, take).as_bool() {
                if !belongs_to_tao(message.hwnd) {
                    let _ = TranslateMessage(&message);
                    DispatchMessageW(&message);
                }
            }
        }
    }
}

/// Whether tao hears in this window that its loop has to go on. When Windows shuts down the loop is over by now, and tao
/// can't bear to hear of it again.
fn belongs_to_tao(window: HWND) -> bool {
    let mut name = [0; 40];
    // SAFETY: fills in the name of a window's kind.
    let length = unsafe { GetClassNameW(window, &mut name) };
    String::from_utf16_lossy(&name[..length as usize]) == "Tao Thread Event Target"
}

/// The size of what is inside.
pub fn inner_size(window: &Window) -> Size {
    let size: LogicalSize<f64> = window.inner_size().to_logical(window.scale_factor());
    Size { width: size.width, height: size.height }
}

// ── Questions and files ──
//
// Each waits for a person, so each runs on a thread of its own. A dialog that waits inside tao's event handler, or
// inside a call from the browser, would hold up everything else.

/// What is done with the answers that are still to come.
type Waiting = HashMap<usize, Box<dyn FnOnce()>>;

thread_local! {
    static WAITING: RefCell<Waiting> = RefCell::default();
    /// Under it nothing of what Windows tells everybody arrives: nobody but `aside` rings.
    static BELL: HWND = hidden_window(w!("ZekktrisBell"), Some(HWND_MESSAGE), ring);
}

/// Runs `work` on a thread of its own and hands the answer to `done` on this one, which has to be the main thread.
pub fn aside<A: Send + 'static>(work: impl FnOnce() -> A + Send + 'static, done: impl FnOnce(A) + 'static) {
    static SO_FAR: AtomicUsize = AtomicUsize::new(0);
    let id = SO_FAR.fetch_add(1, Ordering::Relaxed);
    let (send, answer) = mpsc::channel();
    let answered = move || {
        let _ = answer.try_recv().map(done);
    };
    WAITING.with_borrow_mut(|all| all.insert(id, Box::new(answered)));
    let bell = BELL.with(|bell| bell.0 as isize);
    thread::spawn(move || {
        let _ = send.send(work());
        // SAFETY: the window lives as long as the program, and the message holds nothing but a number.
        let _ = unsafe { PostMessageW(Some(HWND(bell as *mut c_void)), RING, WPARAM(id), LPARAM(0)) };
    });
}

/// How often nobody waited for the questions of a page any more (`end_question`).
static ENDED: AtomicUsize = AtomicUsize::new(0);

/// For a dialog. A second one waits until the first is closed: Windows would show both, and give the window back to the
/// person while one of them still waits. If its page is gone by then it doesn't come at all, and the answer is "no".
fn in_turn<A: Default + Send + 'static>(show: impl FnOnce() -> A + Send + 'static, done: impl FnOnce(A) + 'static) {
    static TURN: Mutex<()> = Mutex::new(());
    let ended = ENDED.load(Ordering::SeqCst);
    let show = move || {
        let _turn = TURN.lock();
        if ENDED.load(Ordering::SeqCst) == ended { show() } else { A::default() }
    };
    aside(show, done);
}

const RING: u32 = WM_APP;

extern "system" fn ring(window: HWND, message: u32, id: WPARAM, more: LPARAM) -> LRESULT {
    if message != RING {
        // SAFETY: passes on what came.
        return unsafe { DefWindowProcW(window, message, id, more) };
    }
    // Not borrowed while it runs: an answer may begin the next question.
    if let Some(answered) = WAITING.with_borrow_mut(|all| all.remove(&id.0)) {
        answered();
    }
    LRESULT(0)
}

/// What the app itself has to say.
pub fn say(window: HWND, text: &str, done: impl FnOnce() + 'static) {
    question(window, split(text), TDCBF_OK_BUTTON, |_| done());
}

pub fn ask(window: HWND, text: &str, done: impl FnOnce(bool) + 'static) {
    question(window, split(text), TDCBF_OK_BUTTON | TDCBF_CANCEL_BUTTON, done);
}

/// `alert()` of the page. As in the Electron app, its words have no heading.
pub fn page_says(window: HWND, text: &str, done: impl FnOnce() + 'static) {
    question(window, ("", text), TDCBF_OK_BUTTON, |_| done());
}

/// `confirm()` of the page.
pub fn page_asks(window: HWND, text: &str, done: impl FnOnce(bool) + 'static) {
    question(window, ("", text), TDCBF_OK_BUTTON | TDCBF_CANCEL_BUTTON, done);
}

fn question(
    window: HWND,
    (heading, text): (&str, &str),
    buttons: TASKDIALOG_COMMON_BUTTON_FLAGS,
    done: impl FnOnce(bool) + 'static,
) {
    // The dialog grows with its text, and a page can write without end.
    let text: String = text.chars().take(2_000).collect();
    #[cfg(feature = "stand-in")]
    stand_in::says(&[heading, &text]);
    let (window, heading, text) = (window.0 as isize, HSTRING::from(heading), HSTRING::from(text));
    let Colour(red, green, blue) = BAR.get();
    let show = move || {
        let dialog = TASKDIALOGCONFIG {
            cbSize: size_of::<TASKDIALOGCONFIG>() as u32,
            hwndParent: HWND(window as *mut c_void),
            // Esc is "no".
            dwFlags: TDF_ALLOW_DIALOG_CANCELLATION | TDF_POSITION_RELATIVE_TO_WINDOW,
            dwCommonButtons: buttons,
            pszWindowTitle: w!("Zekktris"),
            pszMainInstruction: unless_empty(&heading),
            pszContent: unless_empty(&text),
            pfCallback: Some(question_is_there),
            lpCallbackData: i32::from_le_bytes([red, green, blue, 0]) as isize,
            ..Default::default()
        };
        let mut pressed = 0;
        // SAFETY: the texts live until the dialog is closed, and that is when the call is over.
        let shown = unsafe { TaskDialogIndirect(&dialog, Some(&mut pressed), None, None) };
        shown.is_ok() && pressed == IDOK.0
    };
    in_turn(show, done);
}

/// An empty text would leave room for itself.
fn unless_empty(text: &HSTRING) -> PCWSTR {
    if text.is_empty() { PCWSTR::null() } else { PCWSTR(text.as_ptr()) }
}

/// Hears what happens to a question. `bar`: the colour of its bar.
unsafe extern "system" fn question_is_there(question: HWND, what: TASKDIALOG_NOTIFICATIONS, _: WPARAM, _: LPARAM, bar: isize) -> HRESULT {
    if what == TDN_CREATED {
        let [red, green, blue, _] = (bar as i32).to_le_bytes();
        paint(question, Colour(red, green, blue));
    }
    S_OK
}

/// Takes away the question or the dialog that hangs on the window, and those that wait for it. The answer is "no".
pub fn end_question(window: HWND) {
    ENDED.fetch_add(1, Ordering::SeqCst);
    if let Some(dialog) = dialog_on(window) {
        close(dialog);
    }
}

fn close(dialog: HWND) -> bool {
    // SAFETY: as if somebody had closed it. If it is gone by now, nothing happens.
    unsafe { PostMessageW(Some(dialog), WM_CLOSE, WPARAM(0), LPARAM(0)) }.is_ok()
}

/// The dialog of Windows that hangs on this window, or on another dialog there. The window for the server isn't one.
fn dialog_on(window: HWND) -> Option<HWND> {
    let mut dialog = None;
    loop {
        // SAFETY: asks for one dialog after the other. If one goes meanwhile, the search ends there.
        dialog = Some(unsafe { FindWindowExW(None, dialog, w!("#32770"), None) }.ok()?);
        // SAFETY: asks about this one.
        let hangs = |it| unsafe { GetAncestor(it, GA_ROOTOWNER) == window && IsWindowEnabled(it).as_bool() };
        if dialog.is_some_and(hangs) {
            return dialog;
        }
    }
}

/// "Save as". `place` is what it suggests. `None`: they changed their mind.
pub fn save_as(window: HWND, place: &Path, done: impl FnOnce(Option<PathBuf>) + 'static) {
    #[cfg(feature = "stand-in")]
    if let Some(place) = crate::stand_in::next_place() {
        return done(place);
    }
    let (window, place) = (window.0 as isize, place.to_owned());
    in_turn(move || with_com(|| chosen_place(HWND(window as *mut c_void), &place).ok()), done);
}

/// The system's own dialog. It asks before it takes the name of a file that is there.
fn chosen_place(window: HWND, suggested: &Path) -> windows::core::Result<PathBuf> {
    let ending = suggested.extension().unwrap_or_default().to_string_lossy();
    let (this_kind, pattern) = (HSTRING::from(format!("{} (*.{ending})", ending.to_uppercase())), HSTRING::from(format!("*.{ending}")));
    let kind = |name: PCWSTR, pattern: PCWSTR| COMDLG_FILTERSPEC { pszName: name, pszSpec: pattern };
    let any = kind(w!("All files (*.*)"), w!("*.*"));
    let kinds = [kind(PCWSTR(this_kind.as_ptr()), PCWSTR(pattern.as_ptr())), any];
    // SAFETY: COM runs on this thread (`with_com`), and all texts live until the dialog is closed.
    unsafe {
        let dialog: IFileSaveDialog = CoCreateInstance(&FileSaveDialog, None, CLSCTX_INPROC_SERVER)?;
        dialog.SetOptions(dialog.GetOptions()? | FOS_FORCEFILESYSTEM)?;
        // Without the kinds a name that somebody types without an ending stays without one.
        dialog.SetFileTypes(if ending.is_empty() { &kinds[1..] } else { &kinds })?;
        dialog.SetDefaultExtension(&HSTRING::from(&*ending))?;
        dialog.SetFileName(&HSTRING::from(suggested.file_name().unwrap_or_default()))?;
        // Only the first time. Later it opens where the last file went.
        let folder = suggested.parent().map_or(OsStr::new(""), Path::as_os_str);
        if let Ok(folder) = SHCreateItemFromParsingName::<_, _, IShellItem>(&HSTRING::from(folder), None) {
            dialog.SetDefaultFolder(&folder)?;
        }
        dialog.Show(Some(window))?;
        Ok(take_pwstr(dialog.GetResult()?.GetDisplayName(SIGDN_FILESYSPATH)?).into())
    }
}

/// From now on this word is right, in every program that asks Windows.
pub fn learn(word: &str, language: &str) {
    let (word, language) = (HSTRING::from(word), HSTRING::from(language));
    thread::spawn(move || {
        with_com(|| -> windows::core::Result<()> {
            // SAFETY: both texts live until the calls are over.
            unsafe {
                let all: ISpellCheckerFactory = CoCreateInstance(&SpellCheckerFactory, None, CLSCTX_INPROC_SERVER)?;
                all.CreateSpellChecker(&language)?.Add(&word)
            }
        })
    });
}

/// The dialogs and the shell need COM on the thread they run on.
fn with_com<T>(work: impl FnOnce() -> T) -> T {
    // SAFETY: begun and ended on the same thread, and `work` keeps nothing of it.
    let begun = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
    let it = work();
    if begun.is_ok() {
        // SAFETY: as above.
        unsafe { CoUninitialize() };
    }
    it
}

// ── The door for a second start ──

/// A pipe. Programs of other people on this computer can't write into it, and other computers don't see it.
pub struct Door(OwnedHandle);

/// The folder is the person's own, so its name is too. A pipe has no folders: the name may hold anything but "\".
fn pipe_for(folder: &Path) -> String {
    format!(r"\\.\pipe\{}", folder.to_string_lossy().replace('\\', "/"))
}

impl once::Door for Door {
    fn open(folder: &Path) -> io::Result<Door> {
        let name = HSTRING::from(pipe_for(folder));
        // Whoever has opened one with this name before is somebody else.
        let only_one = PIPE_ACCESS_INBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE;
        // SAFETY: the name lives until the call is over, and nobody else has the handle it gives.
        unsafe {
            let pipe = CreateNamedPipeW(&name, only_one, PIPE_REJECT_REMOTE_CLIENTS, 1, 0, LONGEST as u32, 0, None);
            if pipe.is_invalid() { Err(io::Error::last_os_error()) } else { Ok(Door(OwnedHandle::from_raw_handle(pipe.0))) }
        }
    }

    fn hear(&self) -> io::Result<Option<String>> {
        let pipe = HANDLE(self.0.as_raw_handle());
        // SAFETY: the pipe is open for as long as the door is there.
        if let Err(error) = unsafe { ConnectNamedPipe(pipe, None) }
            // They came before anybody listened, or have even gone already. What they said is still there.
            && ![ERROR_PIPE_CONNECTED, ERROR_NO_DATA].iter().any(|come| come.to_hresult() == error.code())
        {
            return Err(error.into());
        }
        let said = read(pipe);
        // SAFETY: as above.
        unsafe { DisconnectNamedPipe(pipe)? };
        Ok(said)
    }

    fn say(folder: &Path, what: &str) -> io::Result<()> {
        let end = Instant::now() + 3 * PATIENCE;
        let mut pipe = loop {
            // Whoever is at the other end may see who this is, but not act as if it were them.
            match File::options().write(true).security_qos_flags(SECURITY_IDENTIFICATION.0).open(pipe_for(folder)) {
                Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY.0 as i32) && Instant::now() < end => {
                    thread::sleep(Duration::from_millis(20));
                }
                opened => break opened?,
            }
        };
        let mut first = 0;
        // SAFETY: asks who has made the pipe, and allows that program to come to the front: this one was just started by
        // somebody, so it may.
        unsafe {
            if GetNamedPipeServerProcessId(HANDLE(pipe.as_raw_handle()), &mut first).is_ok() {
                let _ = AllowSetForegroundWindow(first);
            }
        }
        // More than this has no room in the pipe, and nobody waits for the first one to read it.
        pipe.write_all(&what.as_bytes()[..what.len().min(LONGEST)])
    }
}

/// Everything a visitor says until they go, have said enough, or keep silent for too long.
fn read(pipe: HANDLE) -> Option<String> {
    let (mut said, end) = (vec![], Instant::now() + PATIENCE);
    while said.len() < LONGEST && Instant::now() < end {
        let mut there = 0;
        // SAFETY: asks how much can be read without waiting. An error: they have gone, and everything is read.
        if unsafe { PeekNamedPipe(pipe, None, 0, None, Some(&mut there), None) }.is_err() {
            break;
        }
        if there == 0 {
            thread::sleep(Duration::from_millis(5));
            continue;
        }
        let mut part = vec![0; (there as usize).min(LONGEST - said.len())];
        let mut got = 0;
        // SAFETY: writes into `part`, which is as long as it says.
        unsafe { ReadFile(pipe, Some(&mut part), Some(&mut got), None) }.ok()?;
        said.extend_from_slice(&part[..got as usize]);
    }
    String::from_utf8(said).ok().filter(|said| !said.is_empty())
}

// ── Web requests ──

/// Asks an address once and waits for the answer, for ten seconds at most. Not on the main thread.
pub fn get(address: &str) -> Result<Reply, NoReply> {
    let address = address.to_owned();
    let (send, answer) = mpsc::channel();
    // WinHTTP has a limit for each step, and none for all of them together.
    thread::spawn(move || {
        let reply = |request: &Web| Ok(Reply { address: last_address(request)?, status: status(request)?, body: body(request)? });
        drop(send.send(asked(&address, reply)));
    });
    answer.recv_timeout(Duration::from_secs(10)).unwrap_or(Err(NoReply::Unreachable))
}

/// One of WinHTTP's three kinds of handles.
struct Web(*mut c_void);

impl Web {
    fn new(handle: *mut c_void) -> windows::core::Result<Web> {
        if handle.is_null() { Err(windows::core::Error::from_thread()) } else { Ok(Web(handle)) }
    }
}

impl Drop for Web {
    fn drop(&mut self) {
        // SAFETY: it was opened, and nobody else has it.
        let _ = unsafe { WinHttpCloseHandle(self.0) };
    }
}

/// WinHTTP has one error for everything that can be wrong with https. What exactly it is, it tells this during the call.
unsafe extern "system" fn note_flaw(_: *mut c_void, flaw: usize, what: u32, about: *mut c_void, _: u32) {
    if what == WINHTTP_CALLBACK_STATUS_SECURE_FAILURE {
        // SAFETY: the cell in `asked`, which waits for this, and a number that is there during the call.
        unsafe { (*(flaw as *const Cell<u32>)).set(*about.cast()) };
    }
}

/// Asks an address, and lets `read` take what it needs of the answer.
fn asked<T>(address: &str, read: impl FnOnce(&Web) -> windows::core::Result<T>) -> Result<T, NoReply> {
    let flaw = Cell::new(0);
    ask_web(address, &flaw, read).map_err(|_| match flaw.get() {
        0 => NoReply::Unreachable,
        // It doesn't get as far as a certificate.
        flaw if flaw & WINHTTP_CALLBACK_STATUS_FLAG_SECURITY_CHANNEL_ERROR != 0 => NoReply::NotHttps,
        _ => NoReply::Certificate,
    })
}

fn ask_web<T>(address: &str, flaw: &Cell<u32>, read: impl FnOnce(&Web) -> windows::core::Result<T>) -> windows::core::Result<T> {
    let url = Url::parse(address).map_err(|_| E_INVALIDARG)?;
    let host = HSTRING::from(url.host_str().unwrap_or_default());
    let path = HSTRING::from(&url[url::Position::BeforePath..url::Position::AfterQuery]);
    let port = url.port_or_known_default().unwrap_or_default();
    let secure = if url.scheme() == "https" { WINHTTP_FLAG_SECURE } else { WINHTTP_OPEN_REQUEST_FLAGS(0) };
    let program = HSTRING::from(concat!("zekktris-desktop/", env!("CARGO_PKG_VERSION")));
    // SAFETY: each handle is closed after everything that came out of it, all texts and `flaw` outlive the calls that take
    // them, and every length is that of its buffer.
    unsafe {
        // As the person has set it up for the whole computer. Nothing is stored, and nothing stored is sent along.
        let web = Web::new(WinHttpOpen(&program, WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, None, None, 0))?;
        WinHttpSetTimeouts(web.0, 10_000, 10_000, 10_000, 10_000)?;
        let server = Web::new(WinHttpConnect(web.0, &host, port, 0))?;
        let request = Web::new(WinHttpOpenRequest(server.0, None, &path, None, None, ptr::null(), secure))?;
        // Also not the name and the password of the person at this computer.
        WinHttpSetOption(Some(request.0), WINHTTP_OPTION_AUTOLOGON_POLICY, Some(&WINHTTP_AUTOLOGON_SECURITY_LEVEL_HIGH.to_ne_bytes()))?;
        WinHttpSetStatusCallback(request.0, Some(note_flaw), WINHTTP_CALLBACK_FLAG_SECURE_FAILURE, 0);
        WinHttpSendRequest(request.0, None, None, 0, 0, ptr::from_ref(flaw) as usize)?;
        WinHttpReceiveResponse(request.0, ptr::null_mut())?;
        read(&request)
    }
}

/// Where it was answered, after all redirects.
fn last_address(request: &Web) -> windows::core::Result<String> {
    let mut text = [0_u16; 2_048];
    let mut bytes = size_of_val(&text) as u32;
    // SAFETY: writes into `text`, which is as long as it says.
    unsafe { WinHttpQueryOption(request.0, WINHTTP_OPTION_URL, Some(text.as_mut_ptr().cast()), &mut bytes)? };
    Ok(String::from_utf16_lossy(&text[..bytes as usize / 2]).trim_end_matches('\0').to_owned())
}

fn status(request: &Web) -> windows::core::Result<u16> {
    let (mut status, mut bytes) = (0_u32, 4);
    let what = WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER;
    // SAFETY: writes one number into `status`.
    unsafe { WinHttpQueryHeaders(request.0, what, None, Some((&raw mut status).cast()), &mut bytes, ptr::null_mut())? };
    Ok(status as u16)
}

fn body(request: &Web) -> windows::core::Result<String> {
    let mut all = vec![];
    parts(request, |part| {
        all.extend_from_slice(part);
        all.len() < LONGEST_REPLY
    })?;
    Ok(String::from_utf8_lossy(&all).into_owned())
}

/// Hands on what comes, piece by piece, for as long as `take` wants more. Whether it came to the end.
fn parts(request: &Web, mut take: impl FnMut(&[u8]) -> bool) -> windows::core::Result<bool> {
    let mut part = [0_u8; 16_384];
    loop {
        let mut got = 0;
        // SAFETY: writes into `part`, which is as long as it says.
        unsafe { WinHttpReadData(request.0, part.as_mut_ptr().cast(), part.len() as u32, &mut got)? };
        match &part[..got as usize] {
            [] => return Ok(true),
            part if !take(part) => return Ok(false),
            _ => {}
        }
    }
}

// ── For tests only ──

/// Somebody at this computer. Tests on Windows run on one that nobody uses, so the clicks and the keys are real.
#[cfg(feature = "stand-in")]
pub mod stand_in {
    use super::*;
    use std::process::Stdio;
    use windows::Win32::Graphics::Gdi::ClientToScreen;
    use windows::Win32::UI::Input::KeyboardAndMouse::*;
    use windows::core::BOOL;

    thread_local! {
        static SAYS: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
    }

    /// The dialog draws its text itself, so nobody can read it there.
    pub fn says(texts: &[&str]) {
        SAYS.set(texts.iter().filter(|text| !text.is_empty()).map(|&text| text.to_owned()).collect());
    }

    pub fn believe_in_front(_: &Window) {}

    /// Windows lets a program come to the front only if somebody has just used it: here with a key that means nothing.
    pub fn say_in_front(window: &Window) {
        // SAFETY: asks which window is in front.
        let front = unsafe { GetForegroundWindow() };
        // One that is only just coming up must get the keyboard, too.
        let dialog = dialog_on(handle(window)).is_some() || WAITING.with_borrow(|all| !all.is_empty());
        if window.is_visible() && front != handle(window) && !dialog {
            send(&[key_event(VIRTUAL_KEY(0xe8), true), key_event(VIRTUAL_KEY(0xe8), false)]);
            come_forward(window);
        }
    }

    /// A link, the way Windows hands it over: it starts the program with it.
    pub fn link(link: &str) {
        let program = env::current_exe().expect("this program has a file");
        let silent = || Stdio::null();
        Command::new(program).arg(link).stdin(silent()).stdout(silent()).stderr(silent()).spawn().expect("a second start");
    }

    /// A real click into the page, `x` and `y` from its upper left corner.
    pub fn click(window: &Window, x: f64, y: f64, right: bool) {
        let dots = |at: f64| (at * window.scale_factor()) as i32;
        let mut at = POINT { x: dots(x), y: dots(y) };
        // SAFETY: makes places on the screen of places in the window, and moves the mouse there.
        unsafe {
            let _ = ClientToScreen(handle(window), &mut at);
            let _ = SetCursorPos(at.x, at.y);
        }
        let (down, up) = if right { (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP) } else { (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP) };
        let press = |what| INPUT { r#type: INPUT_MOUSE, Anonymous: INPUT_0 { mi: MOUSEINPUT { dwFlags: what, ..Default::default() } } };
        send(&[press(down), press(up)]);
    }

    /// One key, or several at the same time: "a", "F11", "Ctrl+R".
    pub fn key(_: &Window, keys: &str) {
        let keys: Vec<VIRTUAL_KEY> = keys.split('+').map(named).collect();
        let down = keys.iter().map(|&key| key_event(key, true));
        let up = keys.iter().rev().map(|&key| key_event(key, false));
        send(&down.chain(up).collect::<Vec<_>>());
    }

    fn named(key: &str) -> VIRTUAL_KEY {
        match key {
            "Ctrl" => VK_CONTROL,
            "Alt" => VK_MENU,
            "Shift" => VK_SHIFT,
            "Esc" => VK_ESCAPE,
            "Enter" => VK_RETURN,
            "Win" => VK_LWIN,
            "Space" => VK_SPACE,
            "Left" => VK_LEFT,
            "Up" => VK_UP,
            "Down" => VK_DOWN,
            "Plus" => VK_OEM_PLUS,
            "Minus" => VK_OEM_MINUS,
            letter if letter.len() == 1 => VIRTUAL_KEY(letter.to_ascii_uppercase().as_bytes()[0].into()),
            // F1 and so on.
            _ => VIRTUAL_KEY(VK_F1.0 - 1 + key[1..].parse::<u16>().expect("a key that has a name here")),
        }
    }

    fn key_event(key: VIRTUAL_KEY, down: bool) -> INPUT {
        pressed(KEYBDINPUT { wVk: key, ..Default::default() }, down)
    }

    fn pressed(key: KEYBDINPUT, down: bool) -> INPUT {
        let flags = key.dwFlags | if down { KEYBD_EVENT_FLAGS(0) } else { KEYEVENTF_KEYUP };
        INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { dwFlags: flags, ..key } } }
    }

    fn send(what: &[INPUT]) {
        // SAFETY: a list, and how long each thing in it is.
        unsafe { SendInput(what, size_of::<INPUT>() as i32) };
    }

    /// What the question on the window says, and its buttons.
    pub fn question(window: &Window) -> Option<(Vec<String>, Vec<String>)> {
        let buttons = inside(dialog_on(handle(window))?, "Button").into_iter().map(|(_, title)| title);
        let buttons: Vec<_> = buttons.filter(|title| !title.is_empty()).collect();
        // It has none for a moment.
        (!buttons.is_empty()).then(|| (SAYS.with_borrow(Vec::clone), buttons))
    }

    pub fn press(window: &Window, title: &str) -> bool {
        dialog_on(handle(window)).is_some_and(|dialog| press_in(dialog, title))
    }

    fn press_in(dialog: HWND, title: &str) -> bool {
        let button = inside(dialog, "Button").into_iter().find(|(_, is)| is == title);
        // SAFETY: as if somebody had pressed it.
        button.is_some_and(|(button, _)| unsafe { PostMessageW(Some(button), BM_CLICK, WPARAM(0), LPARAM(0)) }.is_ok())
    }

    /// Types into the dialog. One for files begins with the name, and all of it is selected.
    pub fn write(window: &Window, text: &str) -> bool {
        let letters = text.encode_utf16().map(|letter| KEYBDINPUT { wScan: letter, dwFlags: KEYEVENTF_UNICODE, ..Default::default() });
        send(&letters.flat_map(|letter| [pressed(letter, true), pressed(letter, false)]).collect::<Vec<_>>());
        dialog_on(handle(window)).is_some()
    }

    /// Into the dialog's first field: in one for files that is the name.
    fn write_in(dialog: HWND, text: &str) -> bool {
        let Some((field, _)) = inside(dialog, "Edit").into_iter().next() else { return false };
        let text = HSTRING::from(text);
        // SAFETY: the text lives until the field has it. Windows takes it over to another program as well.
        unsafe { SendMessageW(field, WM_SETTEXT, None, Some(LPARAM(text.as_ptr() as isize))) }.0 != 0
    }

    /// Takes back the dialog for files, as somebody who presses Esc.
    pub fn cancel_panel(window: &Window) -> bool {
        let dialog = dialog_on(handle(window));
        dialog.is_some_and(|dialog| close(dialog))
    }

    /// Waits for the browser's own dialog for files and fills it in. `None`: they close it again.
    pub fn choose(window: &Window, files: Option<Vec<PathBuf>>) {
        let window = handle(window).0 as isize;
        let names = files.map(|files| files.iter().map(|file| format!("\"{}\"", file.display())).collect::<Vec<_>>().join(" "));
        thread::spawn(move || {
            let (window, end) = (HWND(window as *mut c_void), Instant::now() + Duration::from_secs(20));
            while Instant::now() < end {
                thread::sleep(Duration::from_millis(200));
                let Some(dialog) = dialog_on(window).filter(|dialog| !inside(*dialog, "Edit").is_empty()) else { continue };
                // The dialog fills itself in the first moments, and would take the name back.
                thread::sleep(Duration::from_millis(500));
                match &names {
                    None => drop(close(dialog)),
                    Some(names) => drop(write_in(dialog, names) && ["&Open", "Open"].iter().any(|title| press_in(dialog, title))),
                }
                return;
            }
        });
    }

    /// All parts of a dialog of one kind that can be seen, with what stands on them.
    fn inside(dialog: HWND, kind: &str) -> Vec<(HWND, String)> {
        unsafe extern "system" fn note(part: HWND, all: LPARAM) -> BOOL {
            // SAFETY: the list below, which is there until the last call.
            unsafe { (*(all.0 as *mut Vec<HWND>)).push(part) };
            true.into()
        }
        let mut all: Vec<HWND> = vec![];
        // SAFETY: `note` gets this list and is called for the last time before the call is over.
        let _ = unsafe { EnumChildWindows(Some(dialog), Some(note), LPARAM(&raw mut all as isize)) };
        let read = |part: HWND, how: unsafe fn(HWND, &mut [u16]) -> i32| {
            let mut text = [0; 256];
            // SAFETY: writes into `text`, and no more than its length.
            let long = unsafe { how(part, &mut text) };
            String::from_utf16_lossy(&text[..long.max(0) as usize])
        };
        // SAFETY: asks whether it can be seen.
        let parts = all.into_iter().filter(|&part| read(part, GetClassNameW) == kind && unsafe { IsWindowVisible(part) }.as_bool());
        parts.map(|part| (part, read(part, GetWindowTextW))).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;
    use zekktris_desktop::once::Door as _;

    // ── The door. The cases of once.rs, for a pipe ──

    fn folder(name: &str) -> PathBuf {
        let folder = env::temp_dir().join(format!("zk-{}-{name}", process::id()));
        fs::create_dir_all(&folder).unwrap();
        folder
    }

    #[test]
    fn the_second_one_hands_its_link_to_the_first() {
        let folder = folder("two");
        let mut first = once::first::<Door>(&folder, false).expect("nobody else is there");
        assert!(once::first::<Door>(&folder, false).is_none());
        // Before the first one listens, and after.
        Door::say(&folder, "zekktris://channel/1").unwrap();
        let (tell, told) = mpsc::channel();
        first.listen(move |link| tell.send(link).unwrap());
        Door::say(&folder, "").unwrap();
        Door::say(&folder, "zekktris://channel/2").unwrap();
        let next = || told.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(next().as_deref(), Some("zekktris://channel/1"));
        assert_eq!(next(), None);
        assert_eq!(next().as_deref(), Some("zekktris://channel/2"));
        // The place is free once the first one is gone.
        drop(first);
        assert!(once::first::<Door>(&folder, true).is_some());
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn a_visitor_who_says_too_much_or_nothing_at_all_stops_nobody() {
        let folder = folder("odd");
        let door = Door::open(&folder).unwrap();
        assert!(Door::open(&folder).is_err(), "there is only one");
        let (tell, told) = mpsc::channel();
        thread::spawn(move || while tell.send(door.hear().unwrap()).is_ok() {});
        let silent = File::options().write(true).open(pipe_for(&folder)).unwrap();
        let began = Instant::now();
        Door::say(&folder, &"x".repeat(100_000)).unwrap();
        assert!(began.elapsed() < 2 * PATIENCE);
        Door::say(&folder, "zekktris://channel/1").unwrap();
        let next = || told.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(next(), None);
        assert_eq!(next().map(|link| link.len()), Some(LONGEST));
        assert_eq!(next().as_deref(), Some("zekktris://channel/1"));
        drop(silent);
        fs::remove_dir_all(folder).unwrap();
    }

    // ── Web requests ──

    /// Answers each address with what stands behind it, and gives its own.
    fn server(answers: &'static [(&'static str, &'static str)]) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        thread::spawn(move || {
            for mut visitor in listener.incoming().map_while(Result::ok) {
                let mut asked = String::new();
                let _ = BufReader::new(&visitor).read_line(&mut asked);
                let path = asked.split(' ').nth(1).unwrap_or_default();
                let answer = answers.iter().find(|(at, _)| *at == path).map_or("HTTP/1.1 404 Not Found\r\n\r\n", |(_, answer)| answer);
                let _ = visitor.write_all(answer.as_bytes());
            }
        });
        origin
    }

    #[test]
    fn an_answer_says_where_it_came_from_after_all_redirects() {
        let origin = server(&[
            ("/old?a=b", "HTTP/1.1 302 Found\r\nLocation: /new\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"),
            ("/new", "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\n\u{e9} ok"),
        ]);
        let reply = get(&format!("{origin}/old?a=b")).unwrap();
        assert_eq!((reply.address, reply.status, &*reply.body), (format!("{origin}/new"), 200, "\u{e9} ok"));
        assert_eq!(get(&format!("{origin}/nowhere")).unwrap().status, 404);
    }

    #[test]
    fn a_server_without_https_is_told_from_one_that_isnt_there() {
        let plain = server(&[]).replace("http:", "https:");
        assert_eq!(get(&plain), Err(NoReply::NotHttps));
        assert_eq!(get("http://127.0.0.1:1"), Err(NoReply::Unreachable));
        assert_eq!(get("not an address"), Err(NoReply::Unreachable));
    }

    // ── Questions ──

    #[test]
    fn a_second_dialog_waits_for_the_first() {
        static OPEN: AtomicUsize = AtomicUsize::new(0);
        let (tell, told) = mpsc::channel();
        for _ in 0..2 {
            let tell = tell.clone();
            let show = move || {
                let others = OPEN.fetch_add(1, Ordering::Relaxed);
                thread::sleep(Duration::from_millis(100));
                OPEN.fetch_sub(1, Ordering::Relaxed);
                let _ = tell.send(others);
            };
            in_turn(show, drop);
        }
        let next = || told.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!([next(), next()], [0, 0]);
    }
}
