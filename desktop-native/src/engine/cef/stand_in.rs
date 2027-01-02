//! For tests only: looks into a page, and does there what somebody would do. Chromium has a door for that, the one its own
//! tools for building websites use.

use super::view::View;
use super::{ServerPage, Website};
use crate::frame::event_loop::later;
use cef::*;
use serde_json::{Value, json};
use std::cell::{Cell, RefCell};
use std::os::raw::c_int;
use std::rc::Rc;
use std::time::Duration;
use std::{env, fs, path::PathBuf};
use zekktris_desktop::bridge;

/// A camera and a microphone that don't exist. `ZK_SWITCHES` may name more, as `name` or `name=value`.
pub fn switches() -> Vec<(&'static str, String)> {
    let more = env::var("ZK_SWITCHES").unwrap_or_default();
    let more = more.split_whitespace().map(|it| {
        let (name, value) = it.split_once('=').unwrap_or((it, ""));
        (&*name.to_owned().leak(), value.to_owned())
    });
    [("use-fake-device-for-media-stream", String::new())].into_iter().chain(more).collect()
}

type Answer = Result<Value, String>;

impl Website {
    pub fn ask(&self, script: &str, answer: impl FnOnce(Answer) + 'static) {
        ask(&self.view, script, answer);
    }

    pub fn picture(&self, done: impl FnOnce(Option<Vec<u8>>) + 'static) {
        picture(&self.view, done);
    }

    /// Somebody lets files fall onto the page.
    pub fn drag(&self, files: &[PathBuf]) {
        for what in ["dragEnter", "dragOver", "drop"] {
            let data = json!({ "items": [], "files": files, "dragOperationsMask": 1 });
            tell(&self.view, "Input.dispatchDragEvent", json!({ "type": what, "x": 200, "y": 200, "data": data }), drop);
        }
    }

    /// The number of the page's process, for a test that ends it. 0: it has none.
    pub fn process(&self) -> u32 {
        // Chromium counts its processes itself. A page is called by the number of its own, and each was started with it.
        let page = self.view.browser().and_then(|browser| browser.main_frame()).map(|page| CefString::from(&page.identifier()).to_string());
        let its = format!("--renderer-client-id={}", page.unwrap_or_default().split('-').next().unwrap_or_default());
        let all = fs::read_dir("/proc").into_iter().flatten().flatten().filter_map(|it| it.file_name().to_str()?.parse::<u32>().ok());
        let started = |number: u32| fs::read_to_string(format!("/proc/{number}/cmdline")).unwrap_or_default();
        all.into_iter().find(|number| started(*number).split(['\0', ' ']).any(|word| word == its)).unwrap_or(0)
    }
}

impl ServerPage {
    pub fn ask(&self, script: &str, answer: impl FnOnce(Answer) + 'static) {
        ask(&self.0.view, script, answer);
    }

    pub fn picture(&self, done: impl FnOnce(Option<Vec<u8>>) + 'static) {
        picture(&self.0.view, done);
    }
}

/// What a menu offers, in the words of the tests: as the browser of Windows calls it. "-" is a line.
pub fn names(menu: &[i32]) -> String {
    use cef::sys::cef_menu_id_t as Menu;
    let name = |entry: &i32| match *entry {
        0 => "-",
        it if it == Menu::MENU_ID_CUT as i32 => "cut",
        it if it == Menu::MENU_ID_COPY as i32 => "copy",
        it if it == Menu::MENU_ID_PASTE as i32 => "paste",
        it if it == Menu::MENU_ID_SELECT_ALL as i32 => "selectAll",
        _ => "spellcheck",
    };
    menu.iter().map(name).collect::<Vec<_>>().join(" ")
}

/// It counts as a click, and waits for a promise.
fn ask(view: &View, script: &str, answer: impl FnOnce(Answer) + 'static) {
    let whole = format!("(async () => {{ const it = await ({script}\n); return it === undefined ? null : it }})()");
    let given = json!({ "expression": whole, "awaitPromise": true, "returnByValue": true, "userGesture": true });
    tell(view, "Runtime.evaluate", given, |said| {
        answer(said.and_then(|said| match said["exceptionDetails"] {
            Value::Null => Ok(said["result"]["value"].clone()),
            ref bad => Err(bad["exception"]["description"].as_str().or(bad["text"].as_str()).unwrap_or("it failed").to_owned()),
        }));
    });
}

fn picture(view: &View, done: impl FnOnce(Option<Vec<u8>>) + 'static) {
    tell(view, "Page.captureScreenshot", json!({ "format": "png" }), |said| {
        done(said.ok().and_then(|said| bridge::base64(said["data"].as_str()?)));
    });
}

/// Asks for one thing at that door.
fn tell(view: &View, what: &str, given: Value, done: impl FnOnce(Answer) + 'static) {
    thread_local!(static SO_FAR: Cell<c_int> = const { Cell::new(0) });
    let Some(host) = view.browser().and_then(|browser| browser.host()) else { return done(Err("there is no page".into())) };
    SO_FAR.set(SO_FAR.get() + 1);
    let waits = Rc::new(Waits { number: SO_FAR.get(), done: Cell::new(Some(Box::new(done))), hears: RefCell::default() });
    let hears = host.add_dev_tools_message_observer(Some(&mut Hears::new(waits.clone())));
    waits.hears.replace(hears);
    host.send_dev_tools_message(Some(json!({ "id": waits.number, "method": what, "params": given }).to_string().as_bytes()));
}

struct Waits {
    number: c_int,
    done: Cell<Option<Box<dyn FnOnce(Answer)>>>,
    /// For as long as this is here Chromium tells of every answer.
    hears: RefCell<Option<Registration>>,
}

wrap_dev_tools_message_observer! {
    struct Hears {
        waits: Rc<Waits>,
    }

    impl DevToolsMessageObserver {
        fn on_dev_tools_method_result(&self, _browser: Option<&mut Browser>, message_id: c_int, success: c_int, result: Option<&[u8]>) {
            if message_id != self.waits.number {
                return;
            }
            let Some(done) = self.waits.done.take() else { return };
            let said = serde_json::from_slice::<Value>(result.unwrap_or_default()).unwrap_or_default();
            let waits = self.waits.clone();
            later(Duration::ZERO, move || {
                waits.hears.take();
                done(if success != 0 { Ok(said) } else { Err(said.to_string()) });
            });
        }
    }
}

wrap_dialog_handler! {
    pub struct Chooses {}

    impl DialogHandler {
        /// The files a test has laid ready. 0: the desktop's own dialog opens.
        fn on_file_dialog(
            &self,
            _browser: Option<&mut Browser>,
            _mode: FileDialogMode,
            _title: Option<&CefString>,
            _default_file_path: Option<&CefString>,
            _accept_filters: Option<&mut CefStringList>,
            _accept_extensions: Option<&mut CefStringList>,
            _accept_descriptions: Option<&mut CefStringList>,
            callback: Option<&mut FileDialogCallback>,
        ) -> c_int {
            let (Some(files), Some(callback)) = (crate::stand_in::next_files(), callback) else { return 0 };
            match files {
                Some(files) => {
                    let mut list = CefStringList::new();
                    for file in files {
                        list.append(&file.to_string_lossy());
                    }
                    callback.cont(Some(&mut list));
                }
                None => callback.cancel(),
            }
            1
        }
    }
}
