//! The menu bar at the top of the screen, and the tray: the picture beside the clock, with a menu behind it.

use super::pictures;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, NSObject, NSObjectProtocol, Sel};
use objc2::{DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send, sel};
use objc2_app_kit::{
    NSApplication, NSControlStateValueOn, NSEventModifierFlags, NSImage, NSMenu, NSMenuItem, NSSquareStatusItemLength,
    NSStatusBar, NSStatusItem,
};
use objc2_foundation::NSString;
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use zekktris_desktop::app::Key;
use zekktris_desktop::bridge::{Icons, Png};
use zekktris_desktop::menu::{self, Choice, Entry};

/// Who is told what somebody chooses.
type Tell = Rc<dyn Fn(Choice)>;

define_class!(
    /// AppKit wants an object that hears of a click. Each entry keeps its own.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = (Choice, Tell)]
    struct Click;

    // SAFETY: NSObjectProtocol asks for nothing more.
    unsafe impl NSObjectProtocol for Click {}

    impl Click {
        #[unsafe(method(chosen:))]
        fn chosen(&self, _: Option<&AnyObject>) {
            let (choice, tell) = self.ivars();
            tell(*choice);
        }
    }
);

/// An entry of ours. `key`: pressed together with Cmd. A capital letter means Shift as well.
fn own(title: &str, key: &str, choice: Choice, tell: &Tell, mtm: MainThreadMarker) -> Retained<NSMenuItem> {
    let click = Click::alloc(mtm).set_ivars((choice, tell.clone()));
    // SAFETY: NSObject's init.
    let click: Retained<Click> = unsafe { msg_send![super(click), init] };
    let entry = known(title, key, sel!(chosen:), mtm);
    // SAFETY: `click` has this method. An entry only points to its target, so it also keeps it as what it stands for.
    unsafe {
        entry.setTarget(Some(&click));
        entry.setRepresentedObject(Some(&click));
    }
    entry
}

/// An entry with a meaning of macOS's own. Whoever has the keyboard does it: the page, a field, the window, the program.
/// It is grey where nobody can.
fn known(title: &str, key: &str, action: Sel, mtm: MainThreadMarker) -> Retained<NSMenuItem> {
    let (title, key) = (NSString::from_str(title), NSString::from_str(key));
    // SAFETY: an action takes the entry, as each of these does.
    unsafe { NSMenuItem::initWithTitle_action_keyEquivalent(NSMenuItem::alloc(mtm), &title, Some(action), &key) }
}

/// The same with other keys than Cmd alone.
fn with(keys: NSEventModifierFlags, entry: Retained<NSMenuItem>) -> Retained<NSMenuItem> {
    entry.setKeyEquivalentModifierMask(NSEventModifierFlags::Command | keys);
    entry
}

/// Nobody sees it, but its key works.
fn hidden(entry: Retained<NSMenuItem>) -> Retained<NSMenuItem> {
    entry.setHidden(true);
    entry.setAllowsKeyEquivalentWhenHidden(true);
    entry
}

fn filled(title: &str, entries: impl IntoIterator<Item = Retained<NSMenuItem>>, mtm: MainThreadMarker) -> Retained<NSMenu> {
    let menu = NSMenu::initWithTitle(NSMenu::alloc(mtm), &NSString::from_str(title));
    entries.into_iter().for_each(|entry| menu.addItem(&entry));
    menu
}

