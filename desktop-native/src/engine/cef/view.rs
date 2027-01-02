//! A page of Chromium's in a window. Chromium asks about everything in calls of its own (each `wrap_…` is a part of it),
//! and here they all become questions to one `Watch`. Whatever a watch doesn't answer counts as a no.

use super::inside::{BEFORE, RUN, SAID, SHARE};
use crate::frame::event_loop::{self, Open};
use crate::frame::window::{Handle, Window};
use crate::system;
use cef::sys::{cef_event_flags_t as Flags, cef_menu_id_t as Menu};
use cef::*;
use std::cell::{Cell, RefCell};
use std::mem;
use std::os::raw::c_int;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::Duration;
use zekktris_desktop::app::Key;
use zekktris_desktop::trust::{Place, Right};

/// What is seen before the first picture: the website's own background.
const BACKGROUND: u32 = 0xff0e_1422;

/// Somebody or something in the page wants to open an address.
pub struct Wish {
    pub address: String,
    pub place: Place,
    /// By a click or a key of the person.
    pub clicked: bool,
    /// The page that is there is loaded again.
    pub again: bool,
}

/// A file on its way.
pub struct Coming {
    pub id: u32,
    pub received: u64,
    /// 0: nobody knows.
    pub total: u64,
    pub how: Going,
}

pub enum Going {
    /// Nobody has said yet where to.
    Nowhere,
    On,
    Complete,
    Cancelled,
    Interrupted,
}

pub trait Watch {
    /// The browser behind the page is there, until it is gone.
    fn begins(&self, _: &Browser) {}
    fn is_gone(&self) {}
    fn may_go(&self, wish: Wish) -> bool;
    fn wants_a_window(&self, _: Wish) {}
    /// Another page has taken the place. What is on it isn't there yet. `status`: the server's answer, 0 without one.
    fn is_there(&self, _address: &str, _status: u16) {}
    /// What was asked for didn't come, and an empty page is there instead. `status`: as above.
    fn has_failed(&self, _: Errorcode, _status: u16) {}
    /// Also without another page: the website goes from one of its places to the next.
    fn is_elsewhere(&self, _address: &str) {}
    /// The page's process is gone.
    fn has_ended(&self) {}
    /// `None`: it answers again.
    fn is_silent(&self, _: Option<UnresponsiveProcessCallback>) {}
    fn title(&self, _: String) {}
    fn fills_the_screen(&self, _: bool) {}
    /// What the page in the window says. `from`: where it is from, by Chromium's word.
    fn hears(&self, _said: &str, _from: &str) {}
    /// The page wants to share something, by our list.
    fn wants_to_share(&self, _from: &str) {}
    /// All of these at once, or none.
    fn may_have(&self, _rights: &[Right], _from: &str) -> bool {
        false
    }
    /// A picture of a screen or of a window. `main`: for the page in the window, and not for a frame in it.
    fn may_see_the_screen(&self, _from: &str, _main: bool) -> bool {
        false
    }
    fn asks(&self, _what: JsdialogType, _words: &str, _from: &str, _answer: JsdialogCallback) -> bool {
        false
    }
    /// It went elsewhere, and doesn't wait for an answer any more.
    fn asks_no_more(&self) {}
    /// The website is there, and not a page of the app's own in its place.
    fn is_at_home(&self) -> bool {
        false
    }
    fn pressed(&self, _: Key) -> bool {
        false
    }
    fn may_save(&self, _address: &str) -> bool {
        false
    }
    /// A file with this name begins. It waits until `place` hears where it goes. `false`: nobody wants it.
    fn saves(&self, _id: u32, _name: &str, _total: u64, _place: BeforeDownloadCallback) -> bool {
        false
    }
    fn comes(&self, _: Coming, _: DownloadItemCallback) {}
    /// Chromium's own menu and its tools for whoever builds websites.
    fn has_tools(&self) -> bool {
        false
    }
}

pub type On = Rc<dyn Watch>;

/// Chromium's page, in the window it was made for. When this goes, it closes.
pub struct View {
    page: BrowserView,
    window: Handle,
}

impl View {
    /// `before`: the script that runs in it before those of the page (inside.rs).
    pub fn new(window: &Window, address: &str, before: &str, on: On) -> Result<View, NoChromium> {
        let window = window.handle();
        let mut known = dictionary_value_create().ok_or(NoChromium)?;
        known.set_string(Some(&BEFORE.into()), Some(&before.into()));
        let settings = BrowserSettings { background_color: BACKGROUND, ..Default::default() };
        let page = browser_view_create(
            Some(&mut Asks::new(on, window.clone(), Rc::default(), Rc::default())),
            Some(&address.into()),
            Some(&settings),
            Some(&mut known),
            None,
            Some(&mut Plain::new()),
        );
        let page = page.ok_or(NoChromium)?;
        window.put_in(&page);
        Ok(View { page, window })
    }

