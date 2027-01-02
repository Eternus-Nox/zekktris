//! What the whole computer does: whether somebody uses it, whether its screen can be seen, and staying awake in a call.

use objc2::rc::Retained;
use objc2::runtime::{AnyObject, NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{AnyThread, DefinedClass, define_class, msg_send, sel};
use objc2_app_kit::NSWorkspace;
use objc2_foundation::{
    NSActivityOptions, NSDictionary, NSDistributedNotificationCenter, NSNotification, NSNotificationSuspensionBehavior, NSNumber,
    NSProcessInfo, NSString,
};
use std::{cell::RefCell, mem};
use zekktris_desktop::app::Computer;
use zekktris_desktop::idle::Sample;

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGEventSourceSecondsSinceLastEventType(source: i32, kind: u32) -> f64;
    fn CGSessionCopyCurrentDictionary() -> *mut NSDictionary<NSString, AnyObject>;
}

/// Everybody who is signed in, and any kind of event.
const SESSION: i32 = 0;
const ANY: u32 = u32::MAX;

/// A look at the computer. `None`: nobody is signed in at its screen.
pub fn read() -> Option<Sample> {
    if cfg!(feature = "stand-in") {
        return Some(Sample { untouched: 0, locked: false });
    }
    // SAFETY: takes two numbers and gives one. The other one gives a dictionary that is ours to keep, or null.
    let (untouched, session) = unsafe {
        (CGEventSourceSecondsSinceLastEventType(SESSION, ANY), Retained::from_raw(CGSessionCopyCurrentDictionary())?)
    };
    let locked = session.objectForKey(&NSString::from_str("CGSSessionScreenIsLocked"));
    let locked = locked.and_then(|is| is.downcast::<NSNumber>().ok()).is_some_and(|is| is.boolValue());
    Some(Sample { untouched: untouched as u64, locked })
}

define_class!(
    /// Hears of it at once. A look from time to time would find most of it, only later.
    #[unsafe(super(NSObject))]
    #[ivars = Box<dyn Fn(Computer)>]
    struct Ear;

    // SAFETY: NSObjectProtocol asks for nothing more.
    unsafe impl NSObjectProtocol for Ear {}

    impl Ear {
        #[unsafe(method(locked:))]
        fn locked(&self, _: &NSNotification) {
            (self.ivars())(Computer::Locked);
        }

        #[unsafe(method(unlocked:))]
        fn unlocked(&self, _: &NSNotification) {
            (self.ivars())(Computer::Unlocked(read()));
        }

        #[unsafe(method(asleep:))]
        fn asleep(&self, _: &NSNotification) {
            (self.ivars())(Computer::Asleep);
        }

        #[unsafe(method(awake:))]
        fn awake(&self, _: &NSNotification) {
            (self.ivars())(Computer::Awake(read()));
        }
    }
);

pub fn watch(tell: impl Fn(Computer) + 'static) {
    if cfg!(feature = "stand-in") {
        return;
    }
    // SAFETY: NSObject's init.
    let ear: Retained<Ear> = unsafe { msg_send![super(Ear::alloc().set_ivars(Box::new(tell))), init] };

    // Said by the computer itself, and by its screens.
    let workspace = NSWorkspace::sharedWorkspace().notificationCenter();
    for (name, method) in [
        ("NSWorkspaceWillSleepNotification", sel!(asleep:)),
        ("NSWorkspaceDidWakeNotification", sel!(awake:)),
        ("NSWorkspaceScreensDidSleepNotification", sel!(asleep:)),
        ("NSWorkspaceScreensDidWakeNotification", sel!(awake:)),
    ] {
        // SAFETY: `ear` has this method, and it takes a notification.
        unsafe { workspace.addObserver_selector_name_object(&ear, method, Some(&NSString::from_str(name)), None) };
    }

    // Said by the lock screen and the screen saver to every program.
    let everywhere = NSDistributedNotificationCenter::defaultCenter();
    // Otherwise macOS keeps the news until the program is in front.
    let at_once = NSNotificationSuspensionBehavior::DeliverImmediately;
    for (name, method) in [
        ("com.apple.screenIsLocked", sel!(locked:)),
        ("com.apple.screenIsUnlocked", sel!(unlocked:)),
        ("com.apple.screensaver.didstart", sel!(asleep:)),
        // The lock screen may come after it.
        ("com.apple.screensaver.didstop", sel!(awake:)),
    ] {
        let name = NSString::from_str(name);
        // SAFETY: as above.
        unsafe { everywhere.addObserver_selector_name_object_suspensionBehavior(&ear, method, Some(&name), None, at_once) };
    }
    // Nobody else keeps it, and it listens for as long as the program runs.
    mem::forget(ear);
}

/// In a call the computer doesn't fall asleep by itself. Its screen may go dark: the website keeps that on while
/// somebody looks at the call.
pub fn stay_awake(stays: bool) {
    thread_local! {
        static AWAKE: RefCell<Option<Retained<ProtocolObject<dyn NSObjectProtocol>>>> = const { RefCell::new(None) };
    }
    let process = NSProcessInfo::processInfo();
    if let Some(before) = AWAKE.take() {
        // SAFETY: it came from the same object, and ends only once.
        unsafe { process.endActivity(&before) };
    }
    if stays {
        let why = NSString::from_str("A call is on");
        AWAKE.set(Some(process.beginActivityWithOptions_reason(NSActivityOptions::IdleSystemSleepDisabled, &why)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn the_computer_can_be_read() {
        // On GitHub's computers nobody is signed in at the screen.
        if let Some(Sample { untouched, .. }) = read() {
            assert!(untouched < 10 * 365 * 24 * 3600, "{untouched}");
        }
    }

    /// Only what stays in this program. The lock screen's own words would reach every other one on this Mac.
    #[test]
    fn sleep_and_waking_are_heard() {
        let (tell, told) = mpsc::channel();
        watch(move |what| tell.send(what).unwrap());
        let say = |name: &str| {
            let workspace = NSWorkspace::sharedWorkspace().notificationCenter();
            // SAFETY: nobody looks for more than the name.
            unsafe { workspace.postNotificationName_object(&NSString::from_str(name), None) };
            told.try_recv().unwrap()
        };
        assert_eq!(say("NSWorkspaceWillSleepNotification"), Computer::Asleep);
        assert!(matches!(say("NSWorkspaceDidWakeNotification"), Computer::Awake(_)));
        assert_eq!(say("NSWorkspaceScreensDidSleepNotification"), Computer::Asleep);
        assert!(matches!(say("NSWorkspaceScreensDidWakeNotification"), Computer::Awake(_)));
    }
}
