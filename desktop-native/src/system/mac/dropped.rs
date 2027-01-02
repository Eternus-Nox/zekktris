//! For tests only: somebody drags files over the window and lets go. They lie on a pasteboard of their own, so the one
//! that whoever sits at this Mac is using stays as it is.

use objc2::rc::Retained;
use objc2::runtime::{AnyObject, NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send};
use objc2_app_kit::{NSPasteboard, NSPasteboardWriting, NSView};
use objc2_foundation::{NSArray, NSPoint, NSString, NSURL};
use std::cell::RefCell;

/// A copy is all that files from elsewhere allow.
const COPY: usize = 1;

define_class!(
    /// What is dragged, as far as WebKit and wry ask about it.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = (Retained<NSPasteboard>, isize, NSPoint)]
    struct Dragged;

    // SAFETY: NSObjectProtocol asks for nothing more.
    unsafe impl NSObjectProtocol for Dragged {}

    impl Dragged {
        #[unsafe(method_id(draggingPasteboard))]
        fn pasteboard(&self) -> Retained<NSPasteboard> {
            self.ivars().0.clone()
        }

        #[unsafe(method(draggingLocation))]
        fn at(&self) -> NSPoint {
            self.ivars().2
        }

        #[unsafe(method(draggingSourceOperationMask))]
        fn allows(&self) -> usize {
            COPY
        }

        #[unsafe(method_id(draggingSource))]
        fn from(&self) -> Option<Retained<AnyObject>> {
            None
        }

        #[unsafe(method(numberOfValidItemsForDrop))]
        fn count(&self) -> isize {
            self.ivars().1
        }

        #[unsafe(method(setNumberOfValidItemsForDrop:))]
        fn set_count(&self, _: isize) {}

        /// How the pictures of them lie under the mouse. Nobody sees any.
        #[unsafe(method(draggingFormation))]
        fn formation(&self) -> isize {
            0
        }

        #[unsafe(method(setDraggingFormation:))]
        fn set_formation(&self, _: isize) {}

        /// WebKit looks here for files that don't exist yet, like a picture out of Photos. These do.
        #[unsafe(method(enumerateDraggingItemsWithOptions:forView:classes:searchOptions:usingBlock:))]
        fn promised(&self, _: usize, _: Option<&NSView>, _: &AnyObject, _: &AnyObject, _: &AnyObject) {}
    }
);

thread_local! {
    static DRAGGED: RefCell<Option<Retained<Dragged>>> = const { RefCell::new(None) };
}

/// The mouse comes over the view with these files. Called again it moves on, and only then the page's answer counts.
/// `at`: from the window's lower left corner.
pub fn drag(view: &NSView, files: &NSArray<NSURL>, at: NSPoint) {
    DRAGGED.with_borrow_mut(|dragged| {
        // SAFETY: a view can be told of a thing that is dragged over it. Both methods take that thing and give a number.
        let _: usize = unsafe {
            match dragged {
                Some(dragged) => msg_send![view, draggingUpdated: &**dragged],
                None => msg_send![view, draggingEntered: &**dragged.insert(made_of(files, at, MainThreadMarker::from(view)))],
            }
        };
    });
}

/// The mouse lets go of them there.
pub fn let_go(view: &NSView) -> bool {
    let Some(dragged) = DRAGGED.take() else { return false };
    // SAFETY: the three steps of a drop, in their order.
    unsafe {
        let _: bool = msg_send![view, prepareForDragOperation: &*dragged];
        let taken: bool = msg_send![view, performDragOperation: &*dragged];
        let _: () = msg_send![view, concludeDragOperation: &*dragged];
        taken
    }
}

fn made_of(files: &NSArray<NSURL>, at: NSPoint, mtm: MainThreadMarker) -> Retained<Dragged> {
    let board = NSPasteboard::pasteboardWithName(&NSString::from_str(&format!("{}.dragged", super::id())));
    board.clearContents();
    let files: Vec<Retained<ProtocolObject<dyn NSPasteboardWriting>>> = files.iter().map(ProtocolObject::from_retained).collect();
    board.writeObjects(&NSArray::from_retained_slice(&files));
    let count = files.len() as isize;
    // SAFETY: NSObject's init.
    unsafe { msg_send![super(Dragged::alloc(mtm).set_ivars((board, count, at))), init] }
}
