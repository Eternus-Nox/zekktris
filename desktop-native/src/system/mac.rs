//! macOS. Everything here belongs to the main thread, except `get`, `fetch` and `take`.

mod update;

#[cfg(feature = "stand-in")]
mod clipboard;
mod computer;
#[cfg(feature = "stand-in")]
mod dropped;
mod menus;
mod notes;
mod pictures;

use super::split;
use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{ClassType, MainThreadMarker, MainThreadOnly, Message, class, msg_send};
use objc2_app_kit::{
    NSAlert, NSAlertFirstButtonReturn, NSAppearance, NSAppearanceCustomization, NSAppearanceNameDarkAqua, NSApplication,
    NSColor, NSModalResponse, NSModalResponseOK, NSOpenPanel, NSRequestUserAttentionType, NSSavePanel, NSTextField,
    NSWindow, NSWindowCollectionBehavior, NSWindowStyleMask, NSWorkspace,
};
use objc2_foundation::{
    NSActivityOptions, NSAppleEventManager, NSArray, NSBundle, NSData, NSError, NSFileManager, NSHTTPURLResponse, NSPoint,
    NSProcessInfo, NSRect, NSSearchPathDirectory, NSSearchPathDomainMask, NSSize, NSString, NSTimer, NSURL,
    NSURLErrorDomain, NSURLResponse, NSURLSession, NSURLSessionConfiguration, NSURLSessionTask, ns_string,
};
use std::ffi::{OsStr, c_int, c_void};
use std::os::unix::ffi::OsStrExt;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::{cell::Cell, env, fs, io, mem, path::Path, path::PathBuf, process, process::Command, ptr::NonNull, time::Duration};
use tao::dpi::{LogicalPosition, LogicalSize};
use tao::event_loop::EventLoop;
use tao::monitor::MonitorHandle;
use tao::platform::macos::{EventLoopExtMacOS, WindowExtMacOS};
use tao::window::{Window, WindowBuilder};
use zekktris_desktop::app::Start;
use zekktris_desktop::bridge::Edge;
use zekktris_desktop::config::{Colour, Point, Screen, Size, Theme};
use zekktris_desktop::log;
pub use computer::{read as read_computer, stay_awake, watch as watch_computer};
pub use menus::{Tray, menu_bar};
pub use notes::Notes;
pub use pictures::show_icons;
pub use zekktris_desktop::once::Socket as Door;
use zekktris_desktop::server::{LONGEST_REPLY, NoReply, Reply};
pub use update::{ask_to_update, fetch, is_being_replaced, is_guarded, say_about_updates, take, tidy};

/// The id macOS knows this program by. Everything that is stored lies under it. Outside a bundle there is none, and
/// then it is the one of the tests: nobody's real settings are touched by accident.
pub fn id() -> String {
    NSBundle::mainBundle().bundleIdentifier().map_or_else(|| "test.zekktris.desktop".to_owned(), |id| id.to_string())
}

/// Where the program keeps its own files.
pub fn data_folder() -> PathBuf {
    let folder = env::home_dir().unwrap_or_default().join("Library/Application Support").join(id());
    // Where this isn't allowed the program forgets its settings, but it runs.
    let _ = fs::create_dir_all(&folder);
    folder
}

/// What the app of Electron has left is of no use here: another browser wrote it.
pub fn before_this_one() -> Option<PathBuf> {
    None
}

unsafe extern "C" {
    fn proc_pidpath(process: c_int, path: *mut c_void, length: u32) -> c_int;
}

/// Where the app lies now, or the program if it isn't in one. Somebody may have moved it since it started: Rust and
/// `NSBundle` know only where it was then.
fn place() -> io::Result<PathBuf> {
    let mut path = [0_u8; 4_096];
    // SAFETY: writes into `path`, which is as long as it says.
    let length = unsafe { proc_pidpath(process::id() as c_int, path.as_mut_ptr().cast(), path.len() as u32) };
    if length <= 0 {
        return Err(io::Error::last_os_error());
    }
    let program = Path::new(OsStr::from_bytes(&path[..length as usize]));
    // In `Zekktris.app/Contents/MacOS`.
    let app = program.ancestors().nth(3).filter(|app| app.extension().is_some_and(|e| e == "app"));
    Ok(app.unwrap_or(program).to_owned())
}

pub fn version() -> isize {
    NSProcessInfo::processInfo().operatingSystemVersion().majorVersion
}

