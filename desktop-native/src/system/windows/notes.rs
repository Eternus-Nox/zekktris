//! Notifications, as Windows shows them: first at the edge of the screen, then behind the clock.

use super::pictures::BUILT_IN;
use super::{data_folder, id, registry};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::{fs, thread};
use url::Url;
use windows::Data::Xml::Dom::XmlDocument;
use windows::Foundation::TypedEventHandler;
use windows::UI::Notifications::{NotificationSetting, ToastNotification, ToastNotificationManager};
use windows::core::{HSTRING, Result};
use zekktris_desktop::bridge::Note;
use zekktris_desktop::log;

/// Windows keeps no more of one program.
const MOST: usize = 20;
/// Where there is a tag there has to be a group.
const GROUP: &str = "notes";

pub struct Notes(mpsc::Sender<Order>);

enum Order {
    Show(Note),
    TakeBack(String),
}

/// Who is told which one somebody has clicked. That comes from threads of Windows.
type Clicked = Arc<dyn Fn(String) + Send + Sync>;

/// Somebody has clicked one, and the window hasn't come forward yet.
static CLICKED: AtomicBool = AtomicBool::new(false);

/// Whether the window comes forward because somebody has clicked a notification. It is true once for each click.
pub fn was_clicked() -> bool {
    CLICKED.swap(false, Ordering::SeqCst)
}

impl Notes {
    pub fn new(clicked: impl Fn(String) + Send + Sync + 'static) -> Notes {
        let (send, orders) = mpsc::channel();
        if !cfg!(feature = "stand-in") {
            // Windows takes its time with them now and then, and the window mustn't wait for that.
            thread::spawn(move || carry_out(&orders, &(Arc::new(clicked) as Clicked)));
        }
        Notes(send)
    }

    /// Takes the place of one with the same key.
    pub fn show(&self, note: &Note) {
        let _ = self.0.send(Order::Show(note.clone()));
    }

    pub fn take_back(&self, key: &str) {
        let _ = self.0.send(Order::TakeBack(key.to_owned()));
    }
}

fn carry_out(orders: &mpsc::Receiver<Order>, clicked: &Clicked) {
    introduce();
    trial::begin(clicked);
    let id = HSTRING::from(id());
    // What is left from before means nothing to the page that is about to open.
    let _ = ToastNotificationManager::History().and_then(|history| history.ClearWithId(&id));
    // Windows tells of a click for as long as they are here.
    let mut shown: Vec<ToastNotification> = vec![];
    let mut refused = false;
    for order in orders {
        match order {
            Order::Show(note) => match show(&note, &id, clicked) {
                Ok(toast) => {
                    shown.push(toast);
                    shown.drain(..shown.len().saturating_sub(MOST));
                }
                Err(_) if refused => {}
                Err(why) => {
                    refused = true;
                    log::add(&format!("Windows shows no notifications of this app: {:?}", why.code()));
                }
            },
            Order::TakeBack(key) => {
                let _ = ToastNotificationManager::History().and_then(|history| history.RemoveGroupedTagWithId(&tag(&key), &GROUP.into(), &id));
            }
        }
    }
}

/// Windows shows none of a program it doesn't know. Name and picture stand above each of them.
fn introduce() {
    let picture = data_folder().join("icon.png");
    let _ = fs::write(&picture, BUILT_IN);
    let key = format!(r"Software\Classes\AppUserModelId\{}", id());
    registry::write(&key, "DisplayName", "Zekktris");
    registry::write(&key, "IconUri", &picture.to_string_lossy());
}

/// Beside the words of each one stands the website's icon, in the colours of its theme. Windows reads it from there.
fn picture() -> PathBuf {
    data_folder().join("note.png")
}

pub fn wear(icon: &[u8]) {
    if fs::read(picture()).is_ok_and(|is| is == icon) {
        return;
    }
    let _ = fs::write(picture(), icon);
}

fn show(note: &Note, id: &HSTRING, clicked: &Clicked) -> Result<ToastNotification> {
    let content = XmlDocument::new()?;
    content.LoadXml(&HSTRING::from(described(note, &picture())))?;
    let toast = ToastNotification::CreateToastNotification(&content)?;
    toast.SetTag(&tag(&note.key))?;
    toast.SetGroup(&GROUP.into())?;
    let (key, clicked) = (note.key.clone(), clicked.clone());
    toast.Activated(&TypedEventHandler::new(move |_, _| {
        log::add("FRONT the event");
        CLICKED.store(true, Ordering::SeqCst);
        clicked(key.clone());
        Ok(())
    }))?;
    let place = ToastNotificationManager::CreateToastNotifierWithId(id)?;
    // Until it has shown the first one of a program, Windows has no answer to this and calls that an error.
    if place.Setting().is_ok_and(|is| is != NotificationSetting::Enabled) {
        return Err(windows::Win32::Foundation::E_ACCESSDENIED.into());
    }
    place.Show(&toast)?;
    Ok(toast)
}

/// Windows takes 64 letters at most, and a key can be longer. Nobody needs it after this start.
fn tag(key: &str) -> HSTRING {
    let mut hash = DefaultHasher::new();
    key.hash(&mut hash);
    HSTRING::from(format!("{:016x}", hash.finish()))
}

