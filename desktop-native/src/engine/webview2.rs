//! Microsoft's web view. Windows brings it along and keeps it up to date. wry makes it and puts it into the window. What
//! it asks and reports about the website comes to `Guard`: wry doesn't say who asks for a right, and it knows nothing of
//! a page that can't be reached, of files, or of a browser that has ended.
//!
//! Everything here happens on the main thread. Nothing here may wait: a question is a dialog that answers later.

use super::Page;
use crate::system;
use std::cell::{Cell, Ref, RefCell};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::mpsc;
use std::time::{Duration, Instant};
use std::{num::NonZeroIsize, thread};
use tao::window::Window;
use url::Url;
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use webview2_com::*;
use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_INVALID_STATE, HWND};
use windows::Win32::Globalization::{GetUserDefaultUILanguage, LCIDToLocaleName, LOCALE_ALLOW_NEUTRAL_NAMES};
use windows::Win32::System::SystemServices::{APPCOMMAND_BROWSER_HOME, APPCOMMAND_BROWSER_SEARCH, APPCOMMAND_ID};
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::{DestroyWindow, FindWindowExW};
use windows::core::{HSTRING, Interface, PCWSTR, PWSTR, Result, w};
use wry::raw_window_handle::{HandleError, HasWindowHandle, RawWindowHandle, Win32WindowHandle, WindowHandle};
use wry::{NewWindowResponse, WebView, WebViewBuilder, WebViewBuilderExtWindows, WebViewExtWindows};
use zekktris_desktop::app::{FromPage, Key, Step};
use zekktris_desktop::bridge::{self, Ask, Engine, Moved, Sender, ServerAsk, Word};
use zekktris_desktop::config::Theme;
use zekktris_desktop::downloads::{self, File, Patience};
use zekktris_desktop::notice::Why;
use zekktris_desktop::server::NoReply;
use zekktris_desktop::trust::{self, Place, Right, Way};

const ENGINE: Engine = Engine {
    send: "(text) => window.chrome.webview.postMessage(text)",
    // The browser would take words from the server while the app is closed, but nobody passes them on.
    missing: &["PushManager"],
    plain_http_for_text_only: false,
    shares_sound: true,
    grips: true,
};

/// How high the bar is that each page draws for itself (bar.js).
pub const OWN_BAR: f64 = 32.0;

/// What is seen before the first picture: the website's own background.
const BACKGROUND: wry::RGBA = (0x0e, 0x14, 0x22, 0xff);

// ── The browser behind the pages ──

/// Both pages get the same switches: then they share one browser, which takes them from whoever comes first.
fn environment(server: &str) -> wry::Result<ICoreWebView2Environment> {
    let options = CoreWebView2EnvironmentOptions::default();
    // SAFETY: plain values, set before anybody else has the options.
    unsafe {
        options.set_additional_browser_arguments(switches(server));
        options.set_language(language());
        // What is left of a crash stays on this computer.
        options.set_is_custom_crash_reporting_enabled(true);
    }
    let options = ICoreWebView2EnvironmentOptions::from(options);
    let folder = HSTRING::from(system::data_folder().as_path());
    let (send, made) = mpsc::channel();
    CreateCoreWebView2EnvironmentCompletedHandler::wait_for_async_operation(
        // SAFETY: the folder and the options live until the call is over.
        Box::new(move |done| unsafe { Ok(CreateCoreWebView2EnvironmentWithOptions(None, &folder, &options, &done)?) }),
        Box::new(move |result, environment| {
            result?;
            let _ = send.send(environment);
            Ok(())
        }),
    )?;
    let environment = made.try_recv().ok().flatten();
    environment.ok_or_else(|| windows::core::Error::from(ERROR_FILE_NOT_FOUND.to_hresult()).into())
}

fn switches(server: &str) -> String {
    let mut all = vec![
        // The first two are wry's own choice. The third would ask Microsoft about addresses.
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection".to_owned(),
        "--autoplay-policy=no-user-gesture-required".to_owned(),
        // A call goes on and messages arrive while nobody can see the window.
        "--disable-background-timer-throttling".to_owned(),
        "--disable-renderer-backgrounding".to_owned(),
        "--disable-backgrounding-occluded-windows".to_owned(),
    ];
    // A server at home without https: calls and encryption need this.
    if server.starts_with("http:") {
        all.push(format!("--unsafely-treat-insecure-origin-as-secure={server}"));
    }
    #[cfg(feature = "stand-in")]
    all.extend(stand_in::SWITCHES.map(str::to_owned));
    all.join(" ")
}

/// The language of this Windows. Without a word about it the website would be told another one.
fn language() -> String {
    let mut name = [0; 85];
    // SAFETY: writes into `name`, and no more than its length.
    let long = unsafe { LCIDToLocaleName(GetUserDefaultUILanguage().into(), Some(&mut name), LOCALE_ALLOW_NEUTRAL_NAMES) };
    String::from_utf16_lossy(&name[..(long.max(1) - 1) as usize])
}

/// After a start for another server the browser of the one before may still be there, with other switches.
fn patiently<T>(make: impl Fn() -> wry::Result<T>) -> wry::Result<T> {
    let end = Instant::now() + Duration::from_secs(10);
    loop {
        match make() {
            Err(wry::Error::WebView2Error(Error::WindowsError(error)))
                if error.code() == ERROR_INVALID_STATE.to_hresult() && Instant::now() < end =>
            {
                thread::sleep(Duration::from_millis(100));
            }
            made => return made,
        }
    }
}

// ── The website ──

pub struct Website {
    /// Made anew when its browser has ended.
    view: RefCell<Option<WebView>>,
    guard: Rc<Guard>,
    zoom: Cell<f64>,
}

impl Website {
    /// Opens nothing yet.
    pub fn new(
        window: &Window,
        server: &str,
        theme: &Theme,
        devtools: bool,
        tell: impl Fn(FromPage) + Clone + 'static,
    ) -> wry::Result<Website> {
        let guard = Rc::new(Guard {
            window: system::handle(window),
            server: server.to_owned(),
            theme: Cell::new(*theme),
            devtools,
            tell: Box::new(tell),
            at_home: Cell::new(false),
            address: RefCell::default(),
            refused: RefCell::default(),
            came_with: Cell::new(0),
            arrives: Cell::new(false),
            notice: RefCell::default(),
            silent: Cell::new(false),
            waits: Cell::new(false),
            gone: Cell::new(false),
            files: RefCell::default(),
            files_so_far: Cell::new(0),
        });
        let view = RefCell::new(Some(guard.new_view()?));
        Ok(Website { view, guard, zoom: Cell::new(1.0) })
    }

    fn view(&self) -> Ref<'_, WebView> {
        if self.guard.gone.take() {
            // The old one goes first: it stands in the same place.
            drop(self.view.take());
            let view = self.guard.new_view().unwrap_or_else(system::no_web_view);
            // The keyboard was in the old one.
            let _ = view.focus();
            self.view.replace(Some(view));
            self.zoom(self.zoom.get());
        }
        Ref::map(self.view.borrow(), |view| view.as_ref().expect("a new one is there before anybody looks"))
    }
}

impl Page for Website {
    fn open(&self, address: &str) {
        self.guard.address.replace(address.to_owned());
        // SAFETY: a web address; loading it is what the view is for.
        let _ = unsafe { self.view().webview().Navigate(&HSTRING::from(address)) };
    }

    fn notice(&self, html: &str) {
        self.guard.notice.replace(Some(html.to_owned()));
        // SAFETY: a page without an address belongs to no server, so it gets no rights and no bridge.
        let _ = unsafe { self.view().webview().NavigateToString(&HSTRING::from(html)) };
    }