/// Which system and which engine this is, for the log.
pub fn about() -> String {
    let system = NSProcessInfo::processInfo().operatingSystemVersionString();
    let webkit = NSBundle::bundleWithIdentifier(ns_string!("com.apple.WebKit"))
        .and_then(|it| it.objectForInfoDictionaryKey(ns_string!("CFBundleVersion")))
        .and_then(|version| version.downcast::<NSString>().ok());
    format!("macOS {system}, WebKit {}", webkit.map_or_else(|| "?".to_owned(), |version| version.to_string()))
}

/// Hands an address to the browser or the mail program. `trust::outside` has looked at it.
pub fn open_outside(address: &str) {
    if cfg!(feature = "stand-in") {
        return;
    }
    if let Some(url) = NSURL::URLWithString(&NSString::from_str(address)) {
        NSWorkspace::sharedWorkspace().openURL(&url);
    }
}

/// Shows a file in the program somebody reads such files with.
pub fn open_file(file: &Path) {
    if !cfg!(feature = "stand-in") {
        NSWorkspace::sharedWorkspace().openURL(&NSURL::fileURLWithPath(&NSString::from_str(&file.to_string_lossy())));
    }
}

/// Starts the program once more. The new one waits until this one is gone (`once.rs`). macOS starts it, not this
/// program: what a program starts itself counts as a part of it, also for the microphone and the camera.
pub fn start_again(given: &[&str]) -> io::Result<()> {
    if cfg!(feature = "stand-in") {
        return Ok(());
    }
    let place = place()?;
    let mut start = if place.extension().is_some_and(|e| e == "app") {
        let mut open = Command::new("/usr/bin/open");
        open.arg("-n").arg(place).arg("--args");
        open
    } else {
        Command::new(place)
    };
    start.args(given).spawn().map(drop)
}

/// Every Mac has one, so this is a fault of ours.
pub fn no_web_view<T>(error: wry::Error) -> T {
    panic!("there is no web view: {error}")
}

// ── The window ──

/// Before the event loop runs. The program doesn't take the keyboard away from anybody before its window is shown: it
/// may have been started at login.
pub fn prepare<T>(events: &mut EventLoop<T>, _: &Start) {
    stay_quick();
    events.set_activate_ignoring_other_apps(false);
    #[cfg(feature = "stand-in")]
    stand_in::stay_aside(events);
}

/// macOS slows down a program whose window nobody sees, and this one passes on what arrives. The computer may still go to
/// sleep.
fn stay_quick() {
    let why = NSString::from_str("Messages and calls arrive while the window is hidden");
    let options = NSActivityOptions::UserInitiatedAllowingIdleSystemSleep;
    let activity = NSProcessInfo::processInfo().beginActivityWithOptions_reason(options, &why);
    // It ends with the program.
    mem::forget(activity);
}

/// The bar at the top with the title and the round buttons is macOS's own. It takes its colour from the window, and the
/// writing on it is light, whatever somebody has chosen for the rest of their Mac: every theme of the website is dark.
pub fn dress(window: &Window, theme: &Theme) {
    let window = ns(window);
    window.setTitlebarAppearsTransparent(true);
    // Otherwise macOS decides by itself whether a window may fill the screen.
    if window.styleMask().contains(NSWindowStyleMask::Resizable) {
        window.setCollectionBehavior(NSWindowCollectionBehavior::FullScreenPrimary);
    }
    // SAFETY: a name of AppKit's own.
    window.setAppearance(NSAppearance::appearanceNamed(unsafe { NSAppearanceNameDarkAqua }).as_deref());
    paint(&window, theme.bar);
}

pub fn colour(window: &Window, theme: &Theme) {
    paint(&ns(window), theme.bar);
}

fn paint(window: &NSWindow, Colour(red, green, blue): Colour) {
    let [red, green, blue] = [red, green, blue].map(|part| f64::from(part) / 255.0);
    window.setBackgroundColor(Some(&NSColor::colorWithSRGBRed_green_blue_alpha(red, green, blue, 1.0)));
}

/// The bar is the system's, and so are all edges of the window.
pub fn framed(window: WindowBuilder) -> WindowBuilder {
    window
}

pub fn pull(_: &Window, _: Edge) {}

/// On a Mac each window is for itself.
pub fn dialog_of(_: Option<&Window>, dialog: WindowBuilder) -> WindowBuilder {
    dialog
}

pub fn waits(_: &Window, _: bool) {}

/// Brings a window that is shown to the front, and the keyboard to it. tao does nothing for one that is just coming up
/// from the Dock.
pub fn come_forward(window: &Window) {
    if cfg!(feature = "stand-in") {
        return;
    }
    let window = ns(window);
    window.makeKeyAndOrderFront(None);
    #[expect(deprecated, reason = "the newer one only asks, and then the window stays behind others")]
    NSApplication::sharedApplication(window.mtm()).activateIgnoringOtherApps(true);
}