/// Without a sound: the website makes its own.
fn described(note: &Note, picture: &Path) -> String {
    let [title, body] = [&note.title, &note.body].map(|text| in_xml(text));
    let picture = Url::from_file_path(picture).map(|address| in_xml(address.as_str())).unwrap_or_default();
    // One that stays has to have a button. Windows writes its own word for "close" on it.
    let (kind, button) = if note.stays {
        (" scenario=\"reminder\"", "<actions><action activationType=\"system\" arguments=\"dismiss\" content=\"\"/></actions>")
    } else {
        ("", "")
    };
    format!(
        "<toast{kind}{}><visual><binding template=\"ToastGeneric\"><text>{title}</text><text>{body}</text>\
         <image placement=\"appLogoOverride\" src=\"{picture}\"/></binding></visual>{button}<audio silent=\"true\"/></toast>",
        trial::more(&note.key)
    )
}

/// Some letters mean something else there, and others mustn't be there at all: with one of those nothing would be shown.
fn in_xml(text: &str) -> String {
    let mut all = String::with_capacity(text.len());
    for letter in text.chars() {
        match letter {
            '&' => all.push_str("&amp;"),
            '<' => all.push_str("&lt;"),
            '>' => all.push_str("&gt;"),
            '\n' | '\t' => all.push(letter),
            '\u{fffe}' | '\u{ffff}' => {}
            _ if letter.is_control() => {}
            _ => all.push(letter),
        }
    }
    all
}

mod trial {
    use super::*;
    use windows::Win32::Foundation::CLASS_E_NOAGGREGATION;
    use windows::Win32::System::Com::*;
    use windows::Win32::UI::Notifications::*;
    use windows::core::{BOOL, GUID, IUnknown, Interface, PCWSTR, Ref, implement};

    const CLASS: GUID = GUID::from_u128(0xd63f48e9_99a1_5965_a537_1ae86af121cd);

    fn way() -> String {
        std::env::var("ZK_WAY").unwrap_or_default()
    }

    pub fn more(key: &str) -> String {
        match way().as_str() {
            "activator" => format!(" launch=\"{}\"", in_xml(key)),
            "protocol" => " activationType=\"protocol\" launch=\"zekktris://channel/5\"".into(),
            _ => String::new(),
        }
    }

    #[implement(INotificationActivationCallback)]
    struct Heard(Clicked);

    impl INotificationActivationCallback_Impl for Heard_Impl {
        fn Activate(&self, _: &PCWSTR, key: &PCWSTR, _: *const NOTIFICATION_USER_INPUT_DATA, _: u32) -> Result<()> {
            let key = unsafe { key.to_string() }.unwrap_or_default();
            log::add("FRONT the activator");
            CLICKED.store(true, Ordering::SeqCst);
            (self.0)(key);
            Ok(())
        }
    }

    #[implement(IClassFactory)]
    struct Factory(Clicked);

    impl IClassFactory_Impl for Factory_Impl {
        fn CreateInstance(&self, outer: Ref<IUnknown>, kind: *const GUID, to: *mut *mut core::ffi::c_void) -> Result<()> {
            if outer.is_some() {
                return Err(CLASS_E_NOAGGREGATION.into());
            }
            let it: INotificationActivationCallback = Heard(self.0.clone()).into();
            unsafe { it.query(kind, to).ok() }
        }

        fn LockServer(&self, _: BOOL) -> Result<()> {
            Ok(())
        }
    }

    pub fn begin(clicked: &Clicked) {
        let key = format!(r"Software\Classes\AppUserModelId\{}", id());
        if way() != "activator" {
            return;
        }
        registry::write(&key, "CustomActivator", &format!("{{{CLASS:?}}}"));
        let factory: IClassFactory = Factory(clicked.clone()).into();
        let (began, is) = unsafe {
            (CoInitializeEx(None, COINIT_MULTITHREADED), CoRegisterClassObject(&CLASS, &factory, CLSCTX_LOCAL_SERVER, REGCLS_MULTIPLEUSE))
        };
        log::add(&format!("FRONT activator {{{CLASS:?}}}: {began:?} {is:?}"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note(title: &str, stays: bool) -> Note {
        Note { key: "tag 7".into(), title: title.into(), body: "a\nb".into(), stays }
    }

    fn read(note: &Note) -> Result<XmlDocument> {
        let content = XmlDocument::new()?;
        content.LoadXml(&HSTRING::from(described(note, Path::new(r"D:\Zoë & Co\note.png")))).map(|()| content)
    }

    #[test]
    fn its_picture_is_found_in_every_folder() {
        let content = read(&note("Sam", false)).unwrap().GetXml().unwrap().to_string();
        assert!(content.contains("src=\"file:///D:/Zo%C3%AB%20&amp;%20Co/note.png\""), "{content}");
    }

    #[test]
    fn whatever_somebody_writes_is_only_text() {
        for title in ["</text><image src=\"http://x/\"/>", "Tom & Jerry <3", "\u{1}\u{b}\u{ffff}a\u{1F600}\u{0}", ""] {
            for stays in [false, true] {
                let content = read(&note(title, stays)).unwrap_or_else(|why| panic!("{title:?}: {why}"));
                let texts = content.GetElementsByTagName(&"text".into()).unwrap();
                let first = texts.Item(0).unwrap();
                let is = windows::core::Interface::cast::<windows::Data::Xml::Dom::IXmlNodeSerializer>(&first).unwrap().InnerText().unwrap();
                let seen: String = title.chars().filter(|letter| !letter.is_control() && *letter != '\u{ffff}').collect();
                assert_eq!((texts.Length().unwrap(), is.to_string()), (2, seen));
            }
        }
    }

    #[test]
    fn a_tag_is_short_and_belongs_to_one_key() {
        let long = "x".repeat(200);
        assert_eq!([tag(&long).len(), tag("").len()], [16, 16]);
        assert!(tag("tag 7") == tag("tag 7") && tag("tag 7") != tag("tag 8"));
    }
}