    /// As a message (`own_script` passes it on): what an app runs in a page counts there as a click of the person.
    fn tell(&self, word: &Word) {
        // SAFETY: a text. A page that isn't ready yet misses it.
        let _ = unsafe { self.view().webview().PostWebMessageAsJson(&HSTRING::from(word.news().to_string())) };
    }

    fn zoom(&self, factor: f64) {
        self.zoom.set(factor);
        // SAFETY: any positive number will do.
        let _ = unsafe { self.view().controller().SetZoomFactor(factor) };
    }

    fn reload(&self) {
        if self.guard.gone.get() {
            let address = self.guard.address.borrow().clone();
            return self.open(&address);
        }
        // SAFETY: nothing to hold.
        let _ = unsafe { self.view().webview().Reload() };
    }

    /// The browser can't be asked to end only the page, but it does when the view is closed.
    fn end(&self) {
        self.guard.ended(true);
    }

    fn look_at_downloads(&self) {
        self.guard.look_at_files();
    }

    fn focus(&self) {
        if system::is_free(self.guard.window) {
            let _ = self.view().focus();
        }
    }

    /// Every later page hears it right after its bar is drawn. Those words add up, but nobody changes the theme a thousand
    /// times.
    fn theme(&self, theme: &Theme) {
        self.guard.theme.set(*theme);
        // SAFETY: a text.
        let _ = unsafe { self.view().webview().AddScriptToExecuteOnDocumentCreated(&HSTRING::from(bridge::theme_script(theme)), None) };
    }

    /// An empty page takes the website's place, which hears that it goes, as in any browser: then it leaves a call. It would
    /// hear that without an empty page, too, but what it says then wouldn't get out of the computer any more.
    fn leave(&self) {
        // Half a file is no use to anybody.
        self.guard.files.take().iter().for_each(Saving::clear);
        if !self.guard.at_home.get() {
            return;
        }
        // Nobody has to look at that.
        system::hide(self.guard.window);
        // Who waits for an answer hears nothing else.
        if self.guard.waits.get() {
            system::end_question(self.guard.window);
            system::go_on_until(|| !self.guard.waits.get());
        }
        self.notice("");
        system::go_on_until(|| !self.guard.at_home.get());
    }
}

/// The window again, for a view that is made later.
struct Inside(HWND);

impl HasWindowHandle for Inside {
    fn window_handle(&self) -> std::result::Result<WindowHandle<'_>, HandleError> {
        let handle = NonZeroIsize::new(self.0.0 as isize).ok_or(HandleError::Unavailable)?;
        // SAFETY: the page goes before its window (program.rs), so the window is there.
        Ok(unsafe { WindowHandle::borrow_raw(RawWindowHandle::Win32(Win32WindowHandle::new(handle))) })
    }
}

/// wry puts each view into a small window of its own, and leaves that behind when the view is gone.
fn clear(window: HWND) {
    // SAFETY: windows of this thread that nobody uses any more.
    while let Ok(old) = unsafe { FindWindowExW(Some(window), None, w!("WRY_WEBVIEW"), None) } {
        // SAFETY: as above.
        if unsafe { DestroyWindow(old) }.is_err() {
            return;
        }
    }
}

/// Passes on the app's messages to `page.js` and `bar.js`, and says how the server answered before anything of its page can
/// be seen. The browser itself tells that when everything is loaded. A server that is just starting answers 502 or 503, and
/// the app has a better page for it.
fn own_script(server: &str) -> String {
    format!(
        "if (window.top === window) {{
            const isServer = location.origin === {};
            if (isServer || location.href === '{}')
                window.chrome.webview.addEventListener('message', (e) =>
                    window.dispatchEvent(new CustomEvent('zekktris-desktop', {{ detail: e.data }})));
            if (isServer) {{
                const status = performance.getEntriesByType('navigation')[0]?.responseStatus ?? 200;
                if (status >= 500) window.stop();
                window.chrome.webview.postMessage(`there ${{status}}`);
            }}
        }}",
        serde_json::json!(server),
        bridge::OWN_PAGE,
    )
}

// ── The guard ──

/// Decides for the browser where a page may go, asks what a page wants to ask, and reports what happens. It doesn't know
/// the view: the view holds it.
struct Guard {
    window: HWND,
    server: String,
    theme: Cell<Theme>,
    devtools: bool,
    tell: Box<dyn Fn(FromPage)>,
    /// The window shows a page of the server.
    at_home: Cell<bool>,
    /// Where it is, or wants to go.
    address: RefCell<String>,
    /// Where it wanted to go and may not.
    refused: RefCell<String>,
    /// The number of the wish that brought the page which is there now.
    came_with: Cell<u64>,
    /// A page of the server is there, or the browser's own in its place, and the app hasn't heard of it yet.
    arrives: Cell<bool>,
    /// The app's own page, until the website is there.
    notice: RefCell<Option<String>>,
    /// The page doesn't answer.
    silent: Cell<bool>,
    /// The page has asked something and stands still until somebody answers.
    waits: Cell<bool>,
    /// The view is of no use any more.
    gone: Cell<bool>,
    files: RefCell<Vec<Saving>>,
    files_so_far: Cell<u64>,
}

/// A file on its way.
struct Saving {
    id: u64,
    address: String,
    target: PathBuf,
    /// The newest is the last one (`goes_on`). The browser falls silent about all of them when one is let go.
    downloads: Vec<ICoreWebView2DownloadOperation>,
    patience: Patience,
}

impl Saving {
    fn newest(&self) -> &ICoreWebView2DownloadOperation {
        self.downloads.last().expect("it begins with one")
    }

    /// The browser takes away what has come so far.
    fn clear(&self) {
        for download in &self.downloads {
            // SAFETY: nothing to hold.
            let _ = unsafe { download.Cancel() };
        }
    }
}

/// Calls a method of the guard with what the browser says.
fn on<A: Interface + 'static>(guard: &Rc<Guard>, what: fn(&Rc<Guard>, &ICoreWebView2, &A) -> Result<()>) -> EventClosure<Option<ICoreWebView2>, Option<A>> {
    let guard = guard.clone();
    Box::new(move |view, about| view.zip(about).map_or(Ok(()), |(view, about)| what(&guard, &view, &about)))
}

/// Reads one of the browser's texts.
fn text(read: impl FnOnce(*mut PWSTR) -> Result<()>) -> Result<String> {
    let mut text = PWSTR::null();
    read(&mut text)?;
    Ok(take_pwstr(text))
}

/// Reads one of its numbers, or a yes or no.
fn value<T: Default>(read: impl FnOnce(*mut T) -> Result<()>) -> Result<T> {
    let mut value = T::default();
    read(&mut value)?;
    Ok(value)
}

/// Whether the page that is there is loaded again. It leads elsewhere then only when the server has moved in the meantime.
fn is_again(wish: &ICoreWebView2NavigationStartingEventArgs) -> bool {
    let wish = wish.cast::<ICoreWebView2NavigationStartingEventArgs3>();
    // SAFETY: reads what the browser says about the wish.
    wish.and_then(|wish| value(|it| unsafe { wish.NavigationKind(it) })).is_ok_and(|kind| kind == COREWEBVIEW2_NAVIGATION_KIND_RELOAD)
}

impl Guard {
    fn tell(&self, what: FromPage) {
        (self.tell)(what);
    }

