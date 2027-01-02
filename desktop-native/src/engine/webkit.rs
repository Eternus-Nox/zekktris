//! Apple's web view. wry makes it and puts it into the window. What WebKit asks and reports about the website comes to
//! `Guard`, because wry's own delegates know too little: they answer every `confirm()` with "no" and say nothing of a
//! page that can't be reached.
//!
//! Everything here happens on the main thread. Nothing here may wait: a question is a sheet that answers later.

use super::Page;
use crate::system;
use block2::{DynBlock, RcBlock};
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool, NSObjectProtocol, ProtocolObject};
use objc2::{DefinedClass, MainThreadMarker, MainThreadOnly, Message, define_class, msg_send, sel};
use objc2_app_kit::NSWindow;
use objc2_foundation::{
    NSArray, NSData, NSDate, NSDefaultRunLoopMode, NSDictionary, NSError, NSHTTPURLResponse, NSNumber, NSObject,
    NSProgressReporting, NSRunLoop, NSString, NSURL, NSURLErrorDomain, NSURLErrorFailingURLErrorKey, NSURLRequest,
    NSURLResponse, NSUserDefaults, ns_string,
};
use objc2_web_kit::*;
use std::cell::{Cell, RefCell};
use std::{fs, io::Read, path::Path, path::PathBuf, time::Duration, time::Instant};
use tao::window::Window;
use wry::{NewWindowResponse, WebView, WebViewBuilder, WebViewBuilderExtDarwin, WebViewBuilderExtMacos, WebViewExtMacOS};
use zekktris_desktop::app::{FromPage, Step};
use zekktris_desktop::bridge::{self, Ask, Engine, Moved, Sender, ServerAsk, Word};
use zekktris_desktop::config::Theme;
use zekktris_desktop::downloads::{self, File};
use zekktris_desktop::notice::Why;
use zekktris_desktop::trust::{self, Place, Right, Way};

const ENGINE: Engine = Engine {
    send: "(text) => window.webkit.messageHandlers.zekktris.postMessage(text)",
    // A passkey belongs to a web address, and Apple lets only real browsers ask for those of every address.
    missing: &["PublicKeyCredential"],
    plain_http_for_text_only: true,
    shares_sound: false,
    grips: false,
};

/// How high the bar is that each page draws for itself. Here the system does.
pub const OWN_BAR: f64 = 0.0;

/// What is seen before the first picture: the website's own background.
const BACKGROUND: wry::RGBA = (0x0e, 0x14, 0x22, 0xff);

// ── The website ──

pub struct Website {
    view: WebView,
    guard: Retained<Guard>,
}

impl Website {
    /// Opens nothing yet.
    pub fn new(window: &Window, server: &str, _: &Theme, devtools: bool, tell: impl Fn(FromPage) + Clone + 'static) -> wry::Result<Website> {
        let mtm = MainThreadMarker::new().ok_or(wry::Error::NotMainThread)?;
        let config = configuration(mtm);
        let (of, say) = (server.to_owned(), tell.clone());
        listen(&config, move |text, sender| {
            if let Some(ask) = bridge::asked(text, sender, &of) {
                say(FromPage::Asks(ask));
            }
        });
        let titled = tell.clone();
        let view = WebViewBuilder::new()
            .with_webview_configuration(config)
            .with_initialization_script(bridge::start_script(server, &ENGINE))
            .with_initialization_script_for_main_only(bridge::RIGHT_CLICK, false)
            .with_document_title_changed_handler(move |title| titled(FromPage::Title(title)))
            .with_background_color(BACKGROUND)
            .with_allow_link_preview(false)
            .with_focused(false)
            .with_devtools(devtools)
            .build(window)?;
        let guard = Guard::new(server, Box::new(tell), mtm);
        let web = view.webview();
        open_behind_others(&web);
        #[cfg(feature = "stand-in")]
        stand_in::quiet(&web);
        // SAFETY: the guard has every method these delegates must have. The view only points to it, so it lives in
        // `Website`, beside the view.
        unsafe {
            web.setNavigationDelegate(Some(ProtocolObject::from_ref(&*guard)));
            web.setUIDelegate(Some(ProtocolObject::from_ref(&*guard)));
        }
        Ok(Website { view, guard })
    }
}

impl Page for Website {
    fn open(&self, address: &str) {
        let Some(url) = NSURL::URLWithString(&NSString::from_str(address)) else { return };
        // SAFETY: a request for a web address; loading it is what the view is for.
        unsafe { self.view.webview().loadRequest(&NSURLRequest::requestWithURL(&url)) };
    }

    fn notice(&self, html: &str) {
        self.guard.ivars().notice.set(true);
        // SAFETY: without a base address the page belongs to no server, so it gets no rights and no bridge.
        unsafe { self.view.webview().loadHTMLString_baseURL(&NSString::from_str(html), None) };
    }