    #[cfg(feature = "stand-in")]
    pub fn browser(&self) -> Option<Browser> {
        self.page.browser()
    }

    pub fn focus(&self) {
        self.page.request_focus();
    }
}

/// A page has this long to say goodbye. Most need a hundredth of it.
const GOODBYE: Duration = Duration::from_secs(2);

impl Drop for View {
    /// The page hears that it goes, as in any browser: then it leaves a call, and keeps what it still has to keep.
    fn drop(&mut self) {
        self.window.let_go();
        // One of the app's own has nothing to say. It goes with the last one who holds it, and that was this view.
        if self.window.is_small() {
            return;
        }
        let close = |page: &BrowserView, by_force: bool| {
            if let Some(host) = page.browser().and_then(|browser| browser.host()) {
                host.close_browser(by_force.into());
            }
        };
        close(&self.page, false);
        let page = self.page.clone();
        event_loop::later(GOODBYE, move || close(&page, true));
    }
}

/// Chromium couldn't make a page.
#[derive(Debug)]
pub struct NoChromium;

impl std::fmt::Display for NoChromium {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("Chromium doesn't start")
    }
}

/// Sends a text to the page's process.
fn send(browser: &Browser, name: &str, text: &str) {
    let Some(mut message) = process_message_create(Some(&name.into())) else { return };
    if let Some(list) = message.argument_list() {
        list.set_string(0, Some(&text.into()));
    }
    if let Some(page) = browser.main_frame() {
        page.send_process_message(ProcessId::RENDERER, Some(&mut message));
    }
}

/// Runs a script in the page. It is no click of the person: what an app runs from here would count as one.
pub fn run(browser: &Browser, script: &str) {
    send(browser, RUN, script);
}

/// Hands the page what the person has chosen to share (share.js). Nothing else in the page hears it.
pub fn share(browser: &Browser, source: &str) {
    send(browser, SHARE, source);
}

pub fn open(browser: &Browser, address: &str) {
    if let Some(page) = browser.main_frame() {
        page.load_url(Some(&address.into()));
    }
}

/// Opens "Save as", as the desktop has it. `done` gets the place, or nothing if somebody has changed their mind.
pub fn ask_for_a_place(browser: &Browser, name: &str, done: impl FnOnce(Option<PathBuf>) + 'static) {
    let Some(host) = browser.host() else { return done(None) };
    let mut answer = HasAPlace::new(Rc::new(Cell::new(Some(Box::new(done)))));
    // Chromium looks into the list of endings without asking whether there is one.
    host.run_file_dialog(FileDialogMode::SAVE, None, Some(&name.into()), Some(&mut CefStringList::new()), Some(&mut answer));
}

/// Lets a file that has waited for it go here.
pub fn goes_to(place: &BeforeDownloadCallback, path: &Path) {
    place.cont(Some(&path.to_string_lossy().as_ref().into()), 0);
}

type Done = Rc<Cell<Option<Box<dyn FnOnce(Option<PathBuf>)>>>>;

wrap_run_file_dialog_callback! {
    struct HasAPlace {
        done: Done,
    }

    impl RunFileDialogCallback {
        fn on_file_dialog_dismissed(&self, file_paths: Option<&mut CefStringList>) {
            let Some(done) = self.done.take() else { return };
            let chosen = file_paths.and_then(|paths| mem::take(paths).into_iter().next()).map(PathBuf::from);
            event_loop::later(Duration::ZERO, move || done(chosen));
        }
    }
}

/// One of the app's own pages as an address. It belongs to no server, so it gets no rights.
pub fn own_page(html: &str) -> String {
    let letter = |byte: u8| if byte.is_ascii_alphanumeric() { char::from(byte).to_string() } else { format!("%{byte:02X}") };
    html.bytes().map(letter).fold(OWN.to_owned(), |all, one| all + &one)
}

const OWN: &str = "data:text/html;charset=utf-8,";

pub fn is_own(address: &str) -> bool {
    address.starts_with(OWN)
}

fn text(it: Option<&CefString>) -> String {
    it.map(CefString::to_string).unwrap_or_default()
}

fn free(it: &CefStringUserfree) -> String {
    CefString::from(it).to_string()
}

// ── What Chromium asks ──

wrap_browser_view_delegate! {
    struct Plain {}

    impl ViewDelegate {}

    impl BrowserViewDelegate {
        /// A page and nothing around it: no bubbles, no questions of Chromium's own, no "Save password?".
        fn browser_runtime_style(&self) -> RuntimeStyle {
            RuntimeStyle::ALLOY
        }
    }
}