    fn new_view(self: &Rc<Guard>) -> wry::Result<WebView> {
        let (bar, own) = (bridge::bar_script(bridge::ALL, &self.theme.get(), &ENGINE), own_script(&self.server));
        let view = patiently(|| {
            clear(self.window);
            let guard = self.clone();
            WebViewBuilder::new()
                .with_environment(environment(&self.server)?)
                .with_initialization_script(bridge::start_script(&self.server, &ENGINE))
                .with_initialization_script(&bar)
                .with_initialization_script(&own)
                .with_document_title_changed_handler(move |title| guard.tell(FromPage::Title(title)))
                .with_background_color(BACKGROUND)
                // The browser's own: search in the page, print, view the source.
                .with_browser_accelerator_keys(self.devtools)
                .with_general_autofill_enabled(false)
                .with_focused(false)
                .with_devtools(self.devtools)
                .build(&Inside(self.window))
        })?;
        self.watch(&view)?;
        // The window has its bar before there is any page in it.
        view.evaluate_script(&(own + &bar))?;
        Ok(view)
    }

    /// Before the first address is opened.
    fn watch(self: &Rc<Guard>, view: &WebView) -> Result<()> {
        let (web, controller) = (view.webview(), view.controller());
        let (fills, closes, keys, renews) = (self.clone(), self.clone(), self.clone(), self.clone());
        let token = &mut 0;
        // SAFETY: each handler takes what its event gives, and they all go with the view. The settings are plain values.
        unsafe {
            // The ninth is the first whose pages can have a bar to take the window by. wry switches that on.
            let settings = web.Settings()?.cast::<ICoreWebView2Settings9>()?;
            settings.SetUserAgent(&HSTRING::from(user_agent(&text(|it| settings.UserAgent(it))?)))?;
            settings.SetAreDefaultScriptDialogsEnabled(false)?;
            settings.SetIsBuiltInErrorPageEnabled(false)?;
            settings.SetAreHostObjectsAllowed(false)?;
            settings.SetIsReputationCheckingRequired(false)?;
            web.add_NavigationStarting(&NavigationStartingEventHandler::create(on(self, Guard::wants_to_go)), token)?;
            web.add_FrameNavigationStarting(&NavigationStartingEventHandler::create(on(self, Guard::frame_wants_to_go)), token)?;
            web.add_NewWindowRequested(&NewWindowRequestedEventHandler::create(on(self, Guard::wants_a_window)), token)?;
            web.AddWebResourceRequestedFilter(w!("*"), COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT)?;
            web.add_WebResourceRequested(&WebResourceRequestedEventHandler::create(on(self, Guard::asks_a_server)), token)?;
            web.add_ContentLoading(&ContentLoadingEventHandler::create(on(self, Guard::is_there)), token)?;
            web.add_SourceChanged(&SourceChangedEventHandler::create(on(self, Guard::is_elsewhere)), token)?;
            web.add_NavigationCompleted(&NavigationCompletedEventHandler::create(on(self, Guard::is_complete)), token)?;
            web.add_WebMessageReceived(&WebMessageReceivedEventHandler::create(on(self, Guard::hears)), token)?;
            web.add_PermissionRequested(&PermissionRequestedEventHandler::create(on(self, Guard::wants_a_right)), token)?;
            web.add_ScriptDialogOpening(&ScriptDialogOpeningEventHandler::create(on(self, Guard::asks)), token)?;
            web.add_ProcessFailed(&ProcessFailedEventHandler::create(on(self, Guard::has_failed)), token)?;
            let web = web.cast::<ICoreWebView2_18>()?;
            web.add_DownloadStarting(&DownloadStartingEventHandler::create(on(self, Guard::asks_where_to)), token)?;
            web.add_ContextMenuRequested(&ContextMenuRequestedEventHandler::create(on(self, Guard::opens_a_menu)), token)?;
            web.add_BasicAuthenticationRequested(&BasicAuthenticationRequestedEventHandler::create(on(self, Guard::wants_a_password)), token)?;
            web.add_LaunchingExternalUriScheme(&LaunchingExternalUriSchemeEventHandler::create(on(self, Guard::starts_a_program)), token)?;
            // These say nothing but that it happened.
            web.add_ContainsFullScreenElementChanged(
                &ContainsFullScreenElementChangedEventHandler::create(Box::new(move |view, _| {
                    let Some(view) = view else { return Ok(()) };
                    fills.tell(FromPage::FullScreen(value(|it| view.ContainsFullScreenElement(it))?.as_bool()));
                    Ok(())
                })),
                token,
            )?;
            web.add_WindowCloseRequested(
                &WindowCloseRequestedEventHandler::create(Box::new(move |_, _| {
                    closes.ended(true);
                    Ok(())
                })),
                token,
            )?;
            controller.add_AcceleratorKeyPressed(
                &AcceleratorKeyPressedEventHandler::create(Box::new(move |_, pressed| pressed.map_or(Ok(()), |pressed| keys.pressed(&pressed)))),
                token,
            )?;
            view.environment().add_NewBrowserVersionAvailable(
                &NewBrowserVersionAvailableEventHandler::create(Box::new(move |_, _| {
                    renews.tell(FromPage::NewEngine);
                    Ok(())
                })),
                token,
            )
        }
    }

    // ── Where a page may go ──

    fn wants_to_go(self: &Rc<Guard>, _: &ICoreWebView2, wish: &ICoreWebView2NavigationStartingEventArgs) -> Result<()> {
        // SAFETY: reads what the browser says about the wish.
        let address = text(|it| unsafe { wish.Uri(it) })?;
        // That is how the app's own page comes. No page can open such an address in the window by itself.
        if self.notice.borrow().is_some() && address.starts_with("data:text/html") {
            return Ok(());
        }
        // SAFETY: the same.
        let clicked = value(|it| unsafe { wish.IsUserInitiated(it) })?;
        let way = trust::way(&address, Place::Window, false, &self.server, self.at_home.get() && !is_again(wish));
        if way == Way::Open {
            self.refused.take();
            self.address.replace(address);
            return Ok(());
        }
        self.refused.replace(address.clone());
        match way {
            // Without a click a page could open one address after another.
            Way::Leave if clicked.as_bool() => self.tell(FromPage::Leaves(address)),
            Way::Moved => self.tell(FromPage::Moved(address)),
            Way::Servers => self.tell(FromPage::Asks(Ask::Servers)),
            Way::Leave | Way::Open | Way::Save | Way::Nowhere => {}
        }
        // SAFETY: the answer to the wish, given once.
        unsafe { wish.SetCancel(true) }
    }

    /// The browser may ask for an address while it still waits for the answer of `wants_to_go`. A link that is good for one
    /// time would be used up by that, before it opens in the person's own browser.
    fn asks_a_server(self: &Rc<Guard>, view: &ICoreWebView2, what: &ICoreWebView2WebResourceRequestedEventArgs) -> Result<()> {
        // SAFETY: reads where the request goes, and answers in the place of that server.
        unsafe {
            let request = what.Request()?;
            let address = text(|it| request.Uri(it))?;
            if same_request(&address, &self.refused.borrow()) {
                let environment = view.cast::<ICoreWebView2_2>()?.Environment()?;
                what.SetResponse(&environment.CreateWebResourceResponse(None, 204, w!("Not here"), w!(""))?)?;
            }
        }
        Ok(())
    }

    fn frame_wants_to_go(self: &Rc<Guard>, _: &ICoreWebView2, wish: &ICoreWebView2NavigationStartingEventArgs) -> Result<()> {
        // SAFETY: reads what the browser says about the wish.
        let address = text(|it| unsafe { wish.Uri(it) })?;
        let stays = trust::way(&address, Place::Frame, false, &self.server, true) == Way::Open;
        // SAFETY: the answer to the wish, given once.
        unsafe { wish.SetCancel(!stays) }
    }