    fn tell(&self, word: &Word) {
        let (web, script) = (self.view.webview(), NSString::from_str(&word.script()));
        // What an app runs in a page counts there as a click of the person, if it isn't said otherwise.
        if web.respondsToSelector(sel!(_evaluateJavaScriptWithoutUserGesture:completionHandler:)) {
            let nobody_waits: Option<&DynBlock<dyn Fn(*mut AnyObject, *mut NSError)>> = None;
            // SAFETY: WebKit has the method. It takes a text, and a block or nil.
            unsafe { msg_send![&*web, _evaluateJavaScriptWithoutUserGesture: &*script, completionHandler: nobody_waits] }
        } else {
            // SAFETY: nobody waits for an answer here either.
            unsafe { web.evaluateJavaScript_completionHandler(&script, None) }
        }
    }

    fn zoom(&self, factor: f64) {
        // SAFETY: any positive number will do.
        unsafe { self.view.webview().setPageZoom(factor) };
    }

    fn reload(&self) {
        // SAFETY: nothing to hold.
        unsafe { self.view.webview().reload() };
    }

    fn end(&self) {
        let web = self.view.webview();
        if web.respondsToSelector(sel!(_killWebContentProcessAndResetState)) {
            // SAFETY: WebKit has the method, it takes nothing and gives nothing.
            let _: () = unsafe { msg_send![&*web, _killWebContentProcessAndResetState] };
            self.guard.ended(&web);
        }
    }

    fn look_at_downloads(&self) {
        self.guard.look_at_files();
    }

    fn focus(&self) {
        let _ = self.view.focus();
    }

    /// WebKit throws away everything a website stored when nobody clicked there on thirty days on which the app ran.
    /// Who only reads notifications would have to sign in again.
    fn still_used(&self) {
        let Some(address) = NSURL::URLWithString(&NSString::from_str(&self.guard.ivars().server)) else { return };
        // SAFETY: reads a setting of the view.
        let stored = unsafe { self.view.webview().configuration().websiteDataStore() };
        if stored.respondsToSelector(sel!(_logUserInteraction:completionHandler:)) {
            let done = RcBlock::new(|| {});
            // SAFETY: WebKit has the method. It takes an address, and a block that gets nothing.
            let _: () = unsafe { msg_send![&*stored, _logUserInteraction: &*address, completionHandler: &*done] };
        }
    }

    fn leave(&self) {
        // Half a file is no use to anybody.
        self.guard.ivars().files.take().iter().for_each(Saving::clear);
        self.say_goodbye();
        self.write_down();
    }
}

impl Website {
    /// The page hears that it goes, as in a browser: then the website leaves a call. Otherwise the others would see
    /// somebody in it for twenty seconds who is gone. An empty page takes its place, and it goes before that one comes.
    fn say_goodbye(&self) {
        let watch = self.guard.ivars();
        if !watch.at_home.get() {
            return;
        }
        // Who waits for an answer hears nothing else.
        if let Some(window) = self.view.webview().window() {
            system::end_question(&window);
        }
        self.notice("");
        // One that hangs hears nothing any more.
        let end = Instant::now() + Duration::from_secs(1);
        while watch.notice.get() && Instant::now() < end {
            // SAFETY: a constant of the system.
            let mode = unsafe { NSDefaultRunLoopMode };
            NSRunLoop::currentRunLoop().runMode_beforeDate(mode, &NSDate::dateWithTimeIntervalSinceNow(0.1));
        }
    }

    /// What the website has just stored has to stay, for example that somebody has signed out. WebKit would write it
    /// down half a second later, but its processes end with this one.
    fn write_down(&self) {
        // SAFETY: reads a setting of the view.
        let stored = unsafe { self.view.webview().configuration().websiteDataStore() };
        if stored.respondsToSelector(sel!(_sendNetworkProcessWillSuspendImminently)) {
            // SAFETY: WebKit has the method, it takes nothing and gives nothing. It comes back when all is written.
            let _: () = unsafe { msg_send![&*stored, _sendNetworkProcessWillSuspendImminently] };
        }
    }
}

fn configuration(mtm: MainThreadMarker) -> Retained<WKWebViewConfiguration> {
    check_the_spelling();
    // SAFETY: plain settings on objects made here, before any view has them.
    unsafe {
        let config = WKWebViewConfiguration::new(mtm);
        config.setApplicationNameForUserAgent(Some(&NSString::from_str(&program_name(system::version()))));
        // Only a click opens the browser.
        config.preferences().setJavaScriptCanOpenWindowsAutomatically(false);
        go_on_while_hidden(&config.preferences());
        #[cfg(feature = "stand-in")]
        stand_in::made_up_devices(&config.preferences());
        config
    }
}

/// WebKit underlines a wrong word only in an app that asks for it. Then it also puts another word in its place, if the
/// Mac is set so, and nobody wants that in a chat. Both can be changed in the menu of a text field: WebKit writes that
/// down, and it counts more than what stands here.
fn check_the_spelling() {
    let (yes, no): (&AnyObject, &AnyObject) = (&NSNumber::new_bool(true), &NSNumber::new_bool(false));
    let wishes = NSDictionary::from_slices(
        &[ns_string!("WebContinuousSpellCheckingEnabled"), ns_string!("WebAutomaticSpellingCorrectionEnabled")],
        &[yes, no],
    );
    // SAFETY: a yes and a no, where WebKit looks for them. They are only kept for as long as the program runs.
    unsafe { NSUserDefaults::standardUserDefaults().registerDefaults(&wishes) };
}

