//! One plain window without Chromium, for when that can't start. It is drawn by GTK 3, which every desktop has for other
//! programs, and which is loaded only here.

use std::cell::RefCell;
use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::{mem::transmute, process, ptr::null_mut};
use zekktris_desktop::config::{Colour, Theme};

type Thing = *mut c_void;
type Called = unsafe extern "C" fn(Thing, Thing) -> c_int;

/// Makes a `Gtk` with these functions of it. `Gtk::load` gives none if the computer has no such library.
macro_rules! from_gtk {
    ($(fn $name:ident($($kind:ty),*) $(-> $back:ty)?;)*) => {
        #[derive(Clone, Copy)]
        struct Gtk {
            $($name: unsafe extern "C" fn($($kind),*) $(-> $back)?,)*
        }

        impl Gtk {
            fn load() -> Option<Gtk> {
                // SAFETY: the library is the system's own, it stays for good, and each name has the kind that its
                // documentation gives.
                unsafe {
                    let library = libc::dlopen(c"libgtk-3.so.0".as_ptr(), libc::RTLD_NOW | libc::RTLD_GLOBAL);
                    if library.is_null() {
                        return None;
                    }
                    Some(Gtk {
                        $($name: {
                            let it = libc::dlsym(library, concat!(stringify!($name), "\0").as_ptr().cast());
                            if it.is_null() {
                                return None;
                            }
                            transmute::<Thing, unsafe extern "C" fn($($kind),*) $(-> $back)?>(it)
                        },)*
                    })
                }
            }
        }
    };
}

pub(super) use from_gtk;

from_gtk! {
    fn gtk_init_check(*mut c_int, *mut c_void) -> c_int;
    fn gtk_main();
    fn gtk_window_new(c_int) -> Thing;
    fn gtk_window_set_title(Thing, *const c_char);
    fn gtk_window_set_resizable(Thing, c_int);
    fn gtk_window_set_position(Thing, c_int);
    fn gtk_window_set_titlebar(Thing, Thing);
    fn gtk_header_bar_new() -> Thing;
    fn gtk_header_bar_pack_start(Thing, Thing);
    fn gtk_header_bar_pack_end(Thing, Thing);
    fn gtk_header_bar_set_custom_title(Thing, Thing);
    fn gtk_box_new(c_int, c_int) -> Thing;
    fn gtk_box_pack_start(Thing, Thing, c_int, c_int, u32);
    fn gtk_box_pack_end(Thing, Thing, c_int, c_int, u32);
    fn gtk_container_add(Thing, Thing);
    fn gtk_label_new(*const c_char) -> Thing;
    fn gtk_label_set_text(Thing, *const c_char);
    fn gtk_label_set_line_wrap(Thing, c_int);
    fn gtk_label_set_line_wrap_mode(Thing, c_int);
    fn gtk_label_set_max_width_chars(Thing, c_int);
    fn gtk_label_set_width_chars(Thing, c_int);
    fn gtk_label_set_xalign(Thing, f32);
    fn gtk_label_set_selectable(Thing, c_int);
    fn gtk_button_new_with_label(*const c_char) -> Thing;
    fn gtk_widget_set_name(Thing, *const c_char);
    fn gtk_widget_set_sensitive(Thing, c_int);
    fn gtk_widget_set_visible(Thing, c_int);
    fn gtk_widget_set_no_show_all(Thing, c_int);
    fn gtk_widget_grab_focus(Thing);
    fn gtk_widget_show_all(Thing);
    fn gtk_css_provider_new() -> Thing;
    fn gtk_css_provider_load_from_data(Thing, *const c_char, isize, *mut c_void) -> c_int;
    fn gtk_style_context_add_provider_for_screen(Thing, Thing, u32);
    fn gdk_screen_get_default() -> Thing;
    fn g_signal_connect_data(Thing, *const c_char, Called, Thing, Thing, c_int) -> u64;
    fn g_timeout_add(u32, unsafe extern "C" fn(Thing) -> c_int, Thing) -> u32;
}