/// Without this bar even the keys for copying and quitting do nothing.
pub fn menu_bar(tell: impl Fn(Choice) + 'static) {
    let mtm = MainThreadMarker::new().expect("the program begins here");
    let tell: Tell = Rc::new(tell);
    let own = |title, key, choice| own(title, key, choice, &tell, mtm);
    let known = |title, key, action| known(title, key, action, mtm);
    let line = || NSMenuItem::separatorItem(mtm);
    let (option, shift, control) = (NSEventModifierFlags::Option, NSEventModifierFlags::Shift, NSEventModifierFlags::Control);

    let program = [
        known("About Zekktris", "", sel!(orderFrontStandardAboutPanel:)),
        own("Check for Updates…", "", Choice::Update),
        line(),
        own("Change Server…", "", Choice::Servers),
        line(),
        known("Hide Zekktris", "h", sel!(hide:)),
        with(option, known("Hide Others", "h", sel!(hideOtherApplications:))),
        known("Show All", "", sel!(unhideAllApplications:)),
        line(),
        known("Quit Zekktris", "q", sel!(terminate:)),
    ];
    let edit = [
        known("Undo", "z", sel!(undo:)),
        known("Redo", "Z", sel!(redo:)),
        line(),
        known("Cut", "x", sel!(cut:)),
        known("Copy", "c", sel!(copy:)),
        known("Paste", "v", sel!(paste:)),
        with(option | shift, known("Paste and Match Style", "v", sel!(pasteAsPlainText:))),
        known("Select All", "a", sel!(selectAll:)),
    ];
    let view = [
        own("Reload", "r", Choice::Key(Key::Reload)),
        line(),
        own("Actual Size", "0", Choice::Key(Key::Normal)),
        own("Zoom In", "+", Choice::Key(Key::Larger)),
        // The same key without Shift.
        hidden(own("Zoom In", "=", Choice::Key(Key::Larger))),
        own("Zoom Out", "-", Choice::Key(Key::Smaller)),
        line(),
        with(control, known("Enter Full Screen", "f", sel!(toggleFullScreen:))),
    ];
    let window = [
        known("Minimize", "m", sel!(performMiniaturize:)),
        known("Zoom", "", sel!(performZoom:)),
        known("Close", "w", sel!(performClose:)),
        line(),
        // The way back after "Close".
        own("Open Zekktris", "", Choice::Open),
        known("Bring All to Front", "", sel!(arrangeInFront:)),
    ];

    let app = NSApplication::sharedApplication(mtm);
    let windows = filled("Window", window, mtm);
    let menus = [filled("Zekktris", program, mtm), filled("Edit", edit, mtm), filled("View", view, mtm), windows.clone()];
    let bar = filled("", menus.iter().map(|menu| {
        let entry = NSMenuItem::new(mtm);
        entry.setSubmenu(Some(menu));
        entry
    }), mtm);
    app.setMainMenu(Some(&bar));
    // macOS adds the open windows to this one.
    app.setWindowsMenu(Some(&windows));
}

pub struct Tray {
    tell: Tell,
    /// Not in a test: nobody at this Mac wants it to come and go beside their clock.
    item: Option<Retained<NSStatusItem>>,
    menu: RefCell<Retained<NSMenu>>,
    /// The icon in the theme's colours, once the website has drawn it. The large one: a screen of today has more dots
    /// than the small one beside the clock.
    icon: RefCell<Option<Png>>,
    unread: Cell<u32>,
}

impl Tray {
    pub fn new(tell: impl Fn(Choice) + 'static) -> Tray {
        let mtm = MainThreadMarker::new().expect("the program begins here");
        let item = (!cfg!(feature = "stand-in")).then(|| NSStatusBar::systemStatusBar().statusItemWithLength(NSSquareStatusItemLength));
        let menu = RefCell::new(NSMenu::new(mtm));
        let tray = Tray { tell: Rc::new(tell), item, menu, icon: RefCell::default(), unread: Cell::default() };
        tray.draw();
        tray
    }

    /// A click on the picture opens the menu, as with every other one beside the clock.
    pub fn fill(&self, entries: &[Entry]) {
        let mtm = MainThreadMarker::new().expect("the main thread");
        let menu = filled("", entries.iter().map(|entry| match entry {
            Entry::Line => NSMenuItem::separatorItem(mtm),
            Entry::Item { label, choice, ticked } => {
                let entry = own(label, "", *choice, &self.tell, mtm);
                if *ticked == Some(true) {
                    entry.setState(NSControlStateValueOn);
                }
                entry
            }
        }), mtm);
        if let Some(item) = &self.item {
            item.setMenu(Some(&menu));
        }
        self.menu.replace(menu);
    }