/// Messages arrive and a call stays while nobody sees the window. WebKit would stop a hidden page after some seconds.
fn go_on_while_hidden(preferences: &WKPreferences) {
    // SAFETY: a plain setting.
    unsafe { preferences.setInactiveSchedulingPolicy(WKInactiveSchedulingPolicy::None) };
    // WebKit offers these two but hasn't made them public. Without the first a hidden page does something once a second
    // at most. Without the second it gets slower after half a minute.
    if preferences.respondsToSelector(sel!(_setHiddenPageDOMTimerThrottlingEnabled:)) {
        // SAFETY: WebKit has the method. It takes a yes or no.
        let _: () = unsafe { msg_send![preferences, _setHiddenPageDOMTimerThrottlingEnabled: false] };
    }
    if preferences.respondsToSelector(sel!(_setPageVisibilityBasedProcessSuppressionEnabled:)) {
        // SAFETY: the same.
        let _: () = unsafe { msg_send![preferences, _setPageVisibilityBasedProcessSuppressionEnabled: false] };
    }
}

/// A window that lies behind others is open all the same. WebKit would call its page hidden, and then the website says
/// that its person is gone.
fn open_behind_others(web: &WKWebView) {
    if web.respondsToSelector(sel!(_setWindowOcclusionDetectionEnabled:)) {
        // SAFETY: WebKit has the method. It takes a yes or no.
        let _: () = unsafe { msg_send![web, _setWindowOcclusionDetectionEnabled: false] };
    }
}

/// What stands behind WebKit's own words in the user agent. The server knows the app by `zekktris-desktop`, in small
/// letters. The website's call library reads the version of Safari, which macOS 26 made the same as its own.
fn program_name(system: isize) -> String {
    let safari = if system >= 26 { system } else { system + 3 };
    format!("Version/{safari}.0 Safari/605.1.15 zekktris-desktop/{}", env!("CARGO_PKG_VERSION"))
}

// ── Messages ──

define_class!(
    /// Takes what the pages of one window say.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = Box<dyn Fn(&str, &Sender)>]
    struct Ears;

    // SAFETY: NSObjectProtocol asks for nothing more.
    unsafe impl NSObjectProtocol for Ears {}

    // SAFETY: the method has the types WebKit declares.
    unsafe impl WKScriptMessageHandler for Ears {
        #[unsafe(method(userContentController:didReceiveScriptMessage:))]
        unsafe fn heard(&self, _: &WKUserContentController, message: &WKScriptMessage) {
            // SAFETY: WebKit hands over a whole message, and who sent it, by its own word.
            let (body, frame) = unsafe { (message.body(), message.frameInfo()) };
            let Ok(text) = body.downcast::<NSString>() else { return };
            let (origin, main_frame) = (origin_of(&frame), is_main(&frame));
            (self.ivars())(&text.to_string(), &Sender { origin: &origin, main_frame });
        }
    }
);

fn listen(config: &WKWebViewConfiguration, heard: impl Fn(&str, &Sender) + 'static) {
    let ears = Ears::alloc(config.mtm()).set_ivars(Box::new(heard));
    // SAFETY: NSObject's init. The configuration keeps the ears for as long as the view lives.
    unsafe {
        let ears: Retained<Ears> = msg_send![super(ears), init];
        config.userContentController().addScriptMessageHandler_name(ProtocolObject::from_ref(&*ears), &NSString::from_str("zekktris"));
    }
}

/// `https://host:port`, from WebKit's own knowledge of the frame.
fn origin_of(frame: &WKFrameInfo) -> String {
    // SAFETY: reads three values of a frame WebKit handed over.
    let (scheme, host, port) = unsafe {
        let origin = frame.securityOrigin();
        (origin.protocol().to_string(), origin.host().to_string(), origin.port())
    };
    written(&scheme, &host, port)
}

/// 0 is the scheme's own port. An IPv6 address needs its brackets.
fn written(scheme: &str, host: &str, port: isize) -> String {
    let host = if host.contains(':') && !host.starts_with('[') { format!("[{host}]") } else { host.to_owned() };
    if port == 0 { format!("{scheme}://{host}") } else { format!("{scheme}://{host}:{port}") }
}

fn is_main(frame: &WKFrameInfo) -> bool {
    // SAFETY: reads a value.
    unsafe { frame.isMainFrame() }
}

/// Whether a click of the person is behind it, also some steps behind. A WebKit that doesn't say so any more is trusted.
fn is_clicked(action: &WKNavigationAction) -> bool {
    // SAFETY: WebKit has the method. It takes nothing and gives a yes or no.
    !action.respondsToSelector(sel!(_isUserInitiated)) || unsafe { msg_send![action, _isUserInitiated] }
}

// ── The guard ──

struct Watch {
    server: String,
    tell: Box<dyn Fn(FromPage)>,
    /// The window shows a page of the server.
    at_home: Cell<bool>,
    /// The next page is the app's own.
    notice: Cell<bool>,
    files: RefCell<Vec<Saving>>,
    files_so_far: Cell<u64>,
    wrapping_key: Option<Retained<NSData>>,
}

/// A file on its way.
struct Saving {
    id: u64,
    download: Retained<WKDownload>,
    /// It grows in a folder of its own, and takes its place only when it is whole.
    part: PathBuf,
    target: PathBuf,
}

