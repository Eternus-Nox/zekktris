//! A bare window with Chromium inside: see Cargo.toml for what it is good for. The scripts beside it do the asking.
//!
//!     ZK_FOLDER=/path/of/a/folder zekktris-trial-linux http://localhost:5173 [switches of Chromium]
//!
//! `ZK_FOLDER` keeps what a browser keeps, for example who is signed in.

use std::cell::RefCell;
use std::env;
use std::path::PathBuf;
use std::process::exit;
use std::ptr::null_mut;

use cef::args::Args;
use cef::rc::*;
use cef::sys::cef_media_access_permission_types_t as Asked;
use cef::*;

const DEVICES: u32 = Asked::CEF_MEDIA_PERMISSION_DEVICE_AUDIO_CAPTURE as u32 | Asked::CEF_MEDIA_PERMISSION_DEVICE_VIDEO_CAPTURE as u32;
const PICTURE_OF_THE_SCREEN: u32 = Asked::CEF_MEDIA_PERMISSION_DESKTOP_VIDEO_CAPTURE as u32;

/// Somebody can be called while the window is hidden, so the page goes on at full speed then.
const SWITCHES: [&str; 3] = ["disable-background-timer-throttling", "disable-renderer-backgrounding", "disable-backgrounding-occluded-windows"];
/// It may also ring without a click. Nothing asks for the password of the desktop's own store of passwords. And on a
/// desktop with Wayland this is a program for Wayland.
const SWITCHES_THAT_SAY: [(&str, &str); 3] =
    [("autoplay-policy", "no-user-gesture-required"), ("password-store", "basic"), ("ozone-platform-hint", "auto")];

wrap_app! {
    struct Program {
        website: String,
    }

    impl App {
        fn on_before_command_line_processing(&self, process_type: Option<&CefString>, command_line: Option<&mut CommandLine>) {
            // Only the first process has no kind. The others get their switches from it.
            let first = process_type.is_none_or(|kind| kind.to_string().is_empty());
            let Some(line) = command_line.filter(|_| first) else { return };
            for name in SWITCHES {
                line.append_switch(Some(&name.into()));
            }
            for (name, value) in SWITCHES_THAT_SAY {
                line.append_switch_with_value(Some(&name.into()), Some(&value.into()));
            }
        }

        fn browser_process_handler(&self) -> Option<BrowserProcessHandler> {
            Some(Start::new(self.website.clone()))
        }
    }
}

wrap_browser_process_handler! {
    struct Start {
        website: String,
    }

    impl BrowserProcessHandler {
        fn on_context_initialized(&self) {
            let mut page = Page::new(self.website.clone());
            let settings = BrowserSettings::default();
            let view = browser_view_create(Some(&mut page), Some(&self.website.as_str().into()), Some(&settings), None, None, None);
            window_create_top_level(Some(&mut Around::new(RefCell::new(view))));
        }
    }
}

wrap_window_delegate! {
    struct Around {
        page: RefCell<Option<BrowserView>>,
    }

    impl ViewDelegate {
        fn preferred_size(&self, _view: Option<&mut View>) -> Size {
            Size { width: 1200, height: 800 }
        }

        /// Without an answer a window can't be made smaller than it is at first.
        fn minimum_size(&self, _view: Option<&mut View>) -> Size {
            Size { width: 480, height: 560 }
        }
    }

    impl PanelDelegate {}

    impl WindowDelegate {
        fn on_window_created(&self, window: Option<&mut Window>) {
            let (Some(window), Some(page)) = (window, self.page.borrow().clone()) else { return };
            window.add_child_view(Some(&mut View::from(&page)));
            window.show();
            page.request_focus();
        }

        fn on_window_destroyed(&self, _window: Option<&mut Window>) {
            self.page.take();
        }

        /// An app that draws its own bar has no frame of the system's around it. `--no-frame` tries that.
        fn is_frameless(&self, _window: Option<&mut Window>) -> ::std::os::raw::c_int {
            env::args().any(|it| it == "--no-frame").into()
        }

        // Whatever isn't answered here counts as a no.
        fn can_resize(&self, _window: Option<&mut Window>) -> ::std::os::raw::c_int {
            1
        }

        fn can_maximize(&self, _window: Option<&mut Window>) -> ::std::os::raw::c_int {
            1
        }

        fn can_minimize(&self, _window: Option<&mut Window>) -> ::std::os::raw::c_int {
            1
        }

        /// The page goes first, in case it wants to ask something. It takes the window with it.
        fn can_close(&self, _window: Option<&mut Window>) -> ::std::os::raw::c_int {
            let host = self.page.borrow().as_ref().and_then(|page| page.browser()?.host());
            host.map_or(1, |host| host.try_close_browser())
        }
    }
}

