//! For tests only: a clipboard of their own. Whatever a test copies, whoever sits at this Mac keeps what they have copied,
//! and a test never reads it.

use objc2::rc::Retained;
use objc2::runtime::{AnyClass, Imp, Sel};
use objc2::{ClassType, sel};
use objc2_app_kit::{NSPasteboard, NSPasteboardNameGeneral, NSPasteboardTypePNG};
use objc2_foundation::{NSData, NSString};
use std::{mem, sync::OnceLock};

/// How macOS finds a clipboard by its name.
type Find = unsafe extern "C" fn(&AnyClass, Sel, &NSString) -> *const NSPasteboard;
type General = unsafe extern "C" fn(&AnyClass, Sel) -> *const NSPasteboard;
static FIND: OnceLock<Find> = OnceLock::new();

/// Two apps that are tested at once have different ids.
fn own() -> Retained<NSString> {
    NSString::from_str(&format!("{}.clipboard", super::id()))
}

unsafe extern "C" fn find(class: &AnyClass, method: Sel, name: &NSString) -> *const NSPasteboard {
    let real = FIND.get().expect("it is set before anybody can ask");
    // SAFETY: the name is always there, and macOS's own method gets what it was called with. Only one name is another one.
    unsafe {
        if name.isEqualToString(NSPasteboardNameGeneral) { real(class, method, &own()) } else { real(class, method, name) }
    }
}

unsafe extern "C" fn general(class: &AnyClass, _: Sel) -> *const NSPasteboard {
    // SAFETY: as macOS would be called.
    unsafe { find(class, sel!(pasteboardWithName:), &own()) }
}

/// From here on nobody in this program finds the real one. WebKit looks for it in here too, not in the page's process.
pub fn keep_apart() {
    let method = |name| NSPasteboard::class().class_method(name).expect("AppKit has it");
    let by_its_name = method(sel!(pasteboardWithName:));
    // SAFETY: the types say what the methods take and give, and the new functions do the same.
    unsafe {
        FIND.get_or_init(|| mem::transmute::<Imp, Find>(by_its_name.implementation()));
        by_its_name.set_implementation(mem::transmute::<Find, Imp>(find));
        method(sel!(generalPasteboard)).set_implementation(mem::transmute::<General, Imp>(general));
    }
    empty();
}

/// The clipboard, as everybody in here finds it, with nothing on it. Better no test than one that takes the real one.
fn empty() -> Retained<NSPasteboard> {
    // SAFETY: a name that is always there.
    let by_name = NSPasteboard::pasteboardWithName(unsafe { NSPasteboardNameGeneral });
    let clipboard = NSPasteboard::generalPasteboard();
    assert!([&by_name, &clipboard].iter().all(|it| it.name().isEqualToString(&own())), "this is the real clipboard");
    clipboard.clearContents();
    clipboard
}

/// Somebody has copied a picture somewhere else.
pub fn copied(png: Vec<u8>) {
    // SAFETY: a name that is always there.
    empty().setData_forType(Some(&NSData::from_vec(png)), unsafe { NSPasteboardTypePNG });
}