/// Whether a window fills the screen and has to leave that before it hides: otherwise an empty black screen stays
/// behind. It leaves as if somebody had pressed the green button, so tao knows when it is over.
pub fn leaves_the_full_screen_first(window: &Window) -> bool {
    let fills = window.fullscreen().is_some();
    if fills {
        ns(window).toggleFullScreen(None);
    }
    fills
}

pub fn screen(of: MonitorHandle) -> Screen {
    let scale = of.scale_factor();
    let (at, size): (LogicalPosition<f64>, LogicalSize<f64>) = (of.position().to_logical(scale), of.size().to_logical(scale));
    Screen { at: Point { x: at.x, y: at.y }, size: Size { width: size.width, height: size.height }, scale: 1.0 }
}

pub fn put_at(window: &Window, at: Point) {
    window.set_outer_position(LogicalPosition::new(at.x, at.y));
}

pub fn place_of(window: &Window) -> Option<Point> {
    let at: LogicalPosition<f64> = window.outer_position().ok()?.to_logical(window.scale_factor());
    Some(Point { x: at.x, y: at.y })
}

/// Where a window goes that has no place of its own.
pub fn put_in_the_middle(window: &Window, _: Option<&Window>) {
    ns(window).center();
}

/// The size of what is inside. tao measures a view that wry has taken out of the window.
pub fn inner_size(window: &Window) -> Size {
    let window = ns(window);
    let size = window.contentRectForFrameRect(window.frame()).size;
    Size { width: size.width, height: size.height }
}

/// On the icon in the Dock.
pub fn show_unread(window: &Window, count: u32) {
    window.set_badge_label((count > 0).then(|| count.to_string()));
}

pub fn show_title(window: &Window, title: &str) {
    window.set_title(title);
}

/// Here the system takes the pictures for whoever chooses what to share. It can show this window too.
pub fn leave_out(_: &Window, _: bool) {}

/// The icon in the Dock jumps once, unless the program is in front. There is nothing to take back.
pub fn ask_for_a_look(window: &Window, asks: bool) {
    if asks {
        NSApplication::sharedApplication(ns(window).mtm()).requestUserAttention(NSRequestUserAttentionType::InformationalRequest);
    }
}

pub fn handle(window: &Window) -> &NSWindow {
    // SAFETY: tao gives the address of its own NSWindow, which lives at least as long as `window`.
    unsafe { window.ns_window().cast::<NSWindow>().as_ref() }.expect("a window has an NSWindow")
}

fn ns(window: &Window) -> Retained<NSWindow> {
    handle(window).retain()
}

// ── Start at login ──

// SMAppService, which has no Rust names yet.
#[link(name = "ServiceManagement", kind = "framework")]
unsafe extern "C" {}

/// Whether macOS starts the program when somebody signs in. `None` in a test.
pub fn starts_at_login() -> Option<bool> {
    (!cfg!(feature = "stand-in")).then(|| login_status() == LOGIN_ON)
}

const LOGIN_ON: isize = 1;
/// Somebody has switched it off in the system's settings, and only there it can be switched on again.
const LOGIN_FORBIDDEN: isize = 2;

/// Has macOS start the program at login, or no more. Gives what is true afterwards.
pub fn start_at_login(on: bool) -> bool {
    if cfg!(feature = "stand-in") {
        return on;
    }
    // SAFETY: both take a place for an error, or null, and give a yes or no. The program itself is always there.
    let _: bool = unsafe {
        let this: Retained<AnyObject> = msg_send![class!(SMAppService), mainAppService];
        let nowhere = std::ptr::null_mut::<*mut NSError>();
        if on { msg_send![&*this, registerAndReturnError: nowhere] } else { msg_send![&*this, unregisterAndReturnError: nowhere] }
    };
    let status = login_status();
    log::add(&format!("start at login, wanted: {on}, macOS says: {status}"));
    if on && status == LOGIN_FORBIDDEN {
        // SAFETY: takes nothing and gives nothing.
        let _: () = unsafe { msg_send![class!(SMAppService), openSystemSettingsLoginItems] };
    }
    status == LOGIN_ON
}

fn login_status() -> isize {
    // SAFETY: an object that is always there, and a number of it.
    unsafe {
        let this: Retained<AnyObject> = msg_send![class!(SMAppService), mainAppService];
        msg_send![&*this, status]
    }
}