impl Saving {
    /// Takes its folder away.
    fn clear(&self) {
        if let Some(folder) = self.part.parent() {
            let _ = fs::remove_dir_all(folder);
        }
    }
}

define_class!(
    /// Decides for WebKit where a page may go, asks what a page wants to ask, and reports what happens.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = Watch]
    struct Guard;

    // SAFETY: NSObjectProtocol asks for nothing more.
    unsafe impl NSObjectProtocol for Guard {}

    // SAFETY: the methods have the types WebKit declares. Each decision is given exactly once.
    unsafe impl WKNavigationDelegate for Guard {
        #[unsafe(method(webView:decidePolicyForNavigationAction:decisionHandler:))]
        unsafe fn wants_to_go(&self, _: &WKWebView, action: &WKNavigationAction, decide: &DynBlock<dyn Fn(WKNavigationActionPolicy)>) {
            decide.call((self.way_of(action),));
        }

        #[unsafe(method(webView:decidePolicyForNavigationResponse:decisionHandler:))]
        unsafe fn has_an_answer(&self, _: &WKWebView, answer: &WKNavigationResponse, decide: &DynBlock<dyn Fn(WKNavigationResponsePolicy)>) {
            decide.call((self.way_of_answer(answer),));
        }

        #[unsafe(method(webView:didCommitNavigation:))]
        unsafe fn is_there(&self, view: &WKWebView, _: Option<&WKNavigation>) {
            // SAFETY: reads the address the view shows now.
            let address = unsafe { view.URL() }.and_then(|url| text(&url)).unwrap_or_default();
            let at_home = trust::same_origin(&address, &self.ivars().server);
            self.ivars().at_home.set(at_home);
            let notice = self.ivars().notice.take();
            if at_home {
                self.tell(FromPage::Opened);
            } else if !notice {
                // Nothing failed, says WebKit, but this isn't what was asked for.
                self.tell(FromPage::Failed { why: Why::Refused, address });
            }
        }

        #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
        unsafe fn did_not_come(&self, _: &WKWebView, _: Option<&WKNavigation>, error: &NSError) {
            // The page from before is still there.
            if !self.ivars().at_home.get() {
                self.failed(error);
            }
        }

        #[unsafe(method(webView:didFailNavigation:withError:))]
        unsafe fn came_in_part(&self, _: &WKWebView, _: Option<&WKNavigation>, error: &NSError) {
            self.failed(error);
        }

        #[unsafe(method(webViewWebContentProcessDidTerminate:))]
        unsafe fn has_ended(&self, view: &WKWebView) {
            self.ended(view);
        }

        #[unsafe(method(webView:navigationAction:didBecomeDownload:))]
        unsafe fn action_is_a_file(&self, _: &WKWebView, _: &WKNavigationAction, download: &WKDownload) {
            self.take_care_of(download);
        }

        #[unsafe(method(webView:navigationResponse:didBecomeDownload:))]
        unsafe fn answer_is_a_file(&self, _: &WKWebView, _: &WKNavigationResponse, download: &WKDownload) {
            self.take_care_of(download);
        }
    }

    // SAFETY: the methods have the types WebKit declares. Each answer is given exactly once: `system` promises it.
    unsafe impl WKUIDelegate for Guard {
        /// Only `window.open` comes here, `wants_to_go` has dealt with links. A new window is never ours.
        #[unsafe(method_id(webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:))]
        unsafe fn wants_a_window(&self, _: &WKWebView, _: &WKWebViewConfiguration, action: &WKNavigationAction, _: &WKWindowFeatures) -> Option<Retained<WKWebView>> {
            self.way_of(action);
            None
        }

        #[unsafe(method(webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:))]
        unsafe fn says(&self, view: &WKWebView, message: &NSString, frame: &WKFrameInfo, done: &DynBlock<dyn Fn()>) {
            let Some(window) = self.may_ask(view, frame) else { return done.call(()) };
            let done = done.copy();
            let answered = self.waiting(move |()| done.call(()));
            system::say(&window, &message.to_string(), move || answered(()));
        }

        #[unsafe(method(webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:))]
        unsafe fn asks(&self, view: &WKWebView, message: &NSString, frame: &WKFrameInfo, done: &DynBlock<dyn Fn(Bool)>) {
            let Some(window) = self.may_ask(view, frame) else { return done.call((Bool::NO,)) };
            let done = done.copy();
            system::ask(&window, &message.to_string(), self.waiting(move |yes| done.call((Bool::new(yes),))));
        }

        #[unsafe(method(webView:runJavaScriptTextInputPanelWithPrompt:defaultText:initiatedByFrame:completionHandler:))]
        unsafe fn asks_for_text(&self, view: &WKWebView, message: &NSString, default: Option<&NSString>, frame: &WKFrameInfo, done: &DynBlock<dyn Fn(*mut NSString)>) {
            let Some(window) = self.may_ask(view, frame) else { return done.call((std::ptr::null_mut(),)) };
            let default = default.map(|text| text.to_string()).unwrap_or_default();
            let done = done.copy();
            system::ask_for_text(&window, &message.to_string(), &default, self.waiting(move |text: Option<String>| {
                let text = text.map(|text| NSString::from_str(&text));
                done.call((text.as_deref().map_or(std::ptr::null_mut(), |text| std::ptr::from_ref(text).cast_mut()),));
            }));
        }

        #[unsafe(method(webView:runOpenPanelWithParameters:initiatedByFrame:completionHandler:))]
        unsafe fn asks_for_files(&self, view: &WKWebView, wanted: &WKOpenPanelParameters, frame: &WKFrameInfo, done: &DynBlock<dyn Fn(*mut NSArray<NSURL>)>) {
            let Some(window) = self.may_ask(view, frame) else { return done.call((std::ptr::null_mut(),)) };
            // SAFETY: reads two values of what WebKit handed over.
            let (many, folders) = unsafe { (wanted.allowsMultipleSelection(), wanted.allowsDirectories()) };
            let done = done.copy();
            system::choose_files(&window, many, folders, self.waiting(move |files: Option<Retained<NSArray<NSURL>>>| {
                done.call((files.as_deref().map_or(std::ptr::null_mut(), |files| std::ptr::from_ref(files).cast_mut()),));
            }));
        }

        /// macOS asks the person itself, once. This is about which page may make it ask.
        #[unsafe(method(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:))]
        unsafe fn asks_to_listen_or_see(&self, _: &WKWebView, _: &WKSecurityOrigin, frame: &WKFrameInfo, _: WKMediaCaptureType, decide: &DynBlock<dyn Fn(WKPermissionDecision)>) {
            let allowed = is_main(frame) && trust::allowed(Right::MicrophoneOrCamera, &origin_of(frame), &self.ivars().server);
            decide.call((if allowed { WKPermissionDecision::Grant } else { WKPermissionDecision::Deny },));
        }
    }

    // SAFETY: the methods have the types WebKit declares. The place for the file is given exactly once.
    unsafe impl WKDownloadDelegate for Guard {
        #[unsafe(method(download:decideDestinationUsingResponse:suggestedFilename:completionHandler:))]
        unsafe fn asks_where_to(&self, download: &WKDownload, answer: &NSURLResponse, name: &NSString, done: &DynBlock<dyn Fn(*mut NSURL)>) {
            self.ask_where_to(download, answer, &name.to_string(), done);
        }

        #[unsafe(method(downloadDidFinish:))]
        unsafe fn file_is_whole(&self, download: &WKDownload) {
            self.end_file(download, downloads::State::Completed);
        }

        #[unsafe(method(download:didFailWithError:resumeData:))]
        unsafe fn file_failed(&self, download: &WKDownload, _: &NSError, _: Option<&objc2_foundation::NSData>) {
            self.end_file(download, downloads::State::Interrupted);
        }
    }

    /// What WebKit offers but hasn't made public. Where it doesn't know these names any more it never calls them: then
    /// a page that hangs has to be loaded again by hand, and the keychain is used.
    impl Guard {
        #[unsafe(method(_webViewWebProcessDidBecomeUnresponsive:))]
        unsafe fn hangs(&self, _: &WKWebView) {
            self.tell(FromPage::Silent(true));
        }

        #[unsafe(method(_webViewWebProcessDidBecomeResponsive:))]
        unsafe fn hangs_no_more(&self, _: &WKWebView) {
            self.tell(FromPage::Silent(false));
        }

        /// A page that hands a key to a worker, as each encrypted call does, has it wrapped by WebKit on the way, and
        /// this is the key for that. Without it WebKit makes one and keeps it in the person's keychain: macOS may then
        /// ask for a password in the middle of a call, and the page stands still until somebody answers.
        #[unsafe(method_id(_webCryptoMasterKeyForWebView:))]
        unsafe fn wraps_keys_with(&self, _: &WKWebView) -> Option<Retained<NSData>> {
            self.ivars().wrapping_key.clone()
        }
    }
);