    /// A new window is never ours, and only a click opens the browser.
    fn wants_a_window(self: &Rc<Guard>, _: &ICoreWebView2, wish: &ICoreWebView2NewWindowRequestedEventArgs) -> Result<()> {
        // SAFETY: reads what the browser says about the wish, and answers it.
        let (address, clicked) = unsafe {
            wish.SetHandled(true)?;
            (text(|it| wish.Uri(it))?, value(|it| wish.IsUserInitiated(it))?)
        };
        let way = trust::way(&address, Place::NewWindow, false, &self.server, self.at_home.get());
        if clicked.as_bool() && way == Way::Leave {
            self.tell(FromPage::Leaves(address));
        }
        Ok(())
    }

    /// What may leave has left by now (`wants_to_go`). Nothing else starts a program.
    fn starts_a_program(self: &Rc<Guard>, _: &ICoreWebView2, wish: &ICoreWebView2LaunchingExternalUriSchemeEventArgs) -> Result<()> {
        // SAFETY: the answer to the wish, given once.
        unsafe { wish.SetCancel(true) }
    }

    // ── What is there ──

    fn is_there(self: &Rc<Guard>, view: &ICoreWebView2, what: &ICoreWebView2ContentLoadingEventArgs) -> Result<()> {
        // SAFETY: reads what the browser says about the page.
        let (address, failed, number) =
            unsafe { (text(|it| view.Source(it))?, value(|it| what.IsErrorPage(it))?, value(|it| what.NavigationId(it))?) };
        let at_home = !failed.as_bool() && trust::same_origin(&address, &self.server);
        self.at_home.set(at_home);
        self.arrives.set(at_home || failed.as_bool());
        self.came_with.set(number);
        Ok(())
    }

    /// Also without a new page: the website goes from one of its places to another.
    fn is_elsewhere(self: &Rc<Guard>, view: &ICoreWebView2, _: &ICoreWebView2SourceChangedEventArgs) -> Result<()> {
        // SAFETY: reads where the page is.
        let address = text(|it| unsafe { view.Source(it) })?;
        if trust::same_origin(&address, &self.server) {
            self.address.replace(address);
        }
        Ok(())
    }

    /// The word of `own_script`, or the browser's when everything is loaded. The first one counts.
    fn has_come(&self, view: &ICoreWebView2, status: u16) {
        if !self.arrives.take() {
            return;
        }
        if status >= 500 {
            return self.has_not_come(view, Why::Busy(status));
        }
        self.notice.take();
        self.tell(FromPage::Opened);
    }

    fn has_not_come(&self, view: &ICoreWebView2, why: Why) {
        self.stays_away(view);
        self.tell(FromPage::Failed { why, address: self.address.borrow().clone() });
    }

    /// An empty page has taken the place of the app's own one, which still says what is wrong.
    fn stays_away(&self, view: &ICoreWebView2) {
        self.arrives.set(false);
        self.at_home.set(false);
        if let Some(notice) = self.notice.borrow().clone() {
            // SAFETY: as in `Website::notice`.
            let _ = unsafe { view.NavigateToString(&HSTRING::from(notice)) };
        }
    }

    fn is_complete(self: &Rc<Guard>, view: &ICoreWebView2, what: &ICoreWebView2NavigationCompletedEventArgs) -> Result<()> {
        // SAFETY: reads what the browser says about the page.
        let (good, number, error, status) = unsafe {
            let status = what.cast::<ICoreWebView2NavigationCompletedEventArgs2>()?;
            (
                value(|it| what.IsSuccess(it))?,
                value(|it| what.NavigationId(it))?,
                value(|it| what.WebErrorStatus(it))?,
                value(|it| status.HttpStatusCode(it))?,
            )
        };
        // Otherwise something else was asked for, or a file came: the page from before is still there.
        if number != self.came_with.get() {
            return Ok(());
        }
        // A page on which no script ran, or that says "not found": it is there. So is an answer without a page.
        if good.as_bool() || status >= 400 {
            self.has_come(view, status.try_into().unwrap_or(200));
        } else if error == COREWEBVIEW2_WEB_ERROR_STATUS_UNKNOWN {
            self.find_out(view);
        } else if let Some(why) = why(error) {
            self.has_not_come(view, why);
        }
        Ok(())
    }

    /// The browser has no name for a closed port, for a port it doesn't use, and for a server without https. So the app
    /// looks itself.
    fn find_out(self: &Rc<Guard>, view: &ICoreWebView2) {
        let (guard, address) = (self.clone(), self.address.borrow().clone());
        let port = Url::parse(&address).ok().and_then(|url| url.port_or_known_default());
        if port.is_some_and(|port| NO_BROWSER_USES.contains(&port)) {
            return self.has_not_come(view, Why::Refused);
        }
        if !address.starts_with("https:") {
            return self.has_not_come(view, Why::Unreachable);
        }
        // To look takes some seconds, and nobody should sit before an empty page for that long each time.
        self.stays_away(view);
        let asked = address.clone();
        let look = move || match system::get(&asked) {
            Err(NoReply::NotHttps) => Why::NotHttps,
            Err(NoReply::Certificate) => Why::Certificate,
            // Also when it answers by now: the next try will show it.
            _ => Why::Unreachable,
        };
        system::aside(look, move |why| {
            // It may have come in the meantime.
            if !guard.at_home.get() {
                guard.tell(FromPage::Failed { why, address });
            }
        });
    }

    fn has_failed(self: &Rc<Guard>, view: &ICoreWebView2, what: &ICoreWebView2ProcessFailedEventArgs) -> Result<()> {
        // SAFETY: reads which process it is.
        match value(|it| unsafe { what.ProcessFailedKind(it) })? {
            COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => self.ended(true),
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => self.ended(false),
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE => self.hangs(view),
            // The browser starts these again by itself.
            _ => {}
        }
        Ok(())
    }

    fn ended(&self, with_its_view: bool) {
        self.at_home.set(false);
        self.silent.set(false);
        if with_its_view {
            self.gone.set(true);
            // Nobody will hear of them again.
            for file in self.files.take() {
                self.tell(FromPage::Download { id: file.id, step: Step::Ends(downloads::State::Interrupted) });
            }
        }
        // Nobody waits for the answer to its question any more.
        system::end_question(self.window);
        self.tell(FromPage::Ended);
    }

    /// The browser says that a page hangs, more than once, but not that it goes on. So the page is asked something.
    fn hangs(self: &Rc<Guard>, view: &ICoreWebView2) {
        if self.silent.replace(true) {
            return;
        }
        self.tell(FromPage::Silent(true));
        let guard = self.clone();
        let answered = ExecuteScriptCompletedHandler::create(Box::new(move |result, _| {
            if result.is_ok() && guard.silent.take() {
                guard.tell(FromPage::Silent(false));
            }
            Ok(())
        }));
        // SAFETY: the handler takes what this call gives.
        let _ = unsafe { view.ExecuteScript(w!("0"), &answered) };
    }

    // ── What a page asks for ──

    /// Comes from the page in the window only. What a frame says has an event of its own.
    fn hears(self: &Rc<Guard>, view: &ICoreWebView2, what: &ICoreWebView2WebMessageReceivedEventArgs) -> Result<()> {
        // SAFETY: reads what was said, and who said it, by the browser's own word.
        let (said, address) = unsafe { (text(|it| what.TryGetWebMessageAsString(it))?, text(|it| what.Source(it))?) };
        if let Some(status) = said.strip_prefix("there ").filter(|_| trust::same_origin(&address, &self.server)) {
            self.has_come(view, status.parse().unwrap_or(200));
        } else if let Some(ask) = bridge::asked(&said, &Sender { origin: &address, main_frame: true }, &self.server) {
            self.tell(FromPage::Asks(ask));
        }
        Ok(())
    }

