//! What runs in the process of a page. A page can do nothing but ask, and here it is asked from: the app's scripts run
//! before the page's own, what they say goes to the program, and what the program sends runs in the page.

use cef::*;
use std::cell::RefCell;
use std::collections::HashMap;
use std::os::raw::c_int;
use std::rc::Rc;

/// The program hands over the app's scripts under this name: one function. It gets `send`, which takes a text for the
/// program, and `ask`, by which a page wants to share something (share.js). What it gives back hears what to share.
pub const BEFORE: &str = "before";

/// Messages between the two: a script from the program, a text for it, and what the page shares.
pub const RUN: &str = "run";
pub const SAID: &str = "said";
pub const SHARE: &str = "share";

/// One browser's page in this process.
#[derive(Default)]
pub struct Page {
    before: String,
    /// What the function gave back, and where it lives.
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
            eprintln!("page: browser {:?} begins, knows more: {}", browser.as_ref().map(|it| it.identifier()), extra_info.is_some());
            let (Some(browser), Some(known)) = (browser, extra_info) else { return };
            let before = CefString::from(&known.string(Some(&BEFORE.into()))).to_string();
            eprintln!("page: has the key {}, {} letters, starts with {:?}", known.has_key(Some(&BEFORE.into())), before.len(), before.get(..20));
            self.pages.borrow_mut().insert(browser.identifier(), Page { before, shares: None });
        }

        /// Before any script of the page, and of every frame in it.
        fn on_context_created(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, context: Option<&mut V8Context>) {
            eprintln!("page: a context, {} {} {}", browser.is_some(), frame.is_some(), context.is_some());
            let (Some(browser), Some(frame), Some(context)) = (browser, frame, context) else { return };
            let number = browser.identifier();
            eprintln!("page: in browser {number}, main {}, at {}, known {}", frame.is_main(), CefString::from(&frame.url()), self.pages.borrow().contains_key(&number));
            let Some(before) = self.pages.borrow().get(&number).map(|page| page.before.clone()) else { return };
            let mut function = None;
            let mut wrong = None;
            let ran = context.eval(Some(&before.as_str().into()), None, 0, Some(&mut function), Some(&mut wrong));
            eprintln!("page: it ran {ran}, a function {:?}, wrong {:?}", function.as_ref().map(|it| it.is_function()), wrong.map(|it| CefString::from(&it.message()).to_string()));
            let says = |name: &str| v8_value_create_function(Some(&name.into()), Some(&mut Says::new(frame.clone())));
            let given = [says(SAID), says(SHARE)];
            eprintln!("page: gives {} {}", given[0].is_some(), given[1].is_some());
            let called = function.clone();
            let shares = function.and_then(|it| it.execute_function(None, Some(&given)));
            let wrong = called.and_then(|it| it.exception()).map(|it| CefString::from(&it.message()).to_string());
            eprintln!("page: it gave {:?}, wrong {wrong:?}", shares.as_ref().map(|it| (it.is_function(), it.is_undefined())));
            if frame.is_main() != 0 && let Some(page) = self.pages.borrow_mut().get_mut(&number) {
                page.shares = shares.filter(|it| it.is_function() != 0).map(|it| (context.clone(), it));
            }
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
                        context.eval(Some(&text), None, 0, Some(&mut None), Some(&mut None));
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