/// Whether macOS has started the program at login, and not somebody by hand. It says so only while the program starts.
pub fn started_at_login() -> bool {
    let code = |name: &[u8; 4]| u32::from_be_bytes(*name);
    let Some(event) = NSAppleEventManager::sharedAppleEventManager().currentAppleEvent() else { return false };
    // SAFETY: an event has a number, and may have something under a name. Names and numbers are four letters each.
    unsafe {
        let what: u32 = msg_send![&*event, eventID];
        let about: Option<Retained<AnyObject>> = msg_send![&*event, paramDescriptorForKeyword: code(b"prdt")];
        let Some(about) = about else { return false };
        let about: u32 = msg_send![&*about, enumCodeValue];
        (what, about) == (code(b"oapp"), code(b"lgit"))
    }
}

// ── Questions and files ──
//
// All of them are sheets that hang on the window and answer later. A panel that waits for its answer would stand
// inside tao's event handler, and everything else with it.

/// Calls `f` the first time and never again. Blocks can be called often, the answer comes once.
fn once<A>(f: impl FnOnce(A) + 'static) -> impl Fn(A) + 'static {
    let f = Cell::new(Some(f));
    move |answer| {
        if let Some(f) = f.take() {
            f(answer);
        }
    }
}

fn alert(text: &str, mtm: MainThreadMarker) -> Retained<NSAlert> {
    let alert = NSAlert::new(mtm);
    let (question, rest) = split(text);
    alert.setMessageText(&NSString::from_str(question));
    alert.setInformativeText(&NSString::from_str(rest));
    alert.addButtonWithTitle(&NSString::from_str("OK"));
    // As it is made, nobody could quit while it is open, and it would stop the whole Mac from starting again.
    alert.window().setPreventsApplicationTerminationWhenModal(false);
    #[cfg(feature = "stand-in")]
    stand_in::unseen(&alert.window());
    alert
}

/// `alert()` of the page.
pub fn say(window: &NSWindow, text: &str, done: impl FnOnce() + 'static) {
    let done = once(move |_: NSModalResponse| done());
    alert(text, window.mtm()).beginSheetModalForWindow_completionHandler(window, Some(&RcBlock::new(done)));
}

/// `confirm()` of the page.
pub fn ask(window: &NSWindow, text: &str, done: impl FnOnce(bool) + 'static) {
    let alert = alert(text, window.mtm());
    alert.addButtonWithTitle(&NSString::from_str("Cancel"));
    let done = once(move |answer| done(answer == NSAlertFirstButtonReturn));
    alert.beginSheetModalForWindow_completionHandler(window, Some(&RcBlock::new(done)));
}

/// `prompt()` of the page.
pub fn ask_for_text(window: &NSWindow, text: &str, default: &str, done: impl FnOnce(Option<String>) + 'static) {
    let mtm = window.mtm();
    let alert = alert(text, mtm);
    alert.addButtonWithTitle(&NSString::from_str("Cancel"));
    let field = NSTextField::initWithFrame(
        NSTextField::alloc(mtm),
        NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(260.0, 24.0)),
    );
    field.setStringValue(&NSString::from_str(default));
    alert.setAccessoryView(Some(&field));
    alert.window().setInitialFirstResponder(Some(&field));
    let done = once(move |answer| {
        done((answer == NSAlertFirstButtonReturn).then(|| field.stringValue().to_string()));
    });
    alert.beginSheetModalForWindow_completionHandler(window, Some(&RcBlock::new(done)));
}

/// Takes away the question or the panel that hangs on the window. Its answer is "no".
pub fn end_question(window: &NSWindow) {
    if let Some(sheet) = window.attachedSheet() {
        window.endSheet(&sheet);
    }
}

/// Shows a panel for files as soon as nothing else hangs on the window. macOS drops one that comes before that, and whoever
/// asked for it would wait forever. (A question waits for its turn by itself.)
fn when_free(window: Retained<NSWindow>, show: impl FnOnce(&NSWindow) + 'static) {
    if window.attachedSheet().is_none() {
        return show(&window);
    }
    let again = once(move |_: NonNull<NSTimer>| when_free(window, show));
    // SAFETY: the timer runs on the thread it was made on, so nothing in it changes threads.
    unsafe { NSTimer::scheduledTimerWithTimeInterval_repeats_block(0.2, false, &RcBlock::new(again)) };
}