wrap_client! {
    // Chromium asks for each of the handlers anew, as often as it needs one. So what they keep is kept here.
    struct Asks {
        on: On,
        window: Handle,
        open: Rc<RefCell<Option<Open>>>,
        again: Rc<Cell<bool>>,
    }

    impl Client {
        fn life_span_handler(&self) -> Option<LifeSpanHandler> {
            Some(Life::new(self.on.clone(), self.window.clone(), self.open.clone()))
        }

        fn request_handler(&self) -> Option<RequestHandler> {
            Some(Ways::new(self.on.clone(), self.again.clone()))
        }

        fn load_handler(&self) -> Option<LoadHandler> {
            Some(Loads::new(self.on.clone()))
        }

        fn display_handler(&self) -> Option<DisplayHandler> {
            Some(Looks::new(self.on.clone()))
        }

        fn permission_handler(&self) -> Option<PermissionHandler> {
            Some(Rights::new(self.on.clone()))
        }

        fn jsdialog_handler(&self) -> Option<JsdialogHandler> {
            Some(Questions::new(self.on.clone()))
        }

        fn context_menu_handler(&self) -> Option<ContextMenuHandler> {
            Some(RightButton::new(self.on.clone()))
        }

        fn keyboard_handler(&self) -> Option<KeyboardHandler> {
            Some(Keys::new(self.on.clone()))
        }

        fn focus_handler(&self) -> Option<FocusHandler> {
            Some(Keyboard::new(self.window.clone()))
        }

        fn download_handler(&self) -> Option<DownloadHandler> {
            Some(Files::new(self.on.clone()))
        }

        fn drag_handler(&self) -> Option<DragHandler> {
            Some(Bar::new(self.window.clone()))
        }

        fn dialog_handler(&self) -> Option<DialogHandler> {
            Some(Dialogs::new(self.window.clone()))
        }

        fn on_process_message_received(
            &self,
            _browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            _source: ProcessId,
            message: Option<&mut ProcessMessage>,
        ) -> c_int {
            let (Some(frame), Some(message)) = (frame, message) else { return 0 };
            if frame.is_main() == 0 {
                return 1;
            }
            let from = free(&frame.url());
            match free(&message.name()).as_str() {
                SAID => {
                    let said = message.argument_list().map(|list| free(&list.string(0))).unwrap_or_default();
                    self.on.hears(&said, &from);
                }
                SHARE => self.on.wants_to_share(&from),
                _ => {}
            }
            1
        }
    }
}

wrap_life_span_handler! {
    struct Life {
        on: On,
        window: Handle,
        open: Rc<RefCell<Option<Open>>>,
    }

    impl LifeSpanHandler {
        fn on_after_created(&self, browser: Option<&mut Browser>) {
            self.open.replace(Some(Open::new()));
            if let Some(browser) = browser {
                self.on.begins(browser);
            }
        }

        /// There is one window, and it is not a browser's.
        fn on_before_popup(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            _popup_id: c_int,
            target_url: Option<&CefString>,
            _target_frame_name: Option<&CefString>,
            _target_disposition: WindowOpenDisposition,
            user_gesture: c_int,
            _popup_features: Option<&PopupFeatures>,
            _window_info: Option<&mut WindowInfo>,
            _client: Option<&mut Option<Client>>,
            _settings: Option<&mut BrowserSettings>,
            _extra_info: Option<&mut Option<DictionaryValue>>,
            _no_javascript_access: Option<&mut c_int>,
        ) -> c_int {
            self.on.wants_a_window(Wish { address: text(target_url), place: Place::NewWindow, clicked: user_gesture != 0, again: false });
            1
        }

        /// 1: it stays. A page can't close the window of the app.
        fn do_close(&self, _browser: Option<&mut Browser>) -> c_int {
            (!self.window.goes()).into()
        }

        fn on_before_close(&self, _browser: Option<&mut Browser>) {
            self.on.is_gone();
            self.window.page_is_gone();
            self.open.take();
        }
    }
}