/// What the window says at the moment.
#[derive(Debug, Clone, PartialEq)]
pub struct Says {
    pub heading: String,
    pub text: String,
    /// For a terminal. Somebody can take it along from here.
    pub line: Option<String>,
    /// The button besides "Quit".
    pub button: Option<Button>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Button {
    pub title: &'static str,
    /// It was pressed, and nobody can press it again until this is over.
    pub waits: bool,
}

/// What somebody has pressed, and then from time to time whether there is anything new to say.
pub trait Asks {
    fn pressed(&mut self) -> Says;
    fn look(&mut self) -> Option<Says>;
}

struct Window {
    gtk: Gtk,
    heading: Thing,
    text: Thing,
    line: Thing,
    button: Thing,
    asks: Box<dyn Asks>,
}

thread_local! {
    static WINDOW: RefCell<Option<Window>> = const { RefCell::new(None) };
}

/// Shows the window and never comes back: somebody quits in the end, or `asks` starts the program anew. Where there is no
/// GTK, or nobody is at the screen, this gives everything back.
pub fn show(theme: &Theme, first: &Says, asks: Box<dyn Asks>) {
    let Some(gtk) = Gtk::load() else { return };
    // SAFETY: what GTK's documentation asks for: everything happens on this thread, each thing is used for what it is, and
    // the texts are copied before the call is over. The window and all in it stay until the program ends.
    unsafe {
        if (gtk.gtk_init_check)(null_mut(), null_mut()) == 0 {
            return;
        }
        let style = (gtk.gtk_css_provider_new)();
        let css = text(&css(theme));
        (gtk.gtk_css_provider_load_from_data)(style, css.as_ptr(), -1, null_mut());
        const ABOVE_THE_THEME: u32 = 800;
        (gtk.gtk_style_context_add_provider_for_screen)((gtk.gdk_screen_get_default)(), style, ABOVE_THE_THEME);

        let window = (gtk.gtk_window_new)(0);
        (gtk.gtk_window_set_title)(window, c"Zekktris".as_ptr());
        (gtk.gtk_window_set_resizable)(window, 0);
        (gtk.gtk_window_set_position)(window, 1);
        (gtk.gtk_window_set_titlebar)(window, bar(&gtk));
        let all = named(&gtk, (gtk.gtk_box_new)(1, 10), c"all");
        (gtk.gtk_container_add)(window, all);
        let heading = put(&gtk, all, c"heading");
        let text = put(&gtk, all, c"text");
        let line = put(&gtk, all, c"line");
        (gtk.gtk_label_set_selectable)(line, 1);
        // Also in the middle of a word: a path has no spaces.
        (gtk.gtk_label_set_line_wrap_mode)(line, 2);
        (gtk.gtk_widget_set_no_show_all)(line, 1);
        let row = (gtk.gtk_box_new)(0, 8);
        (gtk.gtk_box_pack_start)(all, row, 0, 0, 6);
        let button = named(&gtk, (gtk.gtk_button_new_with_label)(c"Set up".as_ptr()), c"first");
        let quit = (gtk.gtk_button_new_with_label)(c"Quit".as_ptr());
        for it in [button, quit] {
            (gtk.gtk_box_pack_end)(row, it, 0, 0, 0);
        }
        (gtk.gtk_widget_set_no_show_all)(button, 1);
        for (it, signal, called) in [(window, c"destroy", ends as Called), (quit, c"clicked", ends), (button, c"clicked", pressed)] {
            (gtk.g_signal_connect_data)(it, signal.as_ptr(), called, null_mut(), null_mut(), 0);
        }
        (gtk.g_timeout_add)(200, look, null_mut());
        WINDOW.set(Some(Window { gtk, heading, text, line, button, asks }));
        (gtk.gtk_widget_grab_focus)(if first.button.is_some() { button } else { quit });
        say(first);
        (gtk.gtk_widget_show_all)(window);
        (gtk.gtk_main)();
    }
    process::exit(1);
}

/// The same bar as the other windows have.
///
/// # Safety
/// GTK has begun, on this thread.
unsafe fn bar(gtk: &Gtk) -> Thing {
    // SAFETY: as in `show`.
    unsafe {
        let bar = named(gtk, (gtk.gtk_header_bar_new)(), c"bar");
        (gtk.gtk_header_bar_pack_start)(bar, named(gtk, (gtk.gtk_label_new)(c"Zekktris".as_ptr()), c"title"));
        // Otherwise it writes the title once more, into the middle.
        (gtk.gtk_header_bar_set_custom_title)(bar, (gtk.gtk_label_new)(c"".as_ptr()));
        let close = named(gtk, (gtk.gtk_button_new_with_label)(c"\u{2715}".as_ptr()), c"close");
        (gtk.g_signal_connect_data)(close, c"clicked".as_ptr(), ends, null_mut(), null_mut(), 0);
        (gtk.gtk_header_bar_pack_end)(bar, close);
        bar
    }
}

/// # Safety
/// As `bar`, and `it` is a widget.
unsafe fn named(gtk: &Gtk, it: Thing, name: &CStr) -> Thing {
    // SAFETY: as in `show`.
    unsafe { (gtk.gtk_widget_set_name)(it, name.as_ptr()) };
    it
}

/// # Safety
/// As `bar`, and `into` is a box.
unsafe fn put(gtk: &Gtk, into: Thing, name: &CStr) -> Thing {
    // SAFETY: as in `show`.
    unsafe {
        let label = named(gtk, (gtk.gtk_label_new)(c"".as_ptr()), name);
        (gtk.gtk_label_set_line_wrap)(label, 1);
        (gtk.gtk_label_set_width_chars)(label, 52);
        (gtk.gtk_label_set_max_width_chars)(label, 52);
        (gtk.gtk_label_set_xalign)(label, 0.0);
        (gtk.gtk_box_pack_start)(into, label, 0, 0, 0);
        label
    }
}

fn text(of: &str) -> CString {
    CString::new(of.replace('\0', "")).unwrap_or_default()
}

fn say(says: &Says) {
    let Some((gtk, heading, label, line, button)) =
        WINDOW.with_borrow(|window| window.as_ref().map(|it| (it.gtk, it.heading, it.text, it.line, it.button)))
    else {
        return;
    };
    // SAFETY: as in `show`: these are the widgets of the window, which is still there.
    unsafe {
        (gtk.gtk_label_set_text)(heading, text(&says.heading).as_ptr());
        (gtk.gtk_label_set_text)(label, text(&says.text).as_ptr());
        (gtk.gtk_label_set_text)(line, text(says.line.as_deref().unwrap_or_default()).as_ptr());
        (gtk.gtk_widget_set_visible)(line, says.line.is_some().into());
        (gtk.gtk_widget_set_visible)(button, says.button.is_some().into());
        (gtk.gtk_widget_set_sensitive)(button, says.button.as_ref().is_some_and(|it| !it.waits).into());
        if says.line.is_some() {
            // It is marked then, and can be copied at once.
            (gtk.gtk_widget_grab_focus)(line);
        }
    }
}

/// The answer comes from outside of GTK's own calls into here: in those the window is taken.
fn tell(what: impl FnOnce(&mut dyn Asks) -> Option<Says>) {
    let says = WINDOW.with_borrow_mut(|window| window.as_mut().and_then(|window| what(window.asks.as_mut())));
    if let Some(says) = says {
        say(&says);
    }
}

unsafe extern "C" fn pressed(_: Thing, _: Thing) -> c_int {
    tell(|asks| Some(asks.pressed()));
    0
}

unsafe extern "C" fn look(_: Thing) -> c_int {
    tell(|asks| asks.look());
    // Again, as long as the window is there.
    1
}

unsafe extern "C" fn ends(_: Thing, _: Thing) -> c_int {
    process::exit(1)
}

/// Dark as the app's own pages, and the bar in the colours of the theme.
fn css(theme: &Theme) -> String {
    let Theme { bar: Colour(red, green, blue), accents } = theme;
    let accent = accents[0].write();
    format!(
        "window, decoration {{ background: #0a0f1c; }}
         /* Where nothing can be seen through, GTK draws a white frame around it, and no shadow. */
         .solid-csd decoration {{ padding: 1px; border-color: #1e2a44; box-shadow: none; }}
         #bar {{ background: rgb({red}, {green}, {blue}); min-height: 32px; padding: 0 0 0 12px; border: none; box-shadow: none;
           border-bottom: 1px solid rgba(120, 140, 190, 0.22); border-radius: 0; }}
         #title {{ color: {accent}; font-weight: bold; font-size: 14px; }}
         #close {{ background: none; border: none; box-shadow: none; text-shadow: none; border-radius: 0; color: #aab4d4;
           min-width: 46px; min-height: 31px; padding: 0; margin: 0; }}
         #close:hover {{ background: #e23b3b; color: #ffffff; }}
         #all {{ padding: 22px; }}
         #heading {{ color: #e6ecf7; font-weight: bold; font-size: 15px; }}
         #text {{ color: #b5becf; font-size: 13px; }}
         #line {{ color: #e6ecf7; background: #131a2a; border: 1px solid #1e2a44; border-radius: 9px; padding: 10px 12px;
           font-family: monospace; font-size: 12px; }}
         #line selection {{ background: #3dd7ec; color: #04111a; }}
         #all button {{ background: #131a2a; border: 1px solid #1e2a44; border-radius: 9px; color: #e6ecf7; padding: 7px 16px;
           font-weight: bold; font-size: 13px; box-shadow: none; text-shadow: none; }}
         #all button#first {{ background: #3dd7ec; border-color: #3dd7ec; color: #04111a; }}
         #all button:disabled {{ opacity: 0.5; }}"
    )
}