    fn wants_a_right(self: &Rc<Guard>, _: &ICoreWebView2, wish: &ICoreWebView2PermissionRequestedEventArgs) -> Result<()> {
        // SAFETY: reads what the browser says about the wish.
        let (asking, kind) = unsafe { (text(|it| wish.Uri(it))?, value(|it| wish.PermissionKind(it))?) };
        let allowed = trust::allowed(right(kind), &asking, &self.server);
        let answer = if allowed { COREWEBVIEW2_PERMISSION_STATE_ALLOW } else { COREWEBVIEW2_PERMISSION_STATE_DENY };
        // SAFETY: the answer to the wish, given once.
        unsafe {
            // The browser remembers only a yes: without that the page doesn't get the names of the microphones.
            wish.cast::<ICoreWebView2PermissionRequestedEventArgs3>()?.SetSavesInProfile(allowed)?;
            wish.SetState(answer)
        }
    }

    /// The browser would ask for a name and a password in its own words, whatever server it is for.
    fn wants_a_password(self: &Rc<Guard>, _: &ICoreWebView2, wish: &ICoreWebView2BasicAuthenticationRequestedEventArgs) -> Result<()> {
        // SAFETY: the answer to the wish, given once.
        unsafe { wish.SetCancel(true) }
    }

    fn asks(self: &Rc<Guard>, _: &ICoreWebView2, question: &ICoreWebView2ScriptDialogOpeningEventArgs) -> Result<()> {
        // SAFETY: reads what the browser says about the question.
        let (asking, kind, words) =
            unsafe { (text(|it| question.Uri(it))?, value(|it| question.Kind(it))?, text(|it| question.Message(it))?) };
        if kind == COREWEBVIEW2_SCRIPT_DIALOG_KIND_BEFOREUNLOAD {
            // No page keeps anybody from leaving.
            // SAFETY: the answer, given once.
            return unsafe { question.Accept() };
        }
        // Without an answer it is "no". The website never asks for a text, so Zekktris has no dialog for that.
        if !trust::same_origin(&asking, &self.server) || kind == COREWEBVIEW2_SCRIPT_DIALOG_KIND_PROMPT {
            return Ok(());
        }
        // SAFETY: the page waits until this is completed, which happens exactly once: `system` promises it.
        let later = unsafe { question.GetDeferral()? };
        let (guard, question) = (self.clone(), question.clone());
        self.waits.set(true);
        let answer = self.waiting(move |yes: bool| {
            // SAFETY: as above.
            unsafe {
                if yes {
                    let _ = question.Accept();
                }
                let _ = later.Complete();
            }
            guard.waits.set(false);
            system::give_the_keyboard(guard.window);
        });
        if kind == COREWEBVIEW2_SCRIPT_DIALOG_KIND_CONFIRM {
            system::page_asks(self.window, &words, answer);
        } else {
            system::page_says(self.window, &words, || answer(true));
        }
        Ok(())
    }