wrap_request_handler! {
    struct Ways {
        on: On,
        again: Rc<Cell<bool>>,
    }

    impl RequestHandler {
        /// 1: it stays where it is, and nobody is asked for the address.
        fn on_before_browse(
            &self,
            _browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            request: Option<&mut Request>,
            user_gesture: c_int,
            is_redirect: c_int,
        ) -> c_int {
            let (Some(frame), Some(request)) = (frame, request) else { return 1 };
            let address = free(&request.url());
            let place = if frame.is_main() != 0 { Place::Window } else { Place::Frame };
            // The server may send it on from there. That is a second question about the same wish.
            if place == Place::Window && is_redirect == 0 {
                self.again.set(address == free(&frame.url()));
            }
            (!self.on.may_go(Wish { address, place, clicked: user_gesture != 0, again: self.again.get() })).into()
        }

        /// As a click with the middle mouse button does.
        fn on_open_urlfrom_tab(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            target_url: Option<&CefString>,
            _target_disposition: WindowOpenDisposition,
            user_gesture: c_int,
        ) -> c_int {
            self.on.wants_a_window(Wish { address: text(target_url), place: Place::NewWindow, clicked: user_gesture != 0, again: false });
            1
        }

        /// 0: no. It would ask for a name and a password in its own words, whatever server it is for.
        fn auth_credentials(
            &self,
            _browser: Option<&mut Browser>,
            _origin_url: Option<&CefString>,
            _is_proxy: c_int,
            _host: Option<&CefString>,
            _port: c_int,
            _realm: Option<&CefString>,
            _scheme: Option<&CefString>,
            _callback: Option<&mut AuthCallback>,
        ) -> c_int {
            0
        }

        /// 0: a certificate that isn't right never is.
        fn on_certificate_error(
            &self,
            _browser: Option<&mut Browser>,
            _cert_error: Errorcode,
            _request_url: Option<&CefString>,
            _ssl_info: Option<&mut Sslinfo>,
            _callback: Option<&mut Callback>,
        ) -> c_int {
            0
        }

        fn on_render_process_unresponsive(&self, _browser: Option<&mut Browser>, callback: Option<&mut UnresponsiveProcessCallback>) -> c_int {
            self.on.is_silent(callback.cloned());
            1
        }

        fn on_render_process_responsive(&self, _browser: Option<&mut Browser>) {
            self.on.is_silent(None);
        }

        fn on_render_process_terminated(
            &self,
            _browser: Option<&mut Browser>,
            _status: TerminationStatus,
            _error_code: c_int,
            _error_string: Option<&CefString>,
        ) {
            self.on.has_ended();
        }
    }
}

/// The server's answer to what the window shows. 0: there was none.
fn status(browser: &Browser) -> u16 {
    let entry = browser.host().and_then(|host| host.visible_navigation_entry());
    entry.and_then(|entry| entry.http_status_code().try_into().ok()).unwrap_or(0)
}

wrap_load_handler! {
    struct Loads {
        on: On,
    }

    impl LoadHandler {
        fn on_load_start(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, _transition_type: TransitionType) {
            if let (Some(browser), Some(frame)) = (browser, frame.filter(|frame| frame.is_main() != 0)) {
                self.on.is_there(&free(&frame.url()), status(browser));
            }
        }

        fn on_load_error(
            &self,
            browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            error_code: Errorcode,
            _error_text: Option<&CefString>,
            _failed_url: Option<&CefString>,
        ) {
            if let (Some(browser), Some(_)) = (browser, frame.filter(|frame| frame.is_main() != 0)) {
                self.on.has_failed(error_code, status(browser));
            }
        }
    }
}

wrap_display_handler! {
    struct Looks {
        on: On,
    }

    impl DisplayHandler {
        fn on_address_change(&self, _browser: Option<&mut Browser>, frame: Option<&mut Frame>, url: Option<&CefString>) {
            if frame.is_some_and(|frame| frame.is_main() != 0) {
                self.on.is_elsewhere(&text(url));
            }
        }

        fn on_title_change(&self, _browser: Option<&mut Browser>, title: Option<&CefString>) {
            self.on.title(text(title));
        }

        fn on_fullscreen_mode_change(&self, _browser: Option<&mut Browser>, fullscreen: c_int) {
            self.on.fills_the_screen(fullscreen != 0);
        }

        /// 1: what a page writes for its developers belongs into no file.
        fn on_console_message(
            &self,
            _browser: Option<&mut Browser>,
            _level: LogSeverity,
            _message: Option<&CefString>,
            _source: Option<&CefString>,
            _line: c_int,
        ) -> c_int {
            1
        }
    }
}

// ── Rights ──

const DEVICES: u32 = sys::cef_media_access_permission_types_t::CEF_MEDIA_PERMISSION_DEVICE_AUDIO_CAPTURE as u32
    | sys::cef_media_access_permission_types_t::CEF_MEDIA_PERMISSION_DEVICE_VIDEO_CAPTURE as u32;

