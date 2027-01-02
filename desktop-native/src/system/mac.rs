//! macOS. Everything here belongs to the main thread, except `get`.

use super::split;
use block2::RcBlock;
use objc2::rc::Retained;
use objc2::{ClassType, MainThreadMarker, MainThreadOnly, msg_send};
use objc2_app_kit::{
    NSAlert, NSAlertFirstButtonReturn, NSModalResponse, NSModalResponseOK, NSOpenPanel, NSSavePanel, NSTextField,
    NSWindow, NSWorkspace,
};
use objc2_foundation::{
    NSActivityOptions, NSArray, NSBundle, NSData, NSError, NSFileManager, NSHTTPURLResponse, NSPoint, NSProcessInfo, NSRect,
    NSSearchPathDirectory, NSSearchPathDomainMask, NSSize, NSString, NSURL, NSURLErrorDomain, NSURLResponse,
    NSURLSession, NSURLSessionConfiguration,
};
use std::{cell::Cell, env, fs, io, mem, path::Path, path::PathBuf, process::Command, sync::mpsc};
use tao::dpi::{LogicalPosition, LogicalSize};
use tao::event_loop::EventLoop;
use tao::monitor::MonitorHandle;
use tao::platform::macos::{EventLoopExtMacOS, WindowExtMacOS};
use tao::window::Window;
use zekktris_desktop::app::Start;
use zekktris_desktop::config::{Point, Screen, Size};
pub use zekktris_desktop::once::Socket as Door;
use zekktris_desktop::server::{NoReply, Reply};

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

