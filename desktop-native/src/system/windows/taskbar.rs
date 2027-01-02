//! The window's button in the taskbar: its icon, and a red dot on it while something is unread.

use super::pictures::{self, Picture};
use super::{handle, id, notes, with_com};
use std::cell::Cell;
use std::sync::LazyLock;
use std::{env, thread};
use tao::platform::windows::WindowExtWindows;
use tao::window::{Icon, UserAttentionType, Window};
use windows::Win32::Foundation::*;
use windows::Win32::Storage::EnhancedStorage::PKEY_Title;
use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance};
use windows::Win32::UI::HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi};
use windows::Win32::UI::Shell::Common::{IObjectArray, IObjectCollection};
use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;
use windows::Win32::UI::Shell::{
    DefSubclassProc, DestinationList, EnumerableObjectCollection, ICustomDestinationList, IShellLinkW, ITaskbarList3,
    SetWindowSubclass, ShellLink, TaskbarList,
};
use windows::Win32::UI::WindowsAndMessaging::{RegisterWindowMessageW, SM_CXSMICON};
use windows::core::{HSTRING, Interface, Result, w};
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

/// The website's icon, for the taskbar and for the notifications.
pub fn show_icons(window: &Window, icons: &Icons) {
    if let Some(icon) = &icons.window {
        notes::wear(&icon.0);
    }
    let drawn = |size: f64| {
        let picture = Picture::of(&icons.window.as_ref()?.0, (size * window.scale_factor()) as u32)?;
        Icon::from_rgba(picture.dots, picture.wide, picture.wide).ok()
    };
    if let (Some(small), Some(large)) = (drawn(16.0), drawn(32.0)) {
        window.set_window_icon(Some(small));
        window.set_taskbar_icon(Some(large));
    }
}

/// What the right mouse button offers on the program's button in the taskbar, besides what Windows has there by itself.
pub fn offer_the_window() {
    thread::spawn(|| with_com(offer));
}

/// The entry starts the program once more, and that brings the window of the one that runs.
fn offer() -> Result<()> {
    let program = HSTRING::from(env::current_exe()?.as_os_str());
    // SAFETY: COM runs on this thread (`with_com`), and all texts live until Windows has its own copies.
    unsafe {
        let open: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
        open.SetPath(&program)?;
        open.SetIconLocation(&program, 0)?;
        open.SetDescription(w!("Open the Zekktris window"))?;
        let about: IPropertyStore = open.cast()?;
        about.SetValue(&PKEY_Title, &PROPVARIANT::from("Open Zekktris"))?;
        about.Commit()?;
        let all: IObjectCollection = CoCreateInstance(&EnumerableObjectCollection, None, CLSCTX_INPROC_SERVER)?;
        all.AddObject(&open)?;
        let list: ICustomDestinationList = CoCreateInstance(&DestinationList, None, CLSCTX_INPROC_SERVER)?;
        list.SetAppID(&HSTRING::from(id()))?;
        let _taken_out: IObjectArray = list.BeginList(&mut 0)?;
        list.AddUserTasks(&all)?;
        list.CommitList()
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
        let dot = if count > 0 { Picture::of(pictures::UNREAD, wide).and_then(|picture| picture.icon()) } else { None };
        let taskbar: ITaskbarList3 = CoCreateInstance(&TaskbarList, None, CLSCTX_INPROC_SERVER)?;
        taskbar.HrInit()?;
        taskbar.SetOverlayIcon(window, dot.as_ref().map(|dot| dot.0).unwrap_or_default(), &HSTRING::from(format!("{count} unread")))
    })
}
