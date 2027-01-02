//! Notifications, as Windows shows them: first at the edge of the screen, then behind the clock.

use super::pictures::BUILT_IN;
use super::{data_folder, id, registry, tray};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::{Arc, mpsc};
use std::{env, ffi::c_void, fs, thread};
use url::{Url, form_urlencoded};
use windows::Data::Xml::Dom::XmlDocument;
use windows::Foundation::TypedEventHandler;
use windows::UI::Notifications::{NotificationSetting, ToastNotification, ToastNotificationManager};
use windows::Win32::Foundation::{CLASS_E_NOAGGREGATION, E_ACCESSDENIED};
use windows::Win32::System::Com::{
    CLSCTX_LOCAL_SERVER, COINIT_MULTITHREADED, CoInitializeEx, CoRegisterClassObject, IClassFactory, IClassFactory_Impl,
    REGCLS_MULTIPLEUSE,
};
use windows::Win32::UI::Notifications::{
    INotificationActivationCallback, INotificationActivationCallback_Impl, NOTIFICATION_USER_INPUT_DATA,
};
use windows::core::{BOOL, GUID, HSTRING, IUnknown, Interface, PCWSTR, Ref, Result, implement};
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
    if let Err(why) = listen(clicked) {
        log::add(&format!("a click on a notification may leave the window behind: {:?}", why.code()));
    }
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

/// Windows shows none of a program it doesn't know. Name and picture stand above each of them. One that nobody has clicked
/// is still in its list when the app has ended, and a click on it starts the app again.
fn introduce() {
    let picture = data_folder().join("icon.png");
    let _ = fs::write(&picture, BUILT_IN);
    let (key, class) = (format!(r"Software\Classes\AppUserModelId\{}", id()), format!("{{{:?}}}", class()));
    registry::write(&key, "DisplayName", "Zekktris");
    registry::write(&key, "IconUri", &picture.to_string_lossy());
    registry::write(&key, "CustomActivator", &class);
    if let Ok(program) = env::current_exe() {
        registry::write(&format!(r"Software\Classes\CLSID\{class}\LocalServer32"), "", &format!("\"{}\"", program.display()));
    }
}

// ── Clicks ──

// Windows tells of each click twice: through a class of the program, and through the notification itself. Without the class
// the window would stay behind on Windows 10, where it may come forward only after such a call, and just its button in the
// taskbar would blink. Without the other one nobody would hear of a click while the app runs with an administrator's rights:
// then Windows can't call the class. The website closes a notification when it is clicked, so the second word finds nothing.

/// The name under which Windows finds who hears the clicks. Each was made once, for this.
fn class() -> GUID {
    GUID::from_u128(if id() == "com.zekktris.desktop" {
        0x3369e107_df65_5012_8b34_87cba3254d9a
    } else {
        0xd63f48e9_99a1_5965_a537_1ae86af121cd
    })
}

fn listen(clicked: &Clicked) -> Result<()> {
    let maker: IClassFactory = Maker(clicked.clone()).into();
    // SAFETY: the thread that begins this here stays for as long as the program, and Windows keeps the maker.
    unsafe {
        CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
        CoRegisterClassObject(&class(), &maker, CLSCTX_LOCAL_SERVER, REGCLS_MULTIPLEUSE)?;
    }
    Ok(())
}

#[implement(INotificationActivationCallback)]
struct Ear(Clicked);

impl INotificationActivationCallback_Impl for Ear_Impl {
    fn Activate(&self, _: &PCWSTR, what: &PCWSTR, _: *const NOTIFICATION_USER_INPUT_DATA, _: u32) -> Result<()> {
        // SAFETY: Windows gives a text that ends.
        if let Some(key) = unsafe { what.to_string() }.ok().and_then(|what| clicked_key(&what)) {
            // Windows allows it only now. A program that was started by the click has no other window yet.
            tray::come_forward();
            (self.0)(key);
        }
        Ok(())
    }
}

/// Windows asks for a new one each time.
#[implement(IClassFactory)]
struct Maker(Clicked);

impl IClassFactory_Impl for Maker_Impl {
    fn CreateInstance(&self, whole: Ref<IUnknown>, kind: *const GUID, to: *mut *mut c_void) -> Result<()> {
        if whole.is_some() {
            return Err(CLASS_E_NOAGGREGATION.into());
        }
        let ear: INotificationActivationCallback = Ear(self.0.clone()).into();
        // SAFETY: Windows gives both places.
        unsafe { ear.query(kind, to).ok() }
    }

    fn LockServer(&self, _: BOOL) -> Result<()> {
        Ok(())
    }
}

/// What a notification gives back when it is clicked. Written like this no letter of the key means anything else in there.
fn with_key(key: &str) -> String {
    form_urlencoded::Serializer::new(String::new()).append_pair("key", key).finish()
}

fn clicked_key(what: &str) -> Option<String> {
    form_urlencoded::parse(what.as_bytes()).find(|(name, _)| name == "key").map(|(_, key)| key.into_owned())
}

// ── What is shown ──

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
        clicked(key.clone());
        Ok(())
    }))?;
    let place = ToastNotificationManager::CreateToastNotifierWithId(id)?;
    // Until it has shown the first one of a program, Windows has no answer to this and calls that an error.
    if place.Setting().is_ok_and(|is| is != NotificationSetting::Enabled) {
        return Err(E_ACCESSDENIED.into());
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
        "<toast{kind} launch=\"{}\"><visual><binding template=\"ToastGeneric\"><text>{title}</text><text>{body}</text>\
         <image placement=\"appLogoOverride\" src=\"{picture}\"/></binding></visual>{button}<audio silent=\"true\"/></toast>",
        with_key(&note.key)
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
    fn a_click_gives_the_key_back() {
        for key in ["tag 7", "a=1&key=2", "\"><x y='", "Zoë\n\t%20+\u{1}\u{1F600}", ""] {
            let content = read(&Note { key: key.into(), ..note("Sam", false) }).unwrap();
            let given = content.DocumentElement().unwrap().GetAttribute(&"launch".into()).unwrap().to_string();
            assert_eq!(clicked_key(&given).as_deref(), Some(key));
        }
        assert_eq!(clicked_key("action=viewConversation"), None);
    }

    #[test]
    fn a_tag_is_short_and_belongs_to_one_key() {
        let long = "x".repeat(200);
        assert_eq!([tag(&long).len(), tag("").len()], [16, 16]);
        assert!(tag("tag 7") == tag("tag 7") && tag("tag 7") != tag("tag 8"));
    }
}