    /// Reports that the page waits for a person, until the answer is there.
    fn waiting<A>(self: &Rc<Guard>, answer: impl FnOnce(A) + 'static) -> impl FnOnce(A) + 'static {
        let guard = self.clone();
        guard.tell(FromPage::Waits(true));
        move |it| {
            guard.tell(FromPage::Waits(false));
            answer(it);
        }
    }

    fn opens_a_menu(self: &Rc<Guard>, view: &ICoreWebView2, menu: &ICoreWebView2ContextMenuRequestedEventArgs) -> Result<()> {
        if self.devtools { Ok(()) } else { fill_the_menu(view, menu) }
    }

    fn pressed(&self, what: &ICoreWebView2AcceleratorKeyPressedEventArgs) -> Result<()> {
        // SAFETY: reads which key it is and which ones are held.
        let (kind, key, state, held) = unsafe {
            (
                value(|it| what.KeyEventKind(it))?,
                value(|it| what.VirtualKey(it))?,
                value(|it| what.PhysicalKeyStatus(it))?,
                [VK_CONTROL, VK_MENU, VK_SHIFT].map(|key| GetKeyState(key.0.into()) < 0),
            )
        };
        let key = VIRTUAL_KEY(key as u16);
        if let Some(command) = for_windows(key)
            && kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
        {
            system::pass_on(self.window, command);
        }
        let Some(key) = meant(key, held, self.at_home.get()) else { return Ok(()) };
        // SAFETY: the answer, given once.
        unsafe { what.SetHandled(true)? };
        let steps = matches!(key, Key::Larger | Key::Smaller);
        // A key that is held is pressed again and again.
        if kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN && (steps || !state.WasKeyDown.as_bool()) {
            self.tell(FromPage::Pressed(key));
        }
        Ok(())
    }

    // ── Files ──

    fn asks_where_to(self: &Rc<Guard>, _: &ICoreWebView2, file: &ICoreWebView2DownloadStartingEventArgs) -> Result<()> {
        // SAFETY: reads what the browser says about the file. Its own list of files isn't shown.
        let (download, address, suggested, total) = unsafe {
            file.SetHandled(true)?;
            let download = file.DownloadOperation()?;
            let total = value(|it| download.TotalBytesToReceive(it))?;
            let address = text(|it| download.Uri(it))?;
            (download, address, PathBuf::from(text(|it| file.ResultFilePath(it))?), total)
        };
        if trust::way(&address, Place::Frame, true, &self.server, true) != Way::Save {
            // SAFETY: the answer, given once.
            return unsafe { file.SetCancel(true) };
        }
        // SAFETY: reads a number.
        if value(|it| unsafe { download.InterruptReason(it) })? != COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_NONE {
            return match self.goes_on(&address, &download) {
                Some((id, target)) => self.take_care_of(id, &target, &download, file),
                // SAFETY: the answer, given once.
                None => unsafe { file.SetCancel(true) },
            };
        }
        let id = self.files_so_far.get() + 1;
        self.files_so_far.set(id);
        let name = suggested.file_name().unwrap_or_default().to_string_lossy().into_owned();
        let begins = Step::Begins(File { name, received: 0, total: total.try_into().unwrap_or(0) });
        // SAFETY: the file waits until this is completed, which happens exactly once: `system` promises it.
        let later = unsafe { file.GetDeferral()? };
        let (guard, file) = (self.clone(), file.clone());
        let chosen = self.waiting(move |target: Option<PathBuf>| {
            guard.tell(FromPage::Download { id, step: begins });
            if let Some(target) = target.filter(|target| guard.take_care_of(id, target, &download, &file).is_ok()) {
                guard.files.borrow_mut().push(Saving { id, address, target, downloads: vec![download], patience: Patience::default() });
            } else {
                // SAFETY: the answer, given once.
                let _ = unsafe { file.SetCancel(true) };
                guard.tell(FromPage::Download { id, step: Step::Ends(downloads::State::Cancelled) });
            }
            // SAFETY: as above.
            let _ = unsafe { later.Complete() };
        });
        system::save_as(self.window, &suggested, chosen);
        Ok(())
    }

    /// When the line breaks the browser asks for the file again by itself, a few times, and each time that comes as a new
    /// one. It knows then why the line broke, and both tell of the same bytes. So nobody is asked again where it goes.
    fn goes_on(&self, address: &str, download: &ICoreWebView2DownloadOperation) -> Option<(u64, PathBuf)> {
        let is_it = |file: &&Saving| file.address == address && received(file.newest()) == received(download);
        let same: Vec<u64> = self.files.borrow().iter().filter(is_it).map(|file| file.id).collect();
        let [id] = same[..] else {
            // The same file twice, and both lines broke at once. Nobody can tell which one this is, and with the wrong name
            // it would write over the other.
            same.into_iter().for_each(|id| self.file_ends(id, downloads::State::Interrupted));
            return None;
        };
        let mut files = self.files.borrow_mut();
        let file = files.iter_mut().find(|file| file.id == id)?;
        file.downloads.push(download.clone());
        Some((id, file.target.clone()))
    }

    /// The browser lets it grow under another name. A file with the same name isn't touched until it is whole.
    fn take_care_of(
        self: &Rc<Guard>,
        id: u64,
        target: &Path,
        download: &ICoreWebView2DownloadOperation,
        file: &ICoreWebView2DownloadStartingEventArgs,
    ) -> Result<()> {
        let guard = self.clone();
        let changed = StateChangedEventHandler::create(Box::new(move |download, _| download.map_or(Ok(()), |download| guard.file_changed(id, &download))));
        // SAFETY: the handler takes what the event gives, and goes with the download.
        unsafe {
            file.SetResultFilePath(&HSTRING::from(target))?;
            download.add_StateChanged(&changed, &mut 0)
        }
    }

    fn look_at_files(&self) {
        let mut given_up = vec![];
        for file in self.files.borrow_mut().iter_mut() {
            let download = file.newest();
            // SAFETY: reads a number. A size that nobody knows is below zero.
            let total = value(|it| unsafe { download.TotalBytesToReceive(it) }).unwrap_or(0).try_into().unwrap_or(0);
            let received = received(download);
            self.tell(FromPage::Download { id: file.id, step: Step::Grew { received, total } });
            if file.patience.is_over(received, total) {
                given_up.push(file.id);
            }
        }
        // When two lines break at once, the browser now and then goes on with one of the files and forgets the other.
        for id in given_up {
            self.file_ends(id, downloads::State::Interrupted);
        }
    }

    fn file_changed(&self, id: u64, download: &ICoreWebView2DownloadOperation) -> Result<()> {
        // SAFETY: reads how it goes.
        let how = match value(|it| unsafe { download.State(it) })? {
            COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED => downloads::State::Completed,
            COREWEBVIEW2_DOWNLOAD_STATE_INTERRUPTED => downloads::State::Interrupted,
            _ => return Ok(()),
        };
        // How much has come in the end.
        self.look_at_files();
        self.file_ends(id, how);
        Ok(())
    }

    /// Told once: an interrupted one changes again when it is cleared away. Nobody can go on with it later.
    fn file_ends(&self, id: u64, how: downloads::State) {
        let Some(file) = self.files.borrow_mut().extract_if(.., |file| file.id == id).next() else { return };
        self.tell(FromPage::Download { id, step: Step::Ends(how) });
        if how == downloads::State::Interrupted {
            file.clear();
        }
    }
}

/// What stands behind the `#` is never sent.
fn same_request(a: &str, b: &str) -> bool {
    a.split('#').next() == b.split('#').next()
}

fn received(download: &ICoreWebView2DownloadOperation) -> u64 {
    // SAFETY: reads a number.
    value(|it| unsafe { download.BytesReceived(it) }).ok().and_then(|n: i64| n.try_into().ok()).unwrap_or(0)
}

// ── The browser's words, in ours ──

/// The server knows the app by `zekktris-desktop`, in small letters.
fn user_agent(browser: &str) -> String {
    format!("{browser} zekktris-desktop/{}", env!("CARGO_PKG_VERSION"))
}

/// Newer than the list in `webview2-com`.
const LOCAL_NETWORK: COREWEBVIEW2_PERMISSION_KIND = COREWEBVIEW2_PERMISSION_KIND(14);

fn right(kind: COREWEBVIEW2_PERMISSION_KIND) -> Right {
    match kind {
        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE | COREWEBVIEW2_PERMISSION_KIND_CAMERA => Right::MicrophoneOrCamera,
        COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS => Right::Notifications,
        COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ => Right::ReadClipboard,
        COREWEBVIEW2_PERMISSION_KIND_GEOLOCATION => Right::Location,
        COREWEBVIEW2_PERMISSION_KIND_MULTIPLE_AUTOMATIC_DOWNLOADS => Right::SaveFiles,
        LOCAL_NETWORK => Right::LocalNetwork,
        _ => Right::Other,
    }
}

/// Ports that belong to something else than web pages: the browser opens none there. The list is Chromium's
/// (`net/base/port_util.cc`).
#[rustfmt::skip]
const NO_BROWSER_USES: [u16; 81] = [
    0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109,
    110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531,
    532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061,
    6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080,
];

/// Why a page didn't come. `None`: nothing is wrong, something else was opened instead, or the guard said no.
fn why(error: COREWEBVIEW2_WEB_ERROR_STATUS) -> Option<Why> {
    Some(match error {
        COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED => return None,
        COREWEBVIEW2_WEB_ERROR_STATUS_DISCONNECTED => Why::Offline,
        COREWEBVIEW2_WEB_ERROR_STATUS_SERVER_UNREACHABLE
        | COREWEBVIEW2_WEB_ERROR_STATUS_TIMEOUT
        | COREWEBVIEW2_WEB_ERROR_STATUS_CANNOT_CONNECT
        | COREWEBVIEW2_WEB_ERROR_STATUS_HOST_NAME_NOT_RESOLVED => Why::Unreachable,
        COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_COMMON_NAME_IS_INCORRECT
        | COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_EXPIRED
        | COREWEBVIEW2_WEB_ERROR_STATUS_CLIENT_CERTIFICATE_CONTAINS_ERRORS
        | COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_REVOKED
        | COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_IS_INVALID => Why::Certificate,
        other => Why::Other(other.0.into()),
    })
}

// ── The right mouse button ──

/// What the right mouse button can offer.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Offer {
    /// The browser's own entry at this place: it knows itself what to do.
    Its(usize),
    /// The browser has other words, but nothing for somebody's name, which is right as it is.
    Learn,
    /// Where the browser has none of its own.
    SelectAll,
    Line,
}

/// The same in the same order as in the Electron app: something for whoever writes or has selected a text, and nothing for
/// anybody else. `names`: what the browser would offer, by its own names.
fn offers(names: &[String], is_field: bool, is_selected: bool) -> Vec<Offer> {
    let its = |name: &'static str| names.iter().enumerate().filter(move |(_, is)| *is == name).map(|(at, _)| Offer::Its(at));
    let mut menu: Vec<_> = its("spellcheck").collect();
    if !menu.is_empty() {
        menu.extend([Offer::Line, Offer::Learn, Offer::Line]);
    }
    let all = its("selectAll").next().unwrap_or(Offer::SelectAll);
    if is_field {
        menu.extend(["cut", "copy", "paste"].into_iter().flat_map(its));
        menu.extend([Offer::Line, all]);
    } else if is_selected {
        menu.extend(its("copy"));
        menu.push(all);
    }
    menu
}