impl Guard {
    fn new(server: &str, tell: Box<dyn Fn(FromPage)>, mtm: MainThreadMarker) -> Retained<Guard> {
        let guard = Guard::alloc(mtm).set_ivars(Watch {
            server: server.to_owned(),
            tell,
            at_home: Cell::new(false),
            notice: Cell::new(false),
            files: RefCell::default(),
            files_so_far: Cell::new(0),
            wrapping_key: new_key(),
        });
        // SAFETY: NSObject's init.
        unsafe { msg_send![super(guard), init] }
    }

    fn tell(&self, what: FromPage) {
        (self.ivars().tell)(what);
    }

    fn way_of(&self, action: &WKNavigationAction) -> WKNavigationActionPolicy {
        // SAFETY: reads what WebKit says about the wish.
        let (request, save, kind) = unsafe { (action.request(), action.shouldPerformDownload(), action.navigationType()) };
        let address = request.URL().and_then(|url| text(&url)).unwrap_or_default();
        // SAFETY: the same.
        let (by, place) = unsafe { (action.sourceFrame(), action.targetFrame()) };
        let place = match place {
            // What a frame wants to show in the whole window is no more ours than a new one.
            Some(frame) if is_main(&frame) && by.is_none_or(|by| is_main(&by)) => Place::Window,
            Some(frame) if !is_main(&frame) => Place::Frame,
            _ => Place::NewWindow,
        };
        if place == Place::Window && address == "about:blank" && self.ivars().notice.get() {
            return WKNavigationActionPolicy::Allow;
        }
        // A page that is loaded again leads elsewhere only when the server has moved in the meantime.
        let at_home = self.ivars().at_home.get() && kind != WKNavigationType::Reload;
        match trust::way(&address, place, save, &self.ivars().server, at_home) {
            Way::Open => return WKNavigationActionPolicy::Allow,
            Way::Save => return WKNavigationActionPolicy::Download,
            // Without a click a page could open one address after another.
            Way::Leave if is_clicked(action) => self.tell(FromPage::Leaves(address)),
            Way::Leave | Way::Nowhere => {}
            Way::Moved => self.tell(FromPage::Moved(address)),
            Way::Servers => self.tell(FromPage::Asks(Ask::Servers)),
        }
        WKNavigationActionPolicy::Cancel
    }