/// Chromium's words for what a page wants, in ours.
fn rights(wanted: u32) -> Vec<Right> {
    use cef::sys::cef_permission_request_types_t as Kind;
    (0..u32::BITS)
        .map(|bit| wanted & (1 << bit))
        .filter(|one| *one != 0)
        .map(|one| match one {
            one if one == Kind::CEF_PERMISSION_TYPE_MIC_STREAM as u32 || one == Kind::CEF_PERMISSION_TYPE_CAMERA_STREAM as u32 => {
                Right::MicrophoneOrCamera
            }
            one if one == Kind::CEF_PERMISSION_TYPE_NOTIFICATIONS as u32 => Right::Notifications,
            one if one == Kind::CEF_PERMISSION_TYPE_CLIPBOARD as u32 => Right::ReadClipboard,
            one if one == Kind::CEF_PERMISSION_TYPE_GEOLOCATION as u32 => Right::Location,
            one if one == Kind::CEF_PERMISSION_TYPE_MULTIPLE_DOWNLOADS as u32 => Right::SaveFiles,
            one if one == Kind::CEF_PERMISSION_TYPE_LOCAL_NETWORK as u32 || one == Kind::CEF_PERMISSION_TYPE_LOOPBACK_NETWORK as u32 => {
                Right::LocalNetwork
            }
            _ => Right::Other,
        })
        .collect()
}

wrap_permission_handler! {
    struct Rights {
        on: On,
    }

    impl PermissionHandler {
        fn on_request_media_access_permission(
            &self,
            _browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            requesting_origin: Option<&CefString>,
            requested_permissions: u32,
            callback: Option<&mut MediaAccessCallback>,
        ) -> c_int {
            let Some(callback) = callback else { return 0 };
            let (from, main) = (text(requesting_origin), frame.is_some_and(|frame| frame.is_main() != 0));
            let is_allowed = if requested_permissions & !DEVICES == 0 {
                self.on.may_have(&[Right::MicrophoneOrCamera], &from)
            } else {
                // A screen and a microphone in one wish would be a yes for both by one choice.
                requested_permissions & DEVICES == 0 && self.on.may_see_the_screen(&from, main)
            };
            if is_allowed { callback.cont(requested_permissions) } else { callback.cancel() }
            1
        }

        fn on_show_permission_prompt(
            &self,
            _browser: Option<&mut Browser>,
            _prompt_id: u64,
            requesting_origin: Option<&CefString>,
            requested_permissions: u32,
            callback: Option<&mut PermissionPromptCallback>,
        ) -> c_int {
            let is_allowed = self.on.may_have(&rights(requested_permissions), &text(requesting_origin));
            if let Some(callback) = callback {
                callback.cont(if is_allowed { PermissionRequestResult::ACCEPT } else { PermissionRequestResult::DENY });
            }
            1
        }
    }
}

wrap_dialog_handler! {
    struct Dialogs {
        window: Handle,
    }

    impl DialogHandler {
        /// 0: Chromium asks the desktop for its dialog.
        fn on_file_dialog(
            &self,
            _browser: Option<&mut Browser>,
            mode: FileDialogMode,
            _title: Option<&CefString>,
            default_file_path: Option<&CefString>,
            _accept_filters: Option<&mut CefStringList>,
            accept_extensions: Option<&mut CefStringList>,
            accept_descriptions: Option<&mut CefStringList>,
            callback: Option<&mut FileDialogCallback>,
        ) -> c_int {
            let Some(callback) = callback.cloned() else { return 0 };
            #[cfg(feature = "stand-in")]
            if let Some(files) = crate::stand_in::next_files() {
                chosen(&callback, files.unwrap_or_default());
                return 1;
            }
            if system::desktop_has_a_dialog() {
                return 0;
            }
            let all = |list: Option<&mut CefStringList>| list.map(mem::take).into_iter().flatten().collect::<Vec<String>>();
            let ends = all(accept_extensions).into_iter().map(|all| all.split(';').filter(|end| !end.is_empty()).map(str::to_owned).collect());
            let wish = system::FileWish {
                kind: match mode {
                    FileDialogMode::SAVE => system::FileKind::Save,
                    FileDialogMode::OPEN_FOLDER => system::FileKind::Folder,
                    _ => system::FileKind::Open,
                },
                several: mode == FileDialogMode::OPEN_MULTIPLE,
                name: default_file_path.map(ToString::to_string).unwrap_or_default(),
                only: all(accept_descriptions).into_iter().zip(ends).collect(),
            };
            system::choose_files(self.window.clone(), wish, move |files| chosen(&callback, files));
            1
        }
    }
}

/// None at all: somebody has changed their mind.
fn chosen(callback: &FileDialogCallback, files: Vec<PathBuf>) {
    if files.is_empty() {
        return callback.cancel();
    }
    let mut list = CefStringList::new();
    for file in files {
        list.append(&file.to_string_lossy());
    }
    callback.cont(Some(&mut list));
}