/// Takes everything out of the browser's menu and puts in what the app offers.
fn fill_the_menu(view: &ICoreWebView2, menu: &ICoreWebView2ContextMenuRequestedEventArgs) -> Result<()> {
    // SAFETY: reads what is under the mouse, and changes the list before it is shown.
    unsafe {
        let under_it = menu.ContextMenuTarget()?;
        let (is_field, is_selected) = (value(|it| under_it.IsEditable(it))?, value(|it| under_it.HasSelection(it))?);
        let (list, mut its, mut names) = (menu.MenuItems()?, vec![], vec![]);
        for _ in 0..value(|it| list.Count(it))? {
            let entry = list.GetValueAtIndex(0)?;
            list.RemoveValueAtIndex(0)?;
            names.push(text(|it| entry.Name(it))?);
            its.push(entry);
        }
        let offers = offers(&names, is_field.as_bool(), is_selected.as_bool());
        #[cfg(feature = "stand-in")]
        crate::stand_in::note(format!("Offers({})", offers.iter().map(|offer| called(*offer, &names)).collect::<Vec<_>>().join(" ")));
        for (at, offer) in offers.iter().enumerate() {
            let entry = match offer {
                Offer::Its(place) => its[*place].clone(),
                Offer::Learn => {
                    let word = text(|it| under_it.SelectionText(it))?;
                    own_entry(view, w!("Add to dictionary"), move |_| system::learn(&word, &language()))?
                }
                Offer::SelectAll => own_entry(view, w!("Select all"), |view| {
                    let _ = view.ExecuteScript(w!("document.execCommand('selectAll')"), None);
                })?,
                Offer::Line => maker(view)?.CreateContextMenuItem(w!(""), None, COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SEPARATOR)?,
            };
            list.InsertValueAtIndex(at as u32, &entry)?;
        }
        menu.SetHandled(offers.is_empty())
    }
}

fn maker(view: &ICoreWebView2) -> Result<ICoreWebView2Environment9> {
    // SAFETY: asks the view for what made it.
    unsafe { view.cast::<ICoreWebView2_2>()?.Environment()?.cast() }
}

/// An entry of the app's own. `does` goes with it.
fn own_entry(view: &ICoreWebView2, label: PCWSTR, does: impl Fn(&ICoreWebView2) + 'static) -> Result<ICoreWebView2ContextMenuItem> {
    let on = view.clone();
    let chosen = CustomItemSelectedEventHandler::create(Box::new(move |_, _| {
        does(&on);
        Ok(())
    }));
    // SAFETY: the label lives until the call is over, and the entry keeps what hangs on it.
    unsafe {
        let entry = maker(view)?.CreateContextMenuItem(label, None, COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_COMMAND)?;
        entry.add_CustomItemSelected(&chosen, &mut 0)?;
        Ok(entry)
    }
}

/// What a test reads.
#[cfg(any(test, feature = "stand-in"))]
fn called(offer: Offer, names: &[String]) -> &str {
    match offer {
        Offer::Its(place) => &names[place],
        Offer::Learn => "learn",
        Offer::SelectAll => "all",
        Offer::Line => "-",
    }
}

/// Keys that some keyboards have: Windows opens its search or the browser. WebView2 takes them for a browser's own and drops
/// them.
fn for_windows(key: VIRTUAL_KEY) -> Option<APPCOMMAND_ID> {
    match key {
        VK_BROWSER_SEARCH => Some(APPCOMMAND_BROWSER_SEARCH),
        VK_BROWSER_HOME => Some(APPCOMMAND_BROWSER_HOME),
        _ => None,
    }
}

/// What somebody wants who presses this key, as in the Electron app. Whatever isn't here belongs to the website. `held`:
/// Ctrl, Alt and Shift. The first two together write letters on many keyboards. `at_home`: the website is there. It gets F5
/// like any other key, because a reload would end a call.
fn meant(key: VIRTUAL_KEY, held: [bool; 3], at_home: bool) -> Option<Key> {
    Some(match (key, held) {
        (VK_F5, [false, false, false]) if !at_home => Key::Reload,
        (VK_R, [true, false, _]) => Key::Reload,
        (VK_F11, [false, false, false]) => Key::FullScreen,
        (VK_W, [true, false, false]) => Key::Close,
        (VK_M, [true, false, false]) => Key::Minimize,
        // The plus is above another sign on many keyboards, and the zero on some.
        (VK_OEM_PLUS | VK_ADD, [true, false, _]) => Key::Larger,
        (VK_OEM_MINUS | VK_SUBTRACT, [true, false, false]) => Key::Smaller,
        (VK_0 | VK_NUMPAD0, [true, false, _]) => Key::Normal,
        _ => return None,
    })
}

// ── The window in which somebody chooses a server ──

/// It only ever shows the app's own page. Its messages come to it alone, so the website can't speak here.
pub struct ServerPage {
    view: WebView,
}

impl ServerPage {
    pub fn new(
        window: &Window,
        server: &str,
        moved: Option<&Moved>,
        theme: &Theme,
        tell: impl Fn(ServerAsk) + 'static,
    ) -> wry::Result<ServerPage> {
        let view = patiently(|| {
            clear(system::handle(window));
            WebViewBuilder::new()
                .with_environment(environment(server)?)
                .with_incognito(true)
                .with_initialization_script(bridge::server_script(server, moved, &ENGINE))
                .with_initialization_script(bridge::bar_script(bridge::ONLY_CLOSE, theme, &ENGINE))
                .with_html(bridge::SERVER_PAGE)
                .with_navigation_handler(|address| address.starts_with("data:text/html"))
                .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
                .with_background_color(BACKGROUND)
                .with_browser_accelerator_keys(false)
                .with_general_autofill_enabled(false)
                .with_focused(false)
                .with_devtools(false)
                .build(window)
        })?;
        let hears = WebMessageReceivedEventHandler::create(Box::new(move |_, what| {
            let Some(what) = what else { return Ok(()) };
            // SAFETY: reads what was said.
            if let Some(ask) = bridge::server_asked(&text(|it| unsafe { what.TryGetWebMessageAsString(it) })?) {
                tell(ask);
            }
            Ok(())
        }));
        let menu = ContextMenuRequestedEventHandler::create(Box::new(|view, menu| match (view, menu) {
            (Some(view), Some(menu)) => fill_the_menu(&view, &menu),
            _ => Ok(()),
        }));
        // SAFETY: each handler takes what its event gives, and goes with the view.
        unsafe {
            view.webview().add_WebMessageReceived(&hears, &mut 0)?;
            view.webview().cast::<ICoreWebView2_11>()?.add_ContextMenuRequested(&menu, &mut 0)?;
        }
        Ok(ServerPage { view })
    }

    pub fn failed(&self, why: &str) {
        let _ = self.view.evaluate_script(&bridge::failed_to_connect(why));
    }

    pub fn focus(&self) {
        let _ = self.view.focus();
    }
}

// ── For tests only ──

/// Made-up devices, and a way to ask a page something.
#[cfg(feature = "stand-in")]
mod stand_in {
    use super::*;
    use serde_json::Value;
    use std::sync::atomic::{AtomicU64, Ordering};
    use windows::Win32::Foundation::HGLOBAL;
    use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
    use windows::Win32::System::Com::{IStream, STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET};

    /// A microphone that beeps and a camera that draws. The screen is the real one, and nobody has to choose it.
    pub const SWITCHES: [&str; 3] =
        ["--use-fake-device-for-media-stream", "--auto-select-desktop-capture-source=Entire", "--mute-audio"];

    type Answer = std::result::Result<Value, String>;

    impl Website {
        pub fn ask(&self, script: &str, answer: impl FnOnce(Answer) + 'static) {
            ask(&self.view(), script, answer);
        }

        pub fn picture(&self, done: impl FnOnce(Option<Vec<u8>>) + 'static) {
            picture(&self.view(), done);
        }

        /// The number of the browser's process, for a test that ends it. The page's own is a child of that.
        pub fn process(&self) -> u32 {
            // SAFETY: reads a number.
            value(|it| unsafe { self.view().webview().BrowserProcessId(it) }).unwrap_or(0)
        }
    }

    impl ServerPage {
        pub fn ask(&self, script: &str, answer: impl FnOnce(Answer) + 'static) {
            ask(&self.view, script, answer);
        }