/// Lets somebody choose files. `None`: they didn't.
pub fn choose_files(
    window: &NSWindow,
    many: bool,
    folders: bool,
    done: impl FnOnce(Option<Retained<NSArray<NSURL>>>) + 'static,
) {
    #[cfg(feature = "stand-in")]
    if let Some(files) = crate::stand_in::next_files() {
        return done(files.map(|files| stand_in::urls(&files)));
    }
    when_free(window.retain(), move |window| {
        // SAFETY: openPanel takes nothing and gives a panel or nil. objc2 believes it never gives nil, but it does when
        // the system's part of the panel can't start.
        let panel: Option<Retained<NSOpenPanel>> = unsafe { msg_send![NSOpenPanel::class(), openPanel] };
        let Some(panel) = panel else { return done(None) };
        #[cfg(feature = "stand-in")]
        stand_in::unseen(&panel);
        panel.setAllowsMultipleSelection(many);
        panel.setCanChooseDirectories(folders);
        panel.setCanChooseFiles(true);
        let chosen = panel.clone();
        let done = once(move |answer| done((answer == NSModalResponseOK).then(|| chosen.URLs())));
        panel.beginSheetModalForWindow_completionHandler(window, &RcBlock::new(done));
    });
}

/// "Save as". `None`: they changed their mind.
pub fn save_as(window: &NSWindow, name: &str, done: impl FnOnce(Option<PathBuf>) + 'static) {
    #[cfg(feature = "stand-in")]
    if let Some(place) = crate::stand_in::next_place() {
        return done(place);
    }
    let name = NSString::from_str(name);
    when_free(window.retain(), move |window| {
        // SAFETY: as for openPanel.
        let panel: Option<Retained<NSSavePanel>> = unsafe { msg_send![NSSavePanel::class(), savePanel] };
        let Some(panel) = panel else { return done(None) };
        #[cfg(feature = "stand-in")]
        stand_in::unseen(&panel);
        panel.setNameFieldStringValue(&name);
        panel.setCanCreateDirectories(true);
        panel.setExtensionHidden(false);
        let chosen = panel.clone();
        let done = once(move |answer| {
            let url = (answer == NSModalResponseOK).then(|| chosen.URL()).flatten();
            done(url.and_then(|url| url.path()).map(|path| PathBuf::from(path.to_string())));
        });
        panel.beginSheetModalForWindow_completionHandler(window, &RcBlock::new(done));
    });
}

/// A new, empty folder on the same disk as `target`, for a file that isn't whole yet. The system clears such folders
/// away if the program can't.
pub fn folder_beside(target: &Path) -> io::Result<PathBuf> {
    let folder = NSFileManager::defaultManager().URLForDirectory_inDomain_appropriateForURL_create_error(
        NSSearchPathDirectory::ItemReplacementDirectory,
        NSSearchPathDomainMask::UserDomainMask,
        Some(&NSURL::fileURLWithPath(&NSString::from_str(&target.to_string_lossy()))),
        true,
    );
    let path = folder.ok().and_then(|url| url.path());
    path.map(|path| PathBuf::from(path.to_string())).ok_or_else(|| io::ErrorKind::NotFound.into())
}

// ── Web requests ──

/// Asks an address once and waits for the answer, for ten seconds at most. Not on the main thread.
pub fn get(address: &str) -> Result<Reply, NoReply> {
    let url = NSURL::URLWithString(&NSString::from_str(address)).ok_or(NoReply::Unreachable)?;
    // Nothing is stored, and nothing stored is sent along.
    let config = NSURLSessionConfiguration::ephemeralSessionConfiguration();
    config.setTimeoutIntervalForResource(10.0);
    let session = NSURLSession::sessionWithConfiguration(&config);
    let (send, answer) = mpsc::channel();
    let done = RcBlock::new(move |data: *mut NSData, response: *mut NSURLResponse, error: *mut NSError| {
        // SAFETY: each is nil or an object that lives for as long as this block runs.
        let (data, response, error) = unsafe { (data.as_ref(), response.as_ref(), error.as_ref()) };
        // An answer that breaks off has both: a status and an error.
        let _ = send.send(error.map_or_else(|| reply(data, response).ok_or(NoReply::Unreachable), |error| Err(no_reply(error))));
    });
    // SAFETY: the block takes the three things this method gives it. It may run on any thread: all it holds is the
    // channel, which may move between threads.
    let task = unsafe { session.dataTaskWithURL_completionHandler(&url, &done) };
    task.resume();
    session.finishTasksAndInvalidate();
    wait_for(&task, &answer, LONGEST_REPLY as u64).unwrap_or(Err(NoReply::Unreachable))
}

/// Waits for what a request brings. One that brings more than `most` bytes is ended: it isn't what was asked for, it may
/// never end, and it would fill the memory or the disk. Its block hears of it.
fn wait_for<T>(task: &NSURLSessionTask, answer: &Receiver<T>, most: u64) -> Option<T> {
    loop {
        match answer.recv_timeout(Duration::from_millis(100)) {
            Ok(it) => return Some(it),
            Err(RecvTimeoutError::Timeout) if task.countOfBytesReceived() > most as i64 => task.cancel(),
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return None,
        }
    }
}