wrap_jsdialog_handler! {
    struct Questions {
        on: On,
    }

    impl JsdialogHandler {
        fn on_jsdialog(
            &self,
            _browser: Option<&mut Browser>,
            origin_url: Option<&CefString>,
            dialog_type: JsdialogType,
            message_text: Option<&CefString>,
            _default_prompt_text: Option<&CefString>,
            callback: Option<&mut JsdialogCallback>,
            suppress_message: Option<&mut c_int>,
        ) -> c_int {
            let is_asked = callback.is_some_and(|answer| self.on.asks(dialog_type, &text(message_text), &text(origin_url), answer.clone()));
            if let Some(nothing) = suppress_message.filter(|_| !is_asked) {
                *nothing = 1;
            }
            is_asked.into()
        }

        /// No page keeps anybody from leaving.
        fn on_before_unload_dialog(
            &self,
            _browser: Option<&mut Browser>,
            _message_text: Option<&CefString>,
            _is_reload: c_int,
            callback: Option<&mut JsdialogCallback>,
        ) -> c_int {
            if let Some(callback) = callback {
                callback.cont(1, None);
            }
            1
        }

        fn on_reset_dialog_state(&self, _browser: Option<&mut Browser>) {
            self.on.asks_no_more();
        }
    }
}

// ── The right mouse button and the keys ──

/// The same in the same order as in the Electron app: something for whoever writes or has selected a text, and nothing for
/// anybody else. 0 is a line.
fn offers(suggestions: usize, is_misspelled: bool, is_field: bool, is_selected: bool) -> Vec<i32> {
    let mut menu: Vec<i32> = (0..suggestions.min(5) as i32).map(|at| Menu::MENU_ID_SPELLCHECK_SUGGESTION_0 as i32 + at).collect();
    if !menu.is_empty() {
        menu.push(0);
    }
    if is_misspelled {
        menu.extend([Menu::MENU_ID_ADD_TO_DICTIONARY as i32, 0]);
    }
    if is_field {
        menu.extend([Menu::MENU_ID_CUT as i32, Menu::MENU_ID_COPY as i32, Menu::MENU_ID_PASTE as i32, 0]);
    }
    if !is_field && is_selected {
        menu.push(Menu::MENU_ID_COPY as i32);
    }
    if is_field || is_selected {
        menu.push(Menu::MENU_ID_SELECT_ALL as i32);
    }
    menu
}

/// The words of Electron's menu, the key that does the same together with Ctrl, and what has to be possible for it.
fn words(entry: i32) -> Option<(&'static str, Option<u8>, u32)> {
    use cef::sys::cef_context_menu_edit_state_flags_t as Can;
    Some(match entry {
        it if it == Menu::MENU_ID_CUT as i32 => ("Cut", Some(b'X'), Can::CM_EDITFLAG_CAN_CUT.0),
        it if it == Menu::MENU_ID_COPY as i32 => ("Copy", Some(b'C'), Can::CM_EDITFLAG_CAN_COPY.0),
        it if it == Menu::MENU_ID_PASTE as i32 => ("Paste", Some(b'V'), Can::CM_EDITFLAG_CAN_PASTE.0),
        it if it == Menu::MENU_ID_SELECT_ALL as i32 => ("Select All", Some(b'A'), 0),
        it if it == Menu::MENU_ID_ADD_TO_DICTIONARY as i32 => ("Add to dictionary", None, 0),
        _ => return None,
    })
}

wrap_context_menu_handler! {
    struct RightButton {
        on: On,
    }

    impl ContextMenuHandler {
        /// Takes everything out of Chromium's menu and puts in what the app offers. Chromium knows what each of them does.
        fn on_before_context_menu(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            params: Option<&mut ContextMenuParams>,
            model: Option<&mut MenuModel>,
        ) {
            let (Some(params), Some(model)) = (params, model) else { return };
            if self.on.has_tools() {
                return;
            }
            let mut suggestions = CefStringList::new();
            params.dictionary_suggestions(Some(&mut suggestions));
            let suggestions: Vec<String> = suggestions.into_iter().collect();
            let can = sys::cef_context_menu_edit_state_flags_t::from(params.edit_state_flags()).0;
            let menu = offers(
                suggestions.len(),
                !free(&params.misspelled_word()).is_empty(),
                params.is_editable() != 0,
                !free(&params.selection_text()).is_empty(),
            );
            #[cfg(feature = "stand-in")]
            crate::stand_in::note(format!("Offers({})", super::stand_in::names(&menu)));
            model.clear();
            for entry in menu {
                let suggestion = usize::try_from(entry - Menu::MENU_ID_SPELLCHECK_SUGGESTION_0 as i32).ok().and_then(|at| suggestions.get(at));
                match (words(entry), suggestion) {
                    (Some((label, key, needs)), _) => {
                        model.add_item(entry, Some(&label.into()));
                        model.set_enabled(entry, (can & needs == needs).into());
                        if let Some(key) = key {
                            model.set_accelerator(entry, key.into(), 0, 1, 0);
                        }
                    }
                    (None, Some(suggestion)) => drop(model.add_item(entry, Some(&suggestion.as_str().into()))),
                    (None, None) => drop(model.add_separator()),
                }
            }
        }
    }
}