        pub fn picture(&self, done: impl FnOnce(Option<Vec<u8>>) + 'static) {
            picture(&self.view, done);
        }
    }

    /// It counts as a click. The answer comes as a message of the page, because the browser itself doesn't wait for a
    /// promise.
    fn ask(view: &WebView, script: &str, answer: impl FnOnce(Answer) + 'static) {
        static SO_FAR: AtomicU64 = AtomicU64::new(0);
        let name = format!("answer {} ", SO_FAR.fetch_add(1, Ordering::Relaxed));
        let whole = format!(
            "(async () => {{ const it = await ({script}\n); return {{ is: it === undefined ? null : it }} }})()
                .catch((error) => ({{ bad: String(error?.stack ?? error) }}))
                .then((said) => window.chrome.webview.postMessage('{name}' + JSON.stringify(said)))"
        );
        let (web, token) = (view.webview(), Rc::new(Cell::new(0)));
        let (answer, own) = (Cell::new(Some(answer)), token.clone());
        let hears = WebMessageReceivedEventHandler::create(Box::new(move |web, what| {
            let Some((web, what)) = web.zip(what) else { return Ok(()) };
            // SAFETY: reads what was said.
            let said = text(|it| unsafe { what.TryGetWebMessageAsString(it) })?;
            let Some(said) = said.strip_prefix(&name) else { return Ok(()) };
            // SAFETY: nobody else has this number.
            unsafe { web.remove_WebMessageReceived(own.get())? };
            if let Some(answer) = answer.take() {
                answer(read(said));
            }
            Ok(())
        }));
        let mut number = 0;
        // SAFETY: the handler takes what the event gives, and the text lives until the call is over.
        let _ = unsafe { web.add_WebMessageReceived(&hears, &mut number).and_then(|()| web.ExecuteScript(&HSTRING::from(whole), None)) };
        token.set(number);
    }

    fn read(said: &str) -> Answer {
        let said: Value = serde_json::from_str(said).map_err(|error| error.to_string())?;
        said["bad"].as_str().map_or(Ok(said["is"].clone()), |bad| Err(bad.to_owned()))
    }

    /// What the page looks like, as PNG.
    fn picture(view: &WebView, done: impl FnOnce(Option<Vec<u8>>) + 'static) {
        // SAFETY: a new place in memory, which goes with the stream.
        let Ok(stream) = (unsafe { CreateStreamOnHGlobal(HGLOBAL::default(), true) }) else { return done(None) };
        let into = stream.clone();
        let taken = CapturePreviewCompletedHandler::create(Box::new(move |result| {
            done(result.and_then(|()| bytes(&stream)).ok());
            Ok(())
        }));
        // SAFETY: the handler takes what this call gives.
        let _ = unsafe { view.webview().CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, &into, &taken) };
    }

    fn bytes(of: &IStream) -> Result<Vec<u8>> {
        let mut about = STATSTG::default();
        // SAFETY: asks how much there is, and reads as much into a place of that length.
        unsafe {
            of.Stat(&mut about, STATFLAG_NONAME)?;
            of.Seek(0, STREAM_SEEK_SET, None)?;
            let mut all = vec![0; about.cbSize as usize];
            of.Read(all.as_mut_ptr().cast(), all.len() as u32, None).ok()?;
            Ok(all)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_server_at_home_without_https_gets_a_switch_of_its_own() {
        assert!(!switches("https://chat.example.com").contains("insecure"));
        let at_home = switches("http://192.168.1.20:5550");
        assert!(at_home.contains(" --unsafely-treat-insecure-origin-as-secure=http://192.168.1.20:5550"));
        assert!(at_home.contains("--autoplay-policy=no-user-gesture-required"));
    }

    #[test]
    fn the_user_agent_names_the_app_as_the_server_knows_it() {
        let named = user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158.0 Edg/158.0");
        assert!(named.contains("Edg/158.0 zekktris-desktop/2."));
        // "Electron/" would make the website take it for the other app, and a big Z the server for a phone.
        assert!(!named.contains("Electron/") && !named.contains("Zekktris"));
    }

    #[test]
    fn a_page_gets_only_what_the_website_needs() {
        let server = "https://chat.example.com";
        let gets = |kind| trust::allowed(right(COREWEBVIEW2_PERMISSION_KIND(kind)), server, server);
        // The microphone, the camera, notifications, several files, and the computers in the house.
        assert_eq!((0..20).filter(|&kind| gets(kind)).collect::<Vec<_>>(), [1, 2, 4, 7, 14]);
    }

    #[test]
    fn a_refused_address_is_known_again_without_what_is_never_sent() {
        assert!(same_request("https://example.org/a?b=1", "https://example.org/a?b=1#c"));
        assert!(!same_request("https://example.org/a?b=1", "https://example.org/a?b=2#c"));
        assert!(!same_request("https://example.org/", ""));
    }

    #[test]
    fn a_failure_says_why_and_a_change_of_mind_is_none() {
        let why = |error| why(COREWEBVIEW2_WEB_ERROR_STATUS(error));
        assert_eq!(why(14), None);
        assert_eq!(why(11), Some(Why::Offline));
        for unreachable in [6, 7, 12, 13] {
            assert_eq!(why(unreachable), Some(Why::Unreachable), "{unreachable}");
        }
        for certificate in 1..=5 {
            assert_eq!(why(certificate), Some(Why::Certificate), "{certificate}");
        }
        assert_eq!(why(16), Some(Why::Other(16)));
    }

    #[test]
    fn the_right_mouse_button_offers_what_belongs_to_text() {
        let offered = |names: &str, is_field, is_selected| {
            let names: Vec<_> = names.split(' ').map(str::to_owned).collect();
            offers(&names, is_field, is_selected).into_iter().map(|offer| called(offer, &names).to_owned()).collect::<Vec<_>>().join(" ")
        };
        assert_eq!(offered("emoji  undo redo  cut copy paste  share  selectAll  inspectElement", true, false), "cut copy paste - selectAll");
        assert_eq!(offered("spellcheck spellcheck  cut copy paste", true, true), "spellcheck spellcheck - learn - cut copy paste - all");
        assert_eq!(offered("back reload  copy  print", false, true), "copy all");
        assert_eq!(offered("openLinkInNewWindow  saveLinkAs  copyLinkLocation", false, false), "");
    }

    #[test]
    fn keys_mean_something_only_as_they_are_known() {
        let (alone, ctrl, both) = ([false; 3], [true, false, false], [true, false, true]);
        for (key, held, is) in [
            (VK_R, ctrl, Some(Key::Reload)),
            (VK_R, both, Some(Key::Reload)),
            (VK_F11, alone, Some(Key::FullScreen)),
            (VK_W, ctrl, Some(Key::Close)),
            (VK_M, ctrl, Some(Key::Minimize)),
            (VK_ADD, ctrl, Some(Key::Larger)),
            (VK_OEM_PLUS, both, Some(Key::Larger)),
            (VK_OEM_MINUS, ctrl, Some(Key::Smaller)),
            (VK_NUMPAD0, ctrl, Some(Key::Normal)),
            // Somebody writes.
            (VK_R, alone, None),
            (VK_0, alone, None),
            // Ctrl and Alt together are the key for the third letter on a German keyboard.
            (VK_OEM_MINUS, [true, true, false], None),
            // These are the website's.
            (VK_K, ctrl, None),
            (VK_M, both, None),
            (VK_W, both, None),
            (VK_F5, alone, None),
        ] {
            assert_eq!(meant(key, held, true), is, "{key:?} {held:?}");
        }
        // Where the website isn't there, somebody asks for it with the key of every browser.
        assert_eq!(meant(VK_F5, alone, false), Some(Key::Reload));
    }
}
