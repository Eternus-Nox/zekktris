//! What runs in the process of a page. A page can do nothing but ask, and here it is asked from: the app's scripts run
//! before the page's own, what they say goes to the program, and what the program sends runs in the page.
//!
//! They come in two steps. The guard over what a page shares runs as early as it gets. But then the window isn't complete:
//! Chromium still puts names into it, and would overwrite ours. So everything else waits until the page has just begun.

use cef::*;
use std::cell::RefCell;
use std::collections::HashMap;
use std::os::raw::c_int;
use std::rc::Rc;

/// The program hands over the app's scripts under this name: one function. It gets `send`, which takes a text for the
/// program.
pub const BEFORE: &str = "before";

/// Also one function. It gets `ask`, by which a page wants to share something, and gives back the one that hears what.
const GUARD: &str = include_str!("share.js");

/// Messages between the two: a script from the program, a text for it, and what the page shares.
pub const RUN: &str = "run";
pub const SAID: &str = "said";
pub const SHARE: &str = "share";

/// One browser's page in this process.
#[derive(Default)]
pub struct Page {
    before: String,
    /// What the guard gave back, and where it lives.
    shares: Option<(V8Context, V8Value)>,
}

pub type Pages = Rc<RefCell<HashMap<c_int, Page>>>;

wrap_render_process_handler! {
    pub struct Inside {
        pages: Pages,
    }

    impl RenderProcessHandler {
        /// Comes again in every new process. A page that goes elsewhere comes before the one from before has gone, under the
        /// same number, so nothing is taken away when one goes.
        fn on_browser_created(&self, browser: Option<&mut Browser>, extra_info: Option<&mut DictionaryValue>) {
            let (Some(browser), Some(known)) = (browser, extra_info) else { return };
            let before = CefString::from(&known.string(Some(&BEFORE.into()))).to_string();
            self.pages.borrow_mut().insert(browser.identifier(), Page { before, shares: None });
        }

        /// In every frame, also in one that never loads anything.
        fn on_context_created(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, context: Option<&mut V8Context>) {
            let (Some(browser), Some(frame), Some(context)) = (browser, frame, context) else { return };
            let shares = starts(context, frame, GUARD, SHARE);
            if frame.is_main() != 0 && let Some(page) = self.pages.borrow_mut().get_mut(&browser.identifier()) {
                page.shares = shares.filter(|it| it.is_function() != 0).map(|it| (context.clone(), it));
            }
        }

        fn load_handler(&self) -> Option<LoadHandler> {
            Some(Begins::new(self.pages.clone()))
        }

        fn on_context_released(&self, browser: Option<&mut Browser>, _frame: Option<&mut Frame>, context: Option<&mut V8Context>) {
            let (Some(browser), Some(context)) = (browser, context) else { return };
            if let Some(page) = self.pages.borrow_mut().get_mut(&browser.identifier()) {
                page.shares.take_if(|(lives_in, _)| lives_in.is_same(Some(context)) != 0);
            }
        }

        fn on_process_message_received(
            &self,
            browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            _source_process: ProcessId,
            message: Option<&mut ProcessMessage>,
        ) -> c_int {
            let (Some(browser), Some(frame), Some(message)) = (browser, frame, message) else { return 0 };
            let text = message.argument_list().map(|list| CefString::from(&list.string(0))).unwrap_or_default();
            match CefString::from(&message.name()).to_string().as_str() {
                RUN => {
                    if let Some(context) = frame.v8_context() {
                        run(&context, &text);
                    }
                }
                SHARE => {
                    let shares = self.pages.borrow().get(&browser.identifier()).and_then(|page| page.shares.clone());
                    if let Some((mut context, hears)) = shares.filter(|(context, _)| context.enter() != 0) {
                        hears.execute_function_with_context(Some(&mut context), None, Some(&[v8_value_create_string(Some(&text))]));
                        context.exit();
                    }
                }
                _ => return 0,
            }
            1
        }
    }
}

wrap_load_handler! {
    struct Begins {
        pages: Pages,
    }

    impl LoadHandler {
        /// The page is there, and nothing of it has run. Who asks for its context gets one: Chromium itself waits for the
        /// page's first script, and some pages have none.
        fn on_load_start(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, _transition_type: TransitionType) {
            let (Some(browser), Some(frame)) = (browser, frame.filter(|it| it.is_main() != 0)) else { return };
            let Some(mut context) = frame.v8_context() else { return };
            let before = self.pages.borrow().get(&browser.identifier()).map(|page| page.before.clone());
            if let Some(before) = before {
                starts(&mut context, frame, &before, SAID);
            }
        }
    }
}

/// Runs a script that is one function, and calls it with one of the program's, which hands on what it hears as `what`.
fn starts(context: &mut V8Context, frame: &Frame, script: &str, what: &str) -> Option<V8Value> {
    if context.enter() == 0 {
        return None;
    }
    let says = v8_value_create_function(Some(&what.into()), Some(&mut Says::new(frame.clone())));
    let gives = run(context, &script.into()).and_then(|function| {
        let gives = function.execute_function(None, Some(&[says]));
        is_wrong(function.exception());
        gives
    });
    context.exit();
    gives
}

fn run(context: &V8Context, script: &CefString) -> Option<V8Value> {
    let (mut gives, mut wrong) = (None, None);
    context.eval(Some(script), None, 0, Some(&mut gives), Some(&mut wrong));
    is_wrong(wrong);
    gives
}

/// When a script of the app's own goes wrong nothing happens, so a test has to hear of it.
fn is_wrong(what: Option<V8Exception>) {
    if cfg!(feature = "stand-in") && let Some(what) = what {
        eprintln!("A script of the app: {}", CefString::from(&what.message()));
    }
}

wrap_v8_handler! {
    // Hands what a script says to the program, together with the frame it says that in.
    struct Says {
        frame: Frame,
    }

    impl V8Handler {
        fn execute(
            &self,
            name: Option<&CefString>,
            _object: Option<&mut V8Value>,
            arguments: Option<&[Option<V8Value>]>,
            _retval: Option<&mut Option<V8Value>>,
            _exception: Option<&mut CefString>,
        ) -> c_int {
            let Some(mut message) = process_message_create(name) else { return 0 };
            let text = arguments.and_then(|all| all.first()?.as_ref()).map(|text| CefString::from(&text.string_value()));
            if let Some(list) = message.argument_list() {
                list.set_string(0, text.as_ref());
            }
            self.frame.send_process_message(ProcessId::BROWSER, Some(&mut message));
            1
        }
    }
}