    pub fn show_icons(&self, icons: &Icons) {
        self.icon.replace(icons.window.clone());
        self.draw();
    }

    /// The number is in the Dock. Here is only room for a dot.
    pub fn show_unread(&self, unread: u32) {
        self.unread.set(unread);
        self.draw();
    }

    fn draw(&self) {
        let button = self.item.as_ref().and_then(|item| item.button(MainThreadMarker::new()?));
        if let Some(button) = button {
            let (picture, tip) = (self.picture(), NSString::from_str(&menu::tip(self.unread.get())));
            // For whoever has the screen read out.
            picture.setAccessibilityDescription(Some(&tip));
            button.setImage(Some(&picture));
            button.setToolTip(Some(&tip));
        }
    }

    fn picture(&self) -> Retained<NSImage> {
        pictures::tray(self.icon.borrow().as_ref(), self.unread.get() > 0)
    }
}

/// What a test sees of the menus, and the hand that chooses in them.
#[cfg(feature = "stand-in")]
pub mod stand_in {
    use super::*;
    use objc2::Message;

    impl Tray {
        pub fn drawn(&self) -> Option<Vec<u8>> {
            pictures::png(&self.picture(), 4.0)
        }

        pub fn lines(&self) -> Vec<String> {
            lines(&self.menu.borrow())
        }

        /// What can be seen of the menu bar, menu by menu. macOS adds entries of its own.
        pub fn bar(&self) -> Vec<Vec<String>> {
            let bar = NSApplication::sharedApplication(self.menu.borrow().mtm()).mainMenu();
            let menus = bar.map(|bar| bar.itemArray()).into_iter().flat_map(|all| all.to_vec());
            menus.filter_map(|entry| entry.submenu()).map(|menu| lines(&menu)).collect()
        }

        /// Somebody chooses an entry of the tray, or else of the menu bar. `false`: there is none, or it is grey. It
        /// happens a moment later, as a click does, and not in the middle of something else.
        pub fn choose(&self, title: &str) -> bool {
            self.find(title, |menu, at| {
                let menu = menu.retain();
                super::super::stand_in::later(move || menu.performActionForItemAtIndex(at));
            })
        }

        pub fn can_choose(&self, title: &str) -> bool {
            self.find(title, |_, _| ())
        }

        fn find(&self, title: &str, then: impl Fn(&NSMenu, isize)) -> bool {
            let bar = NSApplication::sharedApplication(self.menu.borrow().mtm()).mainMenu();
            let tray = self.menu.borrow().clone();
            [Some(tray), bar].into_iter().flatten().any(|menu| find(&menu, title, &then))
        }
    }

    /// The labels, with a tick in front of what is switched on.
    fn lines(menu: &NSMenu) -> Vec<String> {
        menu.update();
        let line = |entry: &NSMenuItem| {
            let tick = if entry.state() == NSControlStateValueOn { "✓ " } else { "" };
            if entry.isSeparatorItem() { "-".to_owned() } else { format!("{tick}{}", entry.title()) }
        };
        menu.itemArray().iter().filter(|entry| !entry.isHidden() && !entry.isAlternate()).map(|entry| line(&entry)).collect()
    }

    fn find(menu: &NSMenu, title: &str, then: &impl Fn(&NSMenu, isize)) -> bool {
        menu.update();
        menu.itemArray().iter().enumerate().any(|(at, entry)| match entry.submenu() {
            Some(below) => find(&below, title, then),
            None => {
                let it = entry.title().to_string() == title && entry.isEnabled();
                if it {
                    then(menu, at as isize);
                }
                it
            }
        })
    }
}