const CTRL: u32 = Flags::EVENTFLAG_CONTROL_DOWN.0;
const ALT: u32 = Flags::EVENTFLAG_ALT_DOWN.0 | Flags::EVENTFLAG_ALTGR_DOWN.0;
const SHIFT: u32 = Flags::EVENTFLAG_SHIFT_DOWN.0;
const ESC: i32 = 0x1b;

/// What somebody wants who presses this key, as in the Electron app. Whatever isn't here belongs to the website. Ctrl and Alt
/// together write letters on many keyboards. `at_home`: the website is there. It gets F5 like any other key, because a reload
/// would end a call.
fn meant(key: i32, held: u32, at_home: bool) -> Option<Key> {
    Some(match (key, [CTRL, ALT, SHIFT].map(|it| held & it != 0)) {
        (0x74, [false, false, false]) if !at_home => Key::Reload,
        (0x52, [true, false, _]) => Key::Reload,
        (0x7a, [false, false, false]) => Key::FullScreen,
        (0x57, [true, false, false]) => Key::Close,
        (0x4d, [true, false, false]) => Key::Minimize,
        // The plus is above another sign on many keyboards, and the zero on some.
        (0xbb | 0x6b, [true, false, _]) => Key::Larger,
        (0xbd | 0x6d, [true, false, false]) => Key::Smaller,
        (0x30 | 0x60, [true, false, _]) => Key::Normal,
        _ => return None,
    })
}

wrap_keyboard_handler! {
    struct Keys {
        on: On,
    }

    impl KeyboardHandler {
        /// 1: the page doesn't hear of it.
        fn on_pre_key_event(
            &self,
            browser: Option<&mut Browser>,
            event: Option<&KeyEvent>,
            _os_event: Option<&mut sys::XEvent>,
            _is_keyboard_shortcut: Option<&mut c_int>,
        ) -> c_int {
            let Some(event) = event.filter(|event| event.type_ == KeyEventType::RAWKEYDOWN) else { return 0 };
            let Some(host) = browser.and_then(|browser| browser.host()) else { return 0 };
            // Ctrl+Shift+I, as in every browser.
            if self.on.has_tools() && event.windows_key_code == 0x49 && event.modifiers & CTRL != 0 {
                host.show_dev_tools(None, None, None, None);
                return 1;
            }
            // Chromium leaves it to the program that nobody is caught in a video on all of the screen.
            if event.windows_key_code == ESC && event.modifiers & (CTRL | ALT | SHIFT) == 0 && host.is_fullscreen() != 0 {
                host.exit_fullscreen(1);
                return 1;
            }
            let Some(key) = meant(event.windows_key_code, event.modifiers, self.on.is_at_home()) else { return 0 };
            // A key that is held is pressed again and again. The page hears of none of them.
            let is_held = event.modifiers & Flags::EVENTFLAG_IS_REPEAT.0 != 0;
            let steps = matches!(key, Key::Larger | Key::Smaller);
            if is_held && !steps { 1 } else { self.on.pressed(key).into() }
        }
    }
}

// ── Files ──

wrap_download_handler! {
    struct Files {
        on: On,
    }

    impl DownloadHandler {
        fn can_download(&self, _browser: Option<&mut Browser>, url: Option<&CefString>, _request_method: Option<&CefString>) -> c_int {
            self.on.may_save(&text(url)).into()
        }

        /// 0: it is cancelled.
        fn on_before_download(
            &self,
            _browser: Option<&mut Browser>,
            download_item: Option<&mut DownloadItem>,
            suggested_name: Option<&CefString>,
            callback: Option<&mut BeforeDownloadCallback>,
        ) -> c_int {
            let (Some(item), Some(callback)) = (download_item, callback) else { return 0 };
            let total = item.total_bytes().try_into().unwrap_or(0);
            self.on.saves(item.id(), &text(suggested_name), total, callback.clone()).into()
        }

        fn on_download_updated(&self, _browser: Option<&mut Browser>, download_item: Option<&mut DownloadItem>, callback: Option<&mut DownloadItemCallback>) {
            let (Some(item), Some(callback)) = (download_item, callback) else { return };
            let how = if item.is_complete() != 0 {
                Going::Complete
            } else if item.is_canceled() != 0 {
                Going::Cancelled
            } else if item.is_interrupted() != 0 {
                Going::Interrupted
            } else if free(&item.full_path()).is_empty() {
                Going::Nowhere
            } else {
                Going::On
            };
            let number = |it: i64| it.try_into().unwrap_or(0);
            let coming = Coming { id: item.id(), received: number(item.received_bytes()), total: number(item.total_bytes()), how };
            self.on.comes(coming, callback.clone());
        }
    }
}

