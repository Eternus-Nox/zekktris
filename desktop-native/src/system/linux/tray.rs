//! The icon beside the clock, and its menu. The desktop draws both. Some have no place for them, plain GNOME for one: then
//! there is none, and starting Zekktris once more brings its window.

use super::pictures::{BUILT_IN, Picture};
use super::{id, word};
use ksni::blocking::{Handle, TrayMethods};
use ksni::menu::{CheckmarkItem, MenuItem, StandardItem};
use ksni::{Category, Icon, ToolTip};
use std::cell::RefCell;
use zekktris_desktop::bridge::Icons;
use zekktris_desktop::log;
use zekktris_desktop::menu::{self, Choice, Entry};

/// Each desktop takes the size that fits, and a sharp screen twice as many dots.
const SIZES: [usize; 6] = [16, 22, 24, 32, 48, 64];

pub struct Tray {
    there: Option<Handle<Item>>,
    /// The icon without a dot, as large as it came.
    picture: RefCell<Option<Picture>>,
}

/// What the desktop asks for. It lives on a thread of its own.
struct Item {
    tell: Box<dyn Fn(Choice) + Send>,
    entries: Vec<Entry>,
    unread: u32,
    icons: Vec<Icon>,
}

impl Tray {
    /// What somebody chooses goes to `tell`.
    pub fn new(tell: impl Fn(Choice) + Send + 'static) -> Tray {
        let picture = Picture::of(BUILT_IN);
        let item = Item { tell: Box::new(tell), entries: vec![], unread: 0, icons: drawn(picture.as_ref(), 0) };
        // The place for it may come later, as in the first seconds after the login.
        let there = item.assume_sni_available(true).spawn();
        let there = there.inspect_err(|why| log::add(&format!("there is no icon beside the clock: {why}"))).ok();
        Tray { there, picture: RefCell::new(picture) }
    }

    fn change(&self, how: impl FnOnce(&mut Item)) {
        if let Some(there) = &self.there {
            there.update(how);
        }
    }

    pub fn fill(&self, entries: &[Entry]) {
        self.change(|item| item.entries = entries.to_vec());
    }

    /// The website's icon in the colours of its theme, as in the Electron app.
    pub fn show_icons(&self, icons: &Icons) {
        // The larger one of the two: it is drawn smaller here in every size.
        if let Some(picture) = icons.window.as_ref().or(icons.tray.as_ref()).and_then(|png| Picture::of(&png.0)) {
            self.change(|item| item.icons = drawn(Some(&picture), item.unread));
            self.picture.replace(Some(picture));
        }
    }

    pub fn show_unread(&self, count: u32) {
        self.change(|item| {
            if (item.unread > 0) != (count > 0) {
                item.icons = drawn(self.picture.borrow().as_ref(), count);
            }
            item.unread = count;
        });
    }
}

/// It is gone before the program is.
impl Drop for Tray {
    fn drop(&mut self) {
        if let Some(there) = &self.there {
            there.shutdown().wait();
        }
    }
}

fn drawn(picture: Option<&Picture>, unread: u32) -> Vec<Icon> {
    let Some(picture) = picture else { return vec![] };
    SIZES
        .map(|wide| {
            let small = picture.scaled(wide);
            let Picture { dots, .. } = if unread > 0 { small.with_dot() } else { small };
            // The desktop wants to know first how much of a dot can be seen.
            let data = dots.chunks_exact(4).flat_map(|dot| [dot[3], dot[0], dot[1], dot[2]]).collect();
            Icon { width: wide as i32, height: wide as i32, data }
        })
        .into()
}

impl ksni::Tray for Item {
    fn id(&self) -> String {
        id()
    }

    fn category(&self) -> Category {
        Category::Communications
    }

    fn title(&self) -> String {
        crate::NAME.to_owned()
    }

    fn icon_pixmap(&self) -> Vec<Icon> {
        self.icons.clone()
    }

    fn tool_tip(&self) -> ToolTip {
        ToolTip { title: menu::tip(self.unread), ..Default::default() }
    }

    /// Somebody has clicked the icon. Where a click opens the menu, a second one does this, or the middle button.
    fn activate(&mut self, _x: i32, _y: i32) {
        self.chosen(Choice::Open);
    }

    fn secondary_activate(&mut self, _x: i32, _y: i32) {
        self.chosen(Choice::Open);
    }

    fn menu(&self) -> Vec<MenuItem<Self>> {
        self.entries.iter().map(in_the_menu).collect()
    }
}

impl Item {
    fn chosen(&self, choice: Choice) {
        if let Some(word) = ksni::current_xdg_activation_token() {
            word::given(&word);
        }
        (self.tell)(choice);
    }
}

fn in_the_menu(entry: &Entry) -> MenuItem<Item> {
    let Entry::Item { label, choice, ticked } = entry else { return MenuItem::Separator };
    // One alone would be taken away, and the letter after it underlined.
    let (label, choice) = (label.replace('_', "__"), *choice);
    let chosen = Box::new(move |item: &mut Item| item.chosen(choice));
    match *ticked {
        Some(checked) => CheckmarkItem { label, checked, activate: chosen, ..Default::default() }.into(),
        None => StandardItem { label, activate: chosen, ..Default::default() }.into(),
    }
}

/// What a test looks at and chooses. That the real icon is there and can be clicked, another one tries.
#[cfg(feature = "stand-in")]
impl Tray {
    /// "✓ " before what is ticked, "-" for a line.
    pub fn lines(&self) -> Vec<String> {
        let line = |entry: &Entry| match entry {
            Entry::Line => "-".to_owned(),
            Entry::Item { label, ticked: Some(true), .. } => format!("✓ {label}"),
            Entry::Item { label, .. } => label.clone(),
        };
        self.there.as_ref().and_then(|there| there.update(|item| item.entries.iter().map(line).collect())).unwrap_or_default()
    }

    pub fn choose(&self, title: &str) -> bool {
        let choose = |item: &mut Item| {
            let chosen = item.entries.iter().find_map(|entry| match entry {
                Entry::Item { label, choice, .. } if label == title => Some(*choice),
                _ => None,
            });
            chosen.map(|choice| (item.tell)(choice)).is_some()
        };
        self.there.as_ref().and_then(|there| there.update(choose)).unwrap_or(false)
    }
}