fn reply(data: Option<&NSData>, response: Option<&NSURLResponse>) -> Option<Reply> {
    let response = response?.downcast_ref::<NSHTTPURLResponse>()?;
    Some(Reply {
        address: response.URL()?.absoluteString()?.to_string(),
        status: response.statusCode().try_into().ok()?,
        body: data.map(|data| String::from_utf8_lossy(&data.to_vec()).into_owned()).unwrap_or_default(),
    })
}

fn no_reply(error: &NSError) -> NoReply {
    // SAFETY: a constant of the system.
    let of_the_web = unsafe { error.domain().isEqualToString(NSURLErrorDomain) };
    match error.code() {
        -1200 if of_the_web => NoReply::NotHttps,
        -1206..=-1201 if of_the_web => NoReply::Certificate,
        _ => NoReply::Unreachable,
    }
}

// ── For tests only ──

/// A window the owner of the computer doesn't notice, and the hand that presses its buttons.
#[cfg(feature = "stand-in")]
pub mod stand_in {
    use super::*;
    use objc2::runtime::{AnyClass, AnyObject, Bool, Sel};
    use objc2::{AnyThread, ffi, sel};
    use objc2_app_kit::{NSButton, NSEvent, NSEventModifierFlags, NSEventType, NSImage, NSMenu, NSView};
    use objc2_foundation::{NSNotificationCenter, NSOperationQueue};
    use std::cell::RefCell;
    use tao::platform::macos::ActivationPolicy;

    pub use super::clipboard::copied;
    pub use super::dropped::{drag, let_go};

    /// No icon in the Dock, no keyboard, not the clipboard that is in use, and no menu on the screen.
    pub fn stay_aside<T>(events: &mut EventLoop<T>) {
        super::clipboard::keep_apart();
        write_menus_down();
        events.set_activation_policy(ActivationPolicy::Accessory);
        events.set_activate_ignoring_other_apps(false);
    }

    /// Nearly invisible, and no click hits it. Not quite: what nobody can see, WebKit doesn't draw.
    pub fn unseen(window: &NSWindow) {
        window.setAlphaValue(0.02);
        window.setIgnoresMouseEvents(true);
    }

    /// Makes the window believe it is the one in front, for as long as it is open. WebKit asks it, and a page that isn't
    /// in front gets neither microphone nor screen.
    pub fn believe_in_front(window: &Window) {
        extern "C" fn is_open(window: &NSWindow, _: Sel) -> Bool {
            Bool::new(window.isVisible())
        }
        unseen(&ns(window));
        // SAFETY: these methods take nothing and give a yes or no, like `is_open`. The class is tao's own.
        unsafe {
            let class: *const AnyClass = msg_send![&*ns(window), class];
            for which in [sel!(isKeyWindow), sel!(isMainWindow), sel!(hasKeyAppearance)] {
                let is_open = mem::transmute::<extern "C" fn(&NSWindow, Sel) -> Bool, objc2::runtime::Imp>(is_open);
                ffi::class_replaceMethod(class.cast_mut(), which, is_open, c"B@:".as_ptr());
            }
        }
        believe_it_has_the_keyboard(&ns(window));
    }

    thread_local! {
        static WITH_KEYBOARD: RefCell<Option<Retained<NSWindow>>> = const { RefCell::new(None) };
    }

    /// The same for the whole program: an entry of the menus asks it whose turn it is. The last window that was made.
    fn believe_it_has_the_keyboard(window: &NSWindow) {
        extern "C" fn window_in_front(_: &AnyObject, _: Sel) -> *const NSWindow {
            WITH_KEYBOARD.with_borrow(|window| window.as_ref().filter(|window| window.isVisible()).map_or(std::ptr::null(), Retained::as_ptr))
        }
        WITH_KEYBOARD.set(Some(window.retain()));
        let app = NSApplication::sharedApplication(window.mtm());
        // SAFETY: these methods take nothing and give a window or none, like `window_in_front`. The class is tao's own.
        unsafe {
            let class: *const AnyClass = msg_send![&*app, class];
            for which in [sel!(keyWindow), sel!(mainWindow)] {
                let it = mem::transmute::<extern "C" fn(&AnyObject, Sel) -> *const NSWindow, objc2::runtime::Imp>(window_in_front);
                ffi::class_replaceMethod(class.cast_mut(), which, it, c"@@:".as_ptr());
            }
        }
    }