wrap_focus_handler! {
    struct Keyboard {
        window: Handle,
    }

    impl FocusHandler {
        /// A window counts as the one in front as soon as its page has the keyboard.
        fn on_got_focus(&self, _browser: Option<&mut Browser>) {
            event_loop::nudge();
            self.window.has_the_keyboard();
        }
    }
}

wrap_drag_handler! {
    struct Bar {
        window: Handle,
    }

    impl DragHandler {
        /// A file that is dropped where no page takes it isn't opened: `may_go` says no to it.
        fn on_drag_enter(&self, _browser: Option<&mut Browser>, _drag_data: Option<&mut DragData>, _mask: DragOperationsMask) -> c_int {
            0
        }

        /// Where the page has its bar, people take hold of the window.
        fn on_draggable_regions_changed(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>, regions: Option<&[DraggableRegion]>) {
            self.window.has_its_bar(regions.unwrap_or_default());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_right_mouse_button_offers_what_belongs_to_text() {
        assert_eq!(offers(0, false, true, false), [112, 113, 114, 0, 117]);
        assert_eq!(offers(2, true, true, true), [200, 201, 0, 206, 0, 112, 113, 114, 0, 117]);
        assert_eq!(offers(0, true, true, false), [206, 0, 112, 113, 114, 0, 117]);
        assert_eq!(offers(0, false, false, true), [113, 117]);
        assert!(offers(0, false, false, false).is_empty());
        // Chromium has numbers for five of them.
        assert_eq!(offers(9, false, true, false)[4..6], [204, 0]);
    }

    #[test]
    fn keys_mean_something_only_as_they_are_known() {
        for (key, held, is) in [
            (0x52, CTRL, Some(Key::Reload)),
            (0x52, CTRL | SHIFT, Some(Key::Reload)),
            (0x7a, 0, Some(Key::FullScreen)),
            (0x57, CTRL, Some(Key::Close)),
            (0x4d, CTRL, Some(Key::Minimize)),
            (0x6b, CTRL, Some(Key::Larger)),
            (0xbb, CTRL | SHIFT, Some(Key::Larger)),
            (0xbd, CTRL, Some(Key::Smaller)),
            (0x60, CTRL, Some(Key::Normal)),
            // Somebody writes.
            (0x52, 0, None),
            (0x30, 0, None),
            (0xbd, CTRL | ALT, None),
            // These are the website's.
            (0x4b, CTRL, None),
            (0x4d, CTRL | SHIFT, None),
            (0x57, CTRL | SHIFT, None),
            (0x74, 0, None),
        ] {
            assert_eq!(meant(key, held, true), is, "{key:#x} {held}");
        }
        // Where the website isn't there, somebody asks for it with the key of every browser.
        assert_eq!(meant(0x74, 0, false), Some(Key::Reload));
    }

    #[test]
    fn a_page_gets_only_what_the_website_needs() {
        use zekktris_desktop::trust;
        let server = "https://chat.example.com";
        let gets = |bit: &u32| rights(1 << bit).iter().all(|right| trust::allowed(*right, server, server));
        // The camera, the microphone, several files, notifications, and the computers in the house.
        assert_eq!((0..29).filter(gets).collect::<Vec<_>>(), [2, 12, 14, 15, 26, 27]);
        assert_eq!(rights(1 << 2 | 1 << 24), [Right::MicrophoneOrCamera, Right::Other]);
    }

    #[test]
    fn an_own_page_is_known_again_and_holds_every_letter() {
        let page = own_page("<p class=\"a\">50 % # ü</p>");
        assert!(is_own(&page) && !page[OWN.len()..].contains(['#', ' ', '<', '"']));
        assert!(page.ends_with("50%20%25%20%23%20%C3%BC%3C%2Fp%3E"));
        assert!(!is_own("data:text/html,<p>") && !is_own("https://chat.example.com/"));
    }
}
