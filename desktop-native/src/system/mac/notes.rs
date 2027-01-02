//! Notifications, through Apple's own centre. It has no Rust names yet, so its few methods are written out here.

use block2::{Block, DynBlock, RcBlock};
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool, NSObject, NSObjectProtocol};
use objc2::{AnyThread, DefinedClass, class, define_class, msg_send};
use objc2_foundation::{NSArray, NSBundle, NSError, NSString};
use std::sync::Once;
use zekktris_desktop::bridge::Note;
use zekktris_desktop::log;

#[link(name = "UserNotifications", kind = "framework")]
unsafe extern "C" {}

/// Also for the number in the Dock: where this isn't allowed macOS doesn't show it.
const NUMBER_AND_BANNER: usize = 1 | 1 << 2;
/// How one is shown while the program is in front. The website only asks for it when it is right.
const BANNER_AND_LIST: usize = 1 << 4 | 1 << 3;

/// Who is told which one somebody has clicked. That may come from any thread.
type Clicked = Box<dyn Fn(String) + Send + Sync>;

define_class!(
    /// What the centre tells.
    #[unsafe(super(NSObject))]
    #[ivars = Clicked]
    struct Ear;

    // SAFETY: NSObjectProtocol asks for nothing more.
    unsafe impl NSObjectProtocol for Ear {}

    impl Ear {
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn comes(&self, _: &AnyObject, _: &AnyObject, done: &Block<dyn Fn(usize)>) {
            done.call((BANNER_AND_LIST,));
        }

        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn clicked(&self, _: &AnyObject, response: &AnyObject, done: &DynBlock<dyn Fn()>) {
            // SAFETY: a response always belongs to a notification, and that to the request it was made with.
            let key: Retained<NSString> = unsafe {
                let notification: Retained<AnyObject> = msg_send![response, notification];
                let request: Retained<AnyObject> = msg_send![&*notification, request];
                msg_send![&*request, identifier]
            };
            (self.ivars())(key.to_string());
            done.call(());
        }
    }
);

pub struct Notes {
    /// `None` in a test, and in a program that isn't an app: there the centre would end it.
    center: Option<Retained<AnyObject>>,
    /// The centre only points to it.
    _ear: Option<Retained<Ear>>,
}

impl Notes {
    /// While the program starts: a click may have started it.
    pub fn new(clicked: impl Fn(String) + Send + Sync + 'static) -> Notes {
        if cfg!(feature = "stand-in") || NSBundle::mainBundle().bundleIdentifier().is_none() {
            return Notes { center: None, _ear: None };
        }
        let ear = Ear::alloc().set_ivars(Box::new(clicked) as Clicked);
        // SAFETY: NSObject's init. The centre is always there for an app, `ear` has the methods it calls, and the
        // last one takes nothing. What is left from before means nothing to the page that is about to open.
        let (ear, center) = unsafe {
            let ear: Retained<Ear> = msg_send![super(ear), init];
            let center: Retained<AnyObject> = msg_send![class!(UNUserNotificationCenter), currentNotificationCenter];
            let _: () = msg_send![&*center, setDelegate: &*ear];
            let _: () = msg_send![&*center, removeAllDeliveredNotifications];
            (ear, center)
        };
        Notes { center: Some(center), _ear: Some(ear) }
    }

    /// Takes the place of one with the same key.
    pub fn show(&self, note: &Note) {
        let request = request(note);
        self.once_asked(move |center| {
            let done = None::<&DynBlock<dyn Fn(*mut NSError)>>;
            // SAFETY: nobody waits for the end of it.
            let _: () = unsafe { msg_send![center, addNotificationRequest: &*request, withCompletionHandler: done] };
        });
    }

    pub fn take_back(&self, key: &str) {
        let keys = NSArray::from_retained_slice(&[NSString::from_str(key)]);
        self.once_asked(move |center| {
            // SAFETY: takes the keys as texts.
            let _: () = unsafe { msg_send![center, removeDeliveredNotificationsWithIdentifiers: &*keys] };
        });
    }

    /// The first time macOS asks the person, and from then on it knows. Taking one back goes the same way, so that it
    /// never overtakes the one it is for.
    fn once_asked(&self, then: impl Fn(&AnyObject) + 'static) {
        let Some(center) = self.center.clone() else { return };
        let this = center.clone();
        let answer = RcBlock::new(move |allowed: Bool, _: *mut NSError| {
            static REFUSED: Once = Once::new();
            if !allowed.as_bool() {
                REFUSED.call_once(|| log::add("macOS shows no notifications of this app"));
            }
            then(&this);
        });
        // SAFETY: the centre calls `answer` with these two, once.
        let _: () = unsafe { msg_send![&*center, requestAuthorizationWithOptions: NUMBER_AND_BANNER, completionHandler: &*answer] };
    }
}

fn request(note: &Note) -> Retained<AnyObject> {
    let [key, title, body] = [&note.key, &note.title, &note.body].map(|text| NSString::from_str(text));
    // SAFETY: an empty content that takes two texts, and a request made of it that is shown at once.
    unsafe {
        let content: Retained<AnyObject> = msg_send![class!(UNMutableNotificationContent), new];
        let _: () = msg_send![&*content, setTitle: &*title];
        let _: () = msg_send![&*content, setBody: &*body];
        let at_once = None::<&AnyObject>;
        msg_send![class!(UNNotificationRequest), requestWithIdentifier: &*key, content: &*content, trigger: at_once]
    }
}

/// As far as it goes without the centre: that one would ask whoever sits at this Mac.
#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    define_class!(
        /// What the centre hands over after a click, as far as `Ear` looks into it.
        #[unsafe(super(NSObject))]
        #[ivars = Retained<AnyObject>]
        struct Response;

        impl Response {
            #[unsafe(method_id(notification))]
            fn notification(&self) -> Retained<Response> {
                // SAFETY: counts this object once more.
                unsafe { msg_send![self, self] }
            }

            #[unsafe(method_id(request))]
            fn request(&self) -> Retained<AnyObject> {
                self.ivars().clone()
            }
        }
    );

    #[test]
    fn a_notification_holds_its_texts_and_its_key_comes_back_with_a_click() {
        let note = Note { key: "tag 7".into(), title: "Sam".into(), body: "hello".into(), stays: false };
        let request = request(&note);
        // SAFETY: both are texts of the content that was just made.
        let [title, body] = unsafe {
            let content: Retained<AnyObject> = msg_send![&*request, content];
            let texts: [Retained<NSString>; 2] = [msg_send![&*content, title], msg_send![&*content, body]];
            texts.map(|text| text.to_string())
        };
        assert_eq!([title, body], ["Sam", "hello"]);

        let (tell, told) = mpsc::channel();
        let ended = tell.clone();
        let ear = Ear::alloc().set_ivars(Box::new(move |key| tell.send(key).unwrap()) as Clicked);
        let done = RcBlock::new(move || ended.send("done".to_owned()).unwrap());
        // SAFETY: NSObject's init twice, and the method as the centre calls it.
        unsafe {
            let ear: Retained<Ear> = msg_send![super(ear), init];
            let response: Retained<Response> = msg_send![super(Response::alloc().set_ivars(request)), init];
            let center = &*response;
            let _: () = msg_send![&*ear, userNotificationCenter: center, didReceiveNotificationResponse: &*response, withCompletionHandler: &*done];
        }
        assert_eq!([told.recv().unwrap(), told.recv().unwrap()], ["tag 7", "done"]);
    }
}