    /// The bar with the title and the round buttons, as the window itself draws it. Nothing else of the screen.
    pub fn bar(window: &Window) -> Option<Vec<u8>> {
        let window = ns(window);
        // SAFETY: a window's content always lies in the view that draws its frame.
        let frame = unsafe { window.contentView()?.superview()? };
        let high = window.frame().size.height - window.contentRectForFrameRect(window.frame()).size.height;
        let all = frame.bounds();
        let bar = NSRect::new(NSPoint::new(0.0, all.size.height - high), NSSize::new(all.size.width, high));
        let dots = frame.bitmapImageRepForCachingDisplayInRect(bar)?;
        frame.cacheDisplayInRect_toBitmapImageRep(bar, &dots);
        let image = NSImage::initWithSize(NSImage::alloc(), bar.size);
        image.addRepresentation(&dots);
        super::pictures::png(&image, 1.0)
    }

    /// The icon in the Dock. It isn't there in a test, but macOS would show this one.
    pub fn dock_icon(window: &Window) -> Option<Vec<u8>> {
        super::pictures::png(&*NSApplication::sharedApplication(ns(window).mtm()).applicationIconImage()?, 1.0)
    }

    /// As "Hide Zekktris" in the menu bar does. That entry is grey here: it is only for the program in front.
    pub fn hide_all(window: &Window) {
        NSApplication::sharedApplication(ns(window).mtm()).hide(None);
    }

    /// Has WebKit ask again.
    pub fn say_in_front(window: &Window) {
        let window = ns(window);
        for what in ["NSWindowDidChangeOcclusionStateNotification", "NSWindowDidBecomeKeyNotification"] {
            // SAFETY: both come from a window, and say nothing else.
            unsafe {
                let center = NSNotificationCenter::defaultCenter();
                center.postNotificationName_object(&NSString::from_str(what), Some(&window));
            }
        }
    }

    /// What comes from macOS never comes in the middle of something else.
    pub fn later(f: impl Fn() + 'static) {
        // SAFETY: made and run on the main thread, so nothing in it changes threads.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&RcBlock::new(f)) };
    }

    /// A link, the way macOS hands it over: to the delegate.
    pub fn link(link: &str) {
        let urls = urls(&[PathBuf::from(link)]);
        later(move || {
            let app = NSApplication::sharedApplication(MainThreadMarker::new().expect("the main queue"));
            // SAFETY: the delegate is tao's and has this method, with these two things.
            let _: () = unsafe { msg_send![&*app.delegate().expect("tao's"), application: &*app, openURLs: &*urls] };
        });
    }

    /// The menu of the right mouse button would wait on the screen for somebody. The script hears what is in it instead, by
    /// WebKit's own names: they are the same in every language.
    fn write_menus_down() {
        type Show = unsafe extern "C" fn(&AnyClass, Sel, &NSMenu, *const NSEvent, *const NSView);
        unsafe extern "C" fn write_down(_: &AnyClass, _: Sel, menu: &NSMenu, _: *const NSEvent, _: *const NSView) {
            for entry in menu.itemArray().iter().filter(|entry| !entry.isSeparatorItem()) {
                // SAFETY: every entry has this method. It gives a text, or nothing.
                let name: Option<Retained<NSString>> = unsafe { msg_send![&*entry, identifier] };
                let name = name.unwrap_or_else(|| entry.title()).to_string();
                crate::stand_in::note(format!("Menu({})", name.trim_start_matches("WKMenuItemIdentifier")));
            }
        }
        let show = NSMenu::class().class_method(sel!(popUpContextMenu:withEvent:forView:)).expect("AppKit has it");
        // SAFETY: the new function takes what the method takes, and neither gives anything.
        unsafe { show.set_implementation(mem::transmute::<Show, objc2::runtime::Imp>(write_down)) };
    }