wrap_client! {
    struct Page {
        website: String,
    }

    impl Client {
        fn display_handler(&self) -> Option<DisplayHandler> {
            Some(Title::new())
        }

        fn life_span_handler(&self) -> Option<LifeSpanHandler> {
            Some(Life::new())
        }

        fn permission_handler(&self) -> Option<PermissionHandler> {
            Some(Permissions::new(self.website.clone()))
        }

        fn drag_handler(&self) -> Option<DragHandler> {
            Some(Bar::new())
        }
    }
}

wrap_drag_handler! {
    struct Bar;

    impl DragHandler {
        /// Where the page draws a bar of its own, people take hold of the window.
        fn on_draggable_regions_changed(&self, browser: Option<&mut Browser>, _frame: Option<&mut Frame>, regions: Option<&[DraggableRegion]>) {
            if let Some(window) = browser_view_get_for_browser(browser).and_then(|page| page.window()) {
                window.set_draggable_regions(regions);
            }
        }
    }
}

wrap_display_handler! {
    struct Title;

    impl DisplayHandler {
        fn on_title_change(&self, browser: Option<&mut Browser>, title: Option<&CefString>) {
            if let Some(window) = browser_view_get_for_browser(browser).and_then(|page| page.window()) {
                window.set_title(title);
            }
        }
    }
}

wrap_life_span_handler! {
    struct Life;

    impl LifeSpanHandler {
        fn on_before_popup(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            _popup_id: ::std::os::raw::c_int,
            _target_url: Option<&CefString>,
            _target_frame_name: Option<&CefString>,
            _target_disposition: WindowOpenDisposition,
            _user_gesture: ::std::os::raw::c_int,
            _popup_features: Option<&PopupFeatures>,
            _window_info: Option<&mut WindowInfo>,
            _client: Option<&mut Option<Client>>,
            _settings: Option<&mut BrowserSettings>,
            _extra_info: Option<&mut Option<DictionaryValue>>,
            _no_javascript_access: Option<&mut ::std::os::raw::c_int>,
        ) -> ::std::os::raw::c_int {
            // There is one window, so the program is over with it.
            1
        }

        fn on_before_close(&self, _browser: Option<&mut Browser>) {
            quit_message_loop();
        }
    }
}

wrap_permission_handler! {
    struct Permissions {
        website: String,
    }

    impl PermissionHandler {
        fn on_request_media_access_permission(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            requesting_origin: Option<&CefString>,
            requested_permissions: u32,
            callback: Option<&mut MediaAccessCallback>,
        ) -> ::std::os::raw::c_int {
            let ours = requesting_origin.is_some_and(|origin| origin.to_string().trim_end_matches('/') == self.website);
            let devices = requested_permissions & !DEVICES == 0;
            // An experiment, switched on by a file: the page says itself which window it wants, as it could after a
            // list of our own.
            let named = requested_permissions == PICTURE_OF_THE_SCREEN && folder().join("named-screen").exists();
            // A yes to a page that names nothing shares every screen and every sound there is. Without an answer
            // Chromium shows its own list, and the person chooses.
            let Some(callback) = callback.filter(|_| devices || named) else { return 0 };
            if ours { callback.cont(requested_permissions) } else { callback.cancel() }
            1
        }
    }
}

fn folder() -> PathBuf {
    env::var_os("ZK_FOLDER").expect("ZK_FOLDER names a folder").into()
}

fn main() {
    // Before anything else is asked of Chromium's library, it has to hear which version of it this was written for.
    api_hash(sys::CEF_API_VERSION_LAST, 0);

    let args = Args::new();
    let website = env::args().skip(1).find(|it| !it.starts_with("--")).unwrap_or_else(|| "about:blank".into());
    let mut program = Program::new(website);

    // Chromium starts this same program again for each of its processes. Those end here.
    let code = execute_process(Some(args.as_main_args()), Some(&mut program), null_mut());
    if code >= 0 {
        exit(code);
    }

    let path = |it: PathBuf| CefString::from(it.to_string_lossy().as_ref());
    let settings = Settings {
        root_cache_path: path(folder()),
        cache_path: path(folder().join("Default")),
        log_file: path(folder().join("chromium.log")),
        ..Default::default()
    };
    if initialize(Some(args.as_main_args()), Some(&settings), Some(&mut program), null_mut()) != 1 {
        exit(get_exit_code());
    }
    run_message_loop();
    shutdown();
}