pub fn version() -> isize {
    NSProcessInfo::processInfo().operatingSystemVersion().majorVersion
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

/// Starts the program once more. The new one waits until this one is gone (`once.rs`). macOS starts it, not this
/// program: what a program starts itself counts as a part of it, also for the microphone and the camera.
pub fn start_again() -> io::Result<()> {
    if cfg!(feature = "stand-in") {
        return Ok(());
    }
    let bundle = NSBundle::mainBundle().bundlePath().to_string();
    let mut start = if Path::new(&bundle).extension().is_some_and(|e| e == "app") {
        let mut open = Command::new("/usr/bin/open");
        open.args(["-n", &bundle, "--args", crate::AGAIN]);
        open
    } else {
        let mut plain = Command::new(env::current_exe()?);
        plain.arg(crate::AGAIN);
        plain
    };
    start.spawn().map(drop)
}

/// Every Mac has one, so this is a fault of ours.
pub fn no_web_view<T>(error: wry::Error) -> T {
    panic!("there is no web view: {error}")
}

// ── The window ──

/// Before the event loop runs. A start at login doesn't take the keyboard away from anybody.
pub fn prepare<T>(events: &mut EventLoop<T>, start: &Start) {
    stay_quick();
    events.set_activate_ignoring_other_apps(!start.hidden);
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

/// The icon stands in the Dock, and not on a window.
pub fn dress(_: &Window) {}

/// Brings a window that is shown to the front, and the keyboard to it.
pub fn come_forward(window: &Window) {
    if !cfg!(feature = "stand-in") {
        window.set_focus();
    }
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
pub fn put_in_the_middle(window: &Window) {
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

fn ns(window: &Window) -> Retained<NSWindow> {
    // SAFETY: tao gives the address of its own NSWindow, which lives at least as long as `window`.
    unsafe { Retained::retain(window.ns_window().cast::<NSWindow>()) }.expect("a window has an NSWindow")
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
}

/// "Save as". `None`: they changed their mind.
pub fn save_as(window: &NSWindow, name: &str, done: impl FnOnce(Option<PathBuf>) + 'static) {
    #[cfg(feature = "stand-in")]
    if let Some(place) = crate::stand_in::next_place() {
        return done(place);
    }
    // SAFETY: as for openPanel.
    let panel: Option<Retained<NSSavePanel>> = unsafe { msg_send![NSSavePanel::class(), savePanel] };
    let Some(panel) = panel else { return done(None) };
    #[cfg(feature = "stand-in")]
    stand_in::unseen(&panel);
    panel.setNameFieldStringValue(&NSString::from_str(name));
    panel.setCanCreateDirectories(true);
    panel.setExtensionHidden(false);
    let chosen = panel.clone();
    let done = once(move |answer| {
        let url = (answer == NSModalResponseOK).then(|| chosen.URL()).flatten();
        done(url.and_then(|url| url.path()).map(|path| PathBuf::from(path.to_string())));
    });
    panel.beginSheetModalForWindow_completionHandler(window, &RcBlock::new(done));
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
        let _ = send.send(reply(data, response).ok_or_else(|| error.map_or(NoReply::Unreachable, no_reply)));
    });
    // SAFETY: the block takes the three things this method gives it. It may run on any thread: all it holds is the
    // channel, which may move between threads.
    let task = unsafe { session.dataTaskWithURL_completionHandler(&url, &done) };
    task.resume();
    session.finishTasksAndInvalidate();
    answer.recv().unwrap_or(Err(NoReply::Unreachable))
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
    use objc2::{ffi, sel};
    use objc2_app_kit::{NSApplication, NSButton, NSEvent, NSEventModifierFlags, NSEventType, NSView};
    use objc2_foundation::{NSNotificationCenter, NSOperationQueue};
    use tao::platform::macos::ActivationPolicy;

    /// No icon in the Dock, and no keyboard.
    pub fn stay_aside<T>(events: &mut EventLoop<T>) {
        events.set_activation_policy(ActivationPolicy::Accessory);
        events.set_activate_ignoring_other_apps(false);
    }

    /// Nearly invisible, and no click hits it. Not quite: what nobody can see, WebKit doesn't draw.
    pub fn unseen(window: &NSWindow) {
        window.setAlphaValue(0.02);
        window.setIgnoresMouseEvents(true);
    }

    /// Makes the window believe it is the one in front. WebKit asks it, and a page that isn't in front gets neither
    /// microphone nor screen.
    pub fn believe_in_front(window: &Window) {
        extern "C" fn yes(_: &AnyObject, _: Sel) -> Bool {
            Bool::YES
        }
        unseen(&ns(window));
        // SAFETY: these methods take nothing and give a yes or no, like `yes`. The class is tao's own.
        unsafe {
            let class: *const AnyClass = msg_send![&*ns(window), class];
            for which in [sel!(isKeyWindow), sel!(isMainWindow), sel!(hasKeyAppearance)] {
                let yes = mem::transmute::<extern "C" fn(&AnyObject, Sel) -> Bool, objc2::runtime::Imp>(yes);
                ffi::class_replaceMethod(class.cast_mut(), which, yes, c"B@:".as_ptr());
            }
        }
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

    /// A link, the way macOS hands it over: to the delegate, and not in the middle of something else.
    pub fn link(link: &str) {
        let urls = urls(&[PathBuf::from(link)]);
        let hand_over = RcBlock::new(move || {
            let app = NSApplication::sharedApplication(MainThreadMarker::new().expect("the main queue"));
            // SAFETY: the delegate is tao's and has this method, with these two things.
            let _: () = unsafe { msg_send![&*app.delegate().expect("tao's"), application: &*app, openURLs: &*urls] };
        });
        // SAFETY: made and run on the main thread, so nothing in it changes threads.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&hand_over) };
    }

    /// A real click into the page, `x` and `y` from its upper left corner.
    pub fn click(window: &Window, x: f64, y: f64) {
        let window = ns(window);
        let height = window.contentRectForFrameRect(window.frame()).size.height;
        let at = NSPoint::new(x, height - y);
        // Straight to the view: a window that isn't in front would keep the first click for itself.
        let Some(view) = window.contentView().and_then(|inside| inside.hitTest(at)) else { return };
        for (kind, pressure) in [(NSEventType::LeftMouseDown, 1.0), (NSEventType::LeftMouseUp, 0.0)] {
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
            if kind == NSEventType::LeftMouseDown { view.mouseDown(&event) } else { view.mouseUp(&event) }
        }
    }

    /// Somebody types one letter.
    pub fn key(window: &Window, letter: &str) {
        let window = ns(window);
        let letter = NSString::from_str(letter);
        for kind in [NSEventType::KeyDown, NSEventType::KeyUp] {
            let event = NSEvent::keyEventWithType_location_modifierFlags_timestamp_windowNumber_context_characters_charactersIgnoringModifiers_isARepeat_keyCode(
                kind,
                NSPoint::new(0.0, 0.0),
                NSEventModifierFlags::empty(),
                NSProcessInfo::processInfo().systemUptime(),
                window.windowNumber(),
                None,
                &letter,
                &letter,
                false,
                0,
            );
            window.sendEvent(&event.expect("a key"));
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