    /// A real click into the page, `x` and `y` from its upper left corner.
    pub fn click(window: &Window, x: f64, y: f64, right: bool) {
        let window = ns(window);
        let height = window.contentRectForFrameRect(window.frame()).size.height;
        let at = NSPoint::new(x, height - y);
        // Straight to the view: a window that isn't in front would keep the first click for itself.
        let Some(view) = window.contentView().and_then(|inside| inside.hitTest(at)) else { return };
        let (down, up) = if right { (NSEventType::RightMouseDown, NSEventType::RightMouseUp) } else { (NSEventType::LeftMouseDown, NSEventType::LeftMouseUp) };
        for (kind, pressure) in [(down, 1.0), (up, 0.0)] {
            let event = NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
                kind,
                at,
                NSEventModifierFlags::empty(),
                NSProcessInfo::processInfo().systemUptime(),
                window.windowNumber(),
                None,
                0,
                1,
                pressure,
            );
            let event = event.expect("a click");
            match kind {
                NSEventType::LeftMouseDown => view.mouseDown(&event),
                NSEventType::LeftMouseUp => view.mouseUp(&event),
                NSEventType::RightMouseDown => view.rightMouseDown(&event),
                _ => view.rightMouseUp(&event),
            }
        }
    }

    /// Where the keys are on an American keyboard. macOS goes by that, and not by the letter.
    fn place_of_key(letter: &str) -> u16 {
        let keys = [
            ("a", 0), ("z", 6), ("x", 7), ("c", 8), ("v", 9), ("r", 15), ("=", 24), ("-", 27), ("0", 29), ("\u{1b}", 53), ("+", 69),
        ];
        keys.iter().find(|(key, _)| *key == letter.to_lowercase()).map_or(u16::MAX, |(_, place)| *place)
    }

    /// Somebody presses a key, alone or as in "Cmd+Shift+Z". It goes the way of every key: first the page gets it, then
    /// the menus.
    pub fn key(window: &Window, keys: &str) {
        let window = ns(window);
        let app = NSApplication::sharedApplication(window.mtm());
        let mut held = NSEventModifierFlags::empty();
        let mut key = keys;
        for (name, flag) in [("Cmd+", NSEventModifierFlags::Command), ("Shift+", NSEventModifierFlags::Shift)] {
            if let Some(rest) = key.strip_prefix(name) {
                held |= flag;
                key = rest;
            }
        }
        let letter = NSString::from_str(key);
        for kind in [NSEventType::KeyDown, NSEventType::KeyUp] {
            let event = NSEvent::keyEventWithType_location_modifierFlags_timestamp_windowNumber_context_characters_charactersIgnoringModifiers_isARepeat_keyCode(
                kind,
                NSPoint::new(0.0, 0.0),
                held,
                NSProcessInfo::processInfo().systemUptime(),
                window.windowNumber(),
                None,
                &letter,
                &letter,
                false,
                place_of_key(key),
            );
            app.postEvent_atStart(&event.expect("a key"), false);
        }
    }

    /// Paths as file addresses, and a link as what it is.
    pub fn urls(of: &[PathBuf]) -> Retained<NSArray<NSURL>> {
        let url = |path: &PathBuf| {
            let text = NSString::from_str(&path.to_string_lossy());
            if path.is_absolute() { NSURL::fileURLWithPath(&text) } else { NSURL::URLWithString(&text).expect("a link") }
        };
        NSArray::from_retained_slice(&of.iter().map(url).collect::<Vec<_>>())
    }

    /// What the question on the window says, and its buttons.
    pub fn question(window: &Window) -> Option<(Vec<String>, Vec<String>)> {
        let inside = inside(window)?;
        let texts = inside.iter().filter_map(|view| view.downcast_ref::<NSTextField>());
        let texts = texts.map(|text| text.stringValue().to_string()).filter(|text| !text.is_empty());
        let buttons = inside.iter().filter_map(|view| view.downcast_ref::<NSButton>());
        Some((texts.collect(), buttons.map(|button| button.title().to_string()).collect()))
    }

    /// Writes into the question's field.
    pub fn write(window: &Window, text: &str) -> bool {
        let Some(inside) = inside(window) else { return false };
        let field = inside.iter().filter_map(|view| view.downcast_ref::<NSTextField>()).find(|field| field.isEditable());
        field.inspect(|field| field.setStringValue(&NSString::from_str(text))).is_some()
    }

    pub fn press(window: &Window, title: &str) -> bool {
        let Some(inside) = inside(window) else { return false };
        let buttons = inside.iter().filter_map(|view| view.downcast_ref::<NSButton>());
        let button = buttons.into_iter().find(|button| button.title().to_string() == title);
        // SAFETY: a button may be clicked by nobody in particular.
        button.inspect(|button| unsafe { button.performClick(None) }).is_some()
    }

    /// Takes back the panel for files, as somebody who presses Esc.
    pub fn cancel_panel(window: &Window) -> bool {
        let panel = ns(window).attachedSheet().and_then(|sheet| sheet.downcast::<NSSavePanel>().ok());
        // SAFETY: as above.
        panel.inspect(|panel| unsafe { panel.cancel(None) }).is_some()
    }

    /// Everything in the question on the window.
    fn inside(window: &Window) -> Option<Vec<Retained<NSView>>> {
        Some(all_in(&*ns(window).attachedSheet()?.contentView()?))
    }

    fn all_in(view: &NSView) -> Vec<Retained<NSView>> {
        view.subviews().iter().flat_map(|view| all_in(&view).into_iter().chain([view])).collect()
    }
}