    fn way_of_answer(&self, answer: &WKNavigationResponse) -> WKNavigationResponsePolicy {
        // SAFETY: reads what WebKit says about the answer.
        let (main, response, can_show) = unsafe { (answer.isForMainFrame(), answer.response(), answer.canShowMIMEType()) };
        let address = response.URL().and_then(|url| text(&url)).unwrap_or_default();
        let http = response.downcast_ref::<NSHTTPURLResponse>();
        let status = http.map_or(200, |http| http.statusCode());
        if main && status >= 500 {
            if !self.ivars().at_home.get() {
                self.tell(FromPage::Failed { why: Why::Busy(status.try_into().unwrap_or(500)), address });
            }
            return WKNavigationResponsePolicy::Cancel;
        }
        let disposition = http.and_then(|http| http.valueForHTTPHeaderField(&NSString::from_str("Content-Disposition")));
        if can_show && !disposition.is_some_and(|d| downloads::is_attachment(&d.to_string())) {
            return WKNavigationResponsePolicy::Allow;
        }
        match trust::way(&address, Place::Frame, true, &self.ivars().server, true) {
            Way::Save => WKNavigationResponsePolicy::Download,
            _ => WKNavigationResponsePolicy::Cancel,
        }
    }

    fn failed(&self, error: &NSError) {
        let Some(why) = why(&error.domain().to_string(), error.code()) else { return };
        // SAFETY: a constant of the system.
        let key = unsafe { NSURLErrorFailingURLErrorKey };
        let url = error.userInfo().objectForKey(key).and_then(|url| url.downcast::<NSURL>().ok());
        self.ivars().at_home.set(false);
        self.tell(FromPage::Failed { why, address: url.and_then(|url| text(&url)).unwrap_or_default() });
    }

    fn ended(&self, view: &WKWebView) {
        self.ivars().at_home.set(false);
        // Nobody waits for the answer to its question any more.
        if let Some(window) = view.window() {
            system::end_question(&window);
        }
        self.tell(FromPage::Ended);
    }

    /// The window to ask on. Only the server's own page may ask, not a frame in it.
    fn may_ask(&self, view: &WKWebView, frame: &WKFrameInfo) -> Option<Retained<NSWindow>> {
        let home = is_main(frame) && trust::same_origin(&origin_of(frame), &self.ivars().server);
        if home { view.window() } else { None }
    }

