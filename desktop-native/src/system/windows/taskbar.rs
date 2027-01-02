//! The window's button in the taskbar: its icon, and a red dot on it while something is unread.

use super::pictures::Picture;
use super::{handle, with_com};
use std::cell::Cell;
use std::sync::LazyLock;
use tao::platform::windows::WindowExtWindows;
use tao::window::{Icon, UserAttentionType, Window};
use windows::Win32::Foundation::*;
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance};
use windows::Win32::UI::HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi};
use windows::Win32::UI::Shell::{DefSubclassProc, ITaskbarList3, SetWindowSubclass, TaskbarList};
use windows::Win32::UI::WindowsAndMessaging::{RegisterWindowMessageW, SM_CXSMICON};
use windows::core::{HSTRING, Result, w};
use zekktris_desktop::bridge::Icons;

thread_local! {
    /// Only the main window has such a number.
    static UNREAD: Cell<u32> = const { Cell::new(0) };
}

/// Said to a window when it gets its button.
static NEW_BUTTON: LazyLock<u32> = LazyLock::new(|| {
    // SAFETY: hands over a name that lives forever.
    unsafe { RegisterWindowMessageW(w!("TaskbarButtonCreated")) }
});

/// The website's icon, for the title bar and for the taskbar.
pub fn show_icons(window: &Window, icons: &Icons) {
    let drawn = |size: f64| {
        let picture = Picture::of(&icons.window.as_ref()?.0, (size * window.scale_factor()) as u32)?;
        Icon::from_rgba(picture.dots, picture.wide, picture.wide).ok()
    };
    if let (Some(small), Some(large)) = (drawn(16.0), drawn(32.0)) {
        window.set_window_icon(Some(small));
        window.set_taskbar_icon(Some(large));
    }
}

/// The button blinks a few times and stays lit, until somebody comes.
pub fn ask_for_a_look(window: &Window, asks: bool) {
    window.request_user_attention(asks.then_some(UserAttentionType::Informational));
}

/// Windows has no number for it, so there is a dot. The number is for whoever has the screen read to them.
pub fn show_unread(window: &Window, count: u32) {
    UNREAD.set(count);
    let window = handle(window);
    // SAFETY: `told` is there as long as the program, and it gets nothing but numbers.
    let _ = unsafe { SetWindowSubclass(window, Some(told), 1, 0) };
    let _ = mark(window);
}

/// Hears what the window is told, before tao does.
unsafe extern "system" fn told(window: HWND, message: u32, one: WPARAM, two: LPARAM, _: usize, _: usize) -> LRESULT {
    // A window that was hidden has a new one each time, and the dot went with the old one.
    if message == *NEW_BUTTON {
        let _ = mark(window);
    }
    // SAFETY: passes on what came.
    unsafe { DefSubclassProc(window, message, one, two) }
}

fn mark(window: HWND) -> Result<()> {
    let count = UNREAD.get();
    // SAFETY: asks about the window. The icon and the text live until the taskbar has its own copies.
    with_com(|| unsafe {
        let wide = GetSystemMetricsForDpi(SM_CXSMICON, GetDpiForWindow(window)) as u32;
        let dot = if count > 0 { Picture::dot(wide).icon() } else { None };
        let taskbar: ITaskbarList3 = CoCreateInstance(&TaskbarList, None, CLSCTX_INPROC_SERVER)?;
        taskbar.HrInit()?;
        taskbar.SetOverlayIcon(window, dot.as_ref().map(|dot| dot.0).unwrap_or_default(), &HSTRING::from(format!("{count} unread")))
    })
}