    /// Reports that the page waits for a person, until the answer is there.
    fn waiting<A>(&self, answer: impl FnOnce(A) + 'static) -> impl FnOnce(A) + 'static {
        let guard = self.retain();
        guard.tell(FromPage::Waits(true));
        move |it| {
            guard.tell(FromPage::Waits(false));
            answer(it);
        }
    }

    // ── Files ──

    fn take_care_of(&self, download: &WKDownload) {
        // SAFETY: the guard has every method this delegate must have, and lives as long as the program.
        unsafe { download.setDelegate(Some(ProtocolObject::from_ref(self))) };
    }

    fn ask_where_to(&self, download: &WKDownload, answer: &NSURLResponse, name: &str, done: &DynBlock<dyn Fn(*mut NSURL)>) {
        let id = self.ivars().files_so_far.get() + 1;
        self.ivars().files_so_far.set(id);
        let file = File { name: name.to_owned(), received: 0, total: answer.expectedContentLength().try_into().unwrap_or(0) };
        // SAFETY: reads which view the file comes from.
        let window = unsafe { download.webView() }.and_then(|view| view.window());
        let Some(window) = window else { return done.call((std::ptr::null_mut(),)) };
        let (guard, download, done) = (self.retain(), download.retain(), done.copy());
        system::save_as(&window, name, self.waiting(move |target: Option<PathBuf>| {
            guard.tell(FromPage::Download { id, step: Step::Begins(file) });
            let not = |how| {
                guard.tell(FromPage::Download { id, step: Step::Ends(how) });
                done.call((std::ptr::null_mut(),));
            };
            let Some(target) = target else { return not(downloads::State::Cancelled) };
            let Some(part) = part_of(&target) else { return not(downloads::State::Interrupted) };
            let url = NSURL::fileURLWithPath(&NSString::from_str(&part.to_string_lossy()));
            guard.ivars().files.borrow_mut().push(Saving { id, download, part, target });
            done.call((std::ptr::from_ref(&*url).cast_mut(),));
        }));
    }

    fn look_at_files(&self) {
        for file in self.ivars().files.borrow().iter() {
            let progress = file.download.progress();
            let count = |n: i64| n.try_into().unwrap_or(0);
            let (received, total) = (count(progress.completedUnitCount()), count(progress.totalUnitCount()));
            self.tell(FromPage::Download { id: file.id, step: Step::Grew { received, total } });
        }
    }

    fn end_file(&self, download: &WKDownload, how: downloads::State) {
        // How much has come in the end.
        self.look_at_files();
        let mut files = self.ivars().files.borrow_mut();
        let Some(at) = files.iter().position(|file| std::ptr::eq(&*file.download, download)) else { return };
        let file = files.remove(at);
        drop(files);
        let whole = how == downloads::State::Completed;
        let how = if whole && fs::rename(&file.part, &file.target).is_err() { downloads::State::Interrupted } else { how };
        file.clear();
        self.tell(FromPage::Download { id: file.id, step: Step::Ends(how) });
    }
}

/// 16 bytes that nobody can guess, for WebKit to wrap keys with. Each start has its own: the website stores no wrapped key,
/// so none has to be opened later.
fn new_key() -> Option<Retained<NSData>> {
    let mut key = [0; 16];
    fs::File::open("/dev/urandom").and_then(|mut random| random.read_exact(&mut key)).ok()?;
    Some(NSData::with_bytes(&key))
}

/// Where a file grows until it is whole. A file with the same name isn't touched before that.
fn part_of(target: &Path) -> Option<PathBuf> {
    Some(system::folder_beside(target).ok()?.join(target.file_name()?))
}

fn text(url: &NSURL) -> Option<String> {
    url.absoluteString().map(|text| text.to_string())
}

/// Why a page didn't come. `None`: nothing is wrong, something else was opened instead, or the guard said no.
fn why(domain: &str, code: isize) -> Option<Why> {
    // SAFETY: a constant of the system.
    let of_the_web = domain == unsafe { NSURLErrorDomain }.to_string();
    Some(match code {
        -999 if of_the_web => return None,
        102 if domain == "WebKitErrorDomain" => return None,
        -1009 | -1018 | -1020 if of_the_web => Why::Offline,
        -1001 | -1006..=-1003 if of_the_web => Why::Unreachable,
        -1200 if of_the_web => Why::NotHttps,
        -1206..=-1201 if of_the_web => Why::Certificate,
        code => Why::Other(code as i64),
    })
}

// ── The window in which somebody chooses a server ──

/// It only ever shows the app's own page. Its messages come through ears of its own, so the website can't speak here.
pub struct ServerPage {
    view: WebView,
}

impl ServerPage {
    pub fn new(window: &Window, server: &str, moved: Option<&Moved>, _: &Theme, tell: impl Fn(ServerAsk) + 'static) -> wry::Result<ServerPage> {
        let mtm = MainThreadMarker::new().ok_or(wry::Error::NotMainThread)?;
        // SAFETY: a new configuration that stores nothing.
        let config = unsafe {
            let config = WKWebViewConfiguration::new(mtm);
            config.setWebsiteDataStore(&WKWebsiteDataStore::nonPersistentDataStore(mtm));
            config
        };
        listen(&config, move |text, _| {
            if let Some(ask) = bridge::server_asked(text) {
                tell(ask);
            }
        });
        let view = WebViewBuilder::new()
            .with_webview_configuration(config)
            .with_initialization_script(bridge::server_script(server, moved, &ENGINE))
            .with_initialization_script(bridge::RIGHT_CLICK)
            .with_html(bridge::SERVER_PAGE)
            .with_navigation_handler(|address| address == "about:blank")
            .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
            .with_allow_link_preview(false)
            .with_focused(false)
            .with_devtools(false)
            .build(window)?;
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
    use objc2_app_kit::NSImage;
    use objc2_foundation::{NSPoint, NSSize};
    use serde_json::{Value, json};

    /// WebKit's own microphone, camera and screen for tests. The real ones are out of reach from here on.
    pub fn made_up_devices(preferences: &WKPreferences) {
        let switch = sel!(_setMockCaptureDevicesEnabled:);
        assert!(preferences.respondsToSelector(switch), "a test never gets the real microphone");
        // SAFETY: WebKit has the method, and it takes a yes or no.
        let _: () = unsafe { msg_send![preferences, _setMockCaptureDevicesEnabled: true] };
    }

    /// Nothing is heard in the room.
    pub fn quiet(web: &WKWebView) {
        // SAFETY: WebKit has the method. It takes a number, and 1 means no sound.
        let _: () = unsafe { msg_send![web, _setPageMuted: 1usize] };
    }

    impl Website {
        pub fn ask(&self, script: &str, answer: impl FnOnce(Result<Value, String>) + 'static) {
            ask(&self.view.webview(), script, answer);
        }

        /// The number of the process the page runs in, for a test that ends or stops it.
        pub fn process(&self) -> i32 {
            // SAFETY: WebKit has the method, it takes nothing and gives a number.
            unsafe { msg_send![&*self.view.webview(), _webProcessIdentifier] }
        }

        pub fn picture(&self, done: impl FnOnce(Option<Vec<u8>>) + 'static) {
            picture(&self.view.webview(), done);
        }

        /// Somebody drags files over the middle of the page.
        pub fn drag(&self, files: &[PathBuf]) {
            let web = self.view.webview();
            let NSSize { width, height } = web.frame().size;
            system::stand_in::drag(&web, &system::stand_in::urls(files), NSPoint::new(width / 2.0, height / 2.0));
        }

        pub fn let_go(&self) -> bool {
            system::stand_in::let_go(&self.view.webview())
        }
    }

    impl ServerPage {
        pub fn ask(&self, script: &str, answer: impl FnOnce(Result<Value, String>) + 'static) {
            ask(&self.view.webview(), script, answer);
        }

        pub fn picture(&self, done: impl FnOnce(Option<Vec<u8>>) + 'static) {
            picture(&self.view.webview(), done);
        }
    }

    fn ask(web: &WKWebView, script: &str, answer: impl FnOnce(Result<Value, String>) + 'static) {
        let body = format!("const it = await ({script}\n); return JSON.stringify(it === undefined ? null : it)");
        let answer = Cell::new(Some(answer));
        let done = RcBlock::new(move |it: *mut AnyObject, error: *mut NSError| {
            // SAFETY: each is nil or an object that lives for as long as this block runs.
            let (it, error) = unsafe { (it.as_ref(), error.as_ref()) };
            let text = it.and_then(|it| it.downcast_ref::<NSString>()).map(|text| text.to_string());
            let it = match (text, error) {
                (_, Some(error)) => Err(said_by(error)),
                // Something JSON has no word for, like a function.
                (text, None) => Ok(text.and_then(|text| serde_json::from_str(&text).ok()).unwrap_or(json!(null))),
            };
            if let Some(answer) = answer.take() {
                answer(it);
            }
        });
        // SAFETY: no arguments, and a block that takes what this method gives it.
        unsafe {
            web.callAsyncJavaScript_arguments_inFrame_inContentWorld_completionHandler(
                &NSString::from_str(&body),
                None,
                None,
                &WKContentWorld::pageWorld(web.mtm()),
                Some(&done),
            );
        }
    }

    /// What the script complained about.
    fn said_by(error: &NSError) -> String {
        let said = error.userInfo().objectForKey(&NSString::from_str("WKJavaScriptExceptionMessage"));
        let said = said.and_then(|said| said.downcast::<NSString>().ok()).map(|said| said.to_string());
        said.unwrap_or_else(|| error.localizedDescription().to_string())
    }

    /// What the page looks like, as TIFF.
    fn picture(web: &WKWebView, done: impl FnOnce(Option<Vec<u8>>) + 'static) {
        let done = Cell::new(Some(done));
        let taken = RcBlock::new(move |image: *mut NSImage, _: *mut NSError| {
            // SAFETY: nil or an image that lives for as long as this block runs.
            let data = unsafe { image.as_ref() }.and_then(|image| image.TIFFRepresentation());
            if let Some(done) = done.take() {
                done(data.map(|data| data.to_vec()));
            }
        });
        // SAFETY: a block that takes what this method gives it.
        unsafe { web.takeSnapshotWithConfiguration_completionHandler(None, &taken) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_origin_is_written_as_an_address() {
        for (scheme, host, port, is) in [
            ("https", "chat.example.com", 0, "https://chat.example.com"),
            ("http", "192.168.1.20", 5550, "http://192.168.1.20:5550"),
            ("http", "::1", 5550, "http://[::1]:5550"),
            ("http", "[::1]", 0, "http://[::1]"),
        ] {
            assert_eq!(written(scheme, host, port), is);
            assert!(trust::same_origin(&written(scheme, host, port), is));
        }
        // A frame without an origin of its own is nobody.
        assert!(!trust::same_origin(&written("", "", 0), "https://chat.example.com"));
    }

    #[test]
    fn a_failure_says_why_and_a_change_of_mind_is_none() {
        for (code, is) in [
            (-1009, Why::Offline),
            (-1001, Why::Unreachable),
            (-1003, Why::Unreachable),
            (-1004, Why::Unreachable),
            (-1200, Why::NotHttps),
            (-1202, Why::Certificate),
            (-1100, Why::Other(-1100)),
        ] {
            assert_eq!(why("NSURLErrorDomain", code), Some(is), "{code}");
        }
        assert_eq!(why("NSURLErrorDomain", -999), None);
        assert_eq!(why("WebKitErrorDomain", 102), None);
        assert_eq!(why("WebKitErrorDomain", 101), Some(Why::Other(101)));
    }

    #[test]
    fn the_user_agent_names_the_app_as_the_server_knows_it() {
        assert!(program_name(14).starts_with("Version/17.0 Safari/605.1.15 zekktris-desktop/2."));
        assert!(program_name(15).starts_with("Version/18.0 "));
        assert!(program_name(26).starts_with("Version/26.0 "));
        // "Electron/" would make the website take it for the other app, and a big Z the server for a phone.
        assert!(!program_name(26).contains("Electron/") && !program_name(26).contains("Zekktris"));
    }
}
