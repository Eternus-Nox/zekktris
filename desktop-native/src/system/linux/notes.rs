//! Notifications. The desktop shows them, each in its own way, and says over its bus when somebody clicks one.

use super::bus;
use super::pictures::BUILT_IN;
use super::{data_folder, id, word};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError, mpsc};
use std::{fs, thread};
use url::Url;
use zbus::blocking::Connection;
use zbus::zvariant::Value;
use zekktris_desktop::bridge::Note;
use zekktris_desktop::log;

const NAME: &str = "org.freedesktop.Notifications";
const AT: &str = "/org/freedesktop/Notifications";
/// What a click on the notification itself is called. Most desktops want a word for it, too, and few show it.
const CLICK: [&str; 2] = ["default", "Open"];

pub struct Notes(mpsc::Sender<Order>);

enum Order {
    Show(Note),
    TakeBack(String),
}

/// The desktop's number of each one that is there, and the website's key for it.
type Shown = Arc<Mutex<HashMap<u32, String>>>;

impl Notes {
    pub fn new(clicked: impl Fn(String) + Send + Sync + 'static) -> Notes {
        let (send, orders) = mpsc::channel();
        // The desktop takes its time with them now and then, and the window mustn't wait for that.
        thread::spawn(move || {
            if let Some(line) = bus::desktop() {
                let shown = Shown::default();
                listen(line, shown.clone(), clicked);
                carry_out(line, &orders, &shown);
            }
        });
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

fn listen(line: &'static Connection, shown: Shown, clicked: impl Fn(String) + Send + 'static) {
    bus::listen(line, "type='signal',interface='org.freedesktop.Notifications'", move |message| {
        let body = message.body();
        match bus::name_of(message).as_str() {
            what @ ("ActivationToken" | "ActionInvoked") => {
                // Others show notifications, too, and everybody hears of every click.
                let Ok((number, said)) = body.deserialize::<(u32, String)>() else { return };
                let Some(key) = all(&shown).get(&number).cloned() else { return };
                // The desktop's word comes first.
                if what == "ActivationToken" { word::given(&said) } else { clicked(key) }
            }
            "NotificationClosed" => {
                if let Ok((number, _)) = body.deserialize::<(u32, u32)>() {
                    all(&shown).remove(&number);
                }
            }
            _ => {}
        }
    });
}

fn carry_out(line: &Connection, orders: &mpsc::Receiver<Order>, shown: &Shown) {
    let (reads_marks, mut refused) = (reads_marks(line), false);
    for order in orders {
        match order {
            Order::Show(note) => {
                let before = number_of(shown, &note.key);
                match show(line, &note, before, reads_marks) {
                    Ok(number) => {
                        all(shown).retain(|_, key| *key != note.key);
                        all(shown).insert(number, note.key);
                    }
                    Err(_) if refused => {}
                    Err(why) => {
                        refused = true;
                        log::add(&format!("the desktop shows no notifications: {why}"));
                    }
                }
            }
            Order::TakeBack(key) => {
                if let Some(number) = number_of(shown, &key) {
                    let _ = line.call_method(Some(NAME), AT, Some(NAME), "CloseNotification", &number);
                }
            }
        }
    }
}

fn all(shown: &Shown) -> std::sync::MutexGuard<'_, HashMap<u32, String>> {
    shown.lock().unwrap_or_else(PoisonError::into_inner)
}

fn number_of(shown: &Shown, key: &str) -> Option<u32> {
    all(shown).iter().find(|(_, of)| *of == key).map(|(number, _)| *number)
}

/// Whether the desktop reads `<b>` and the like in what is said. Then a plain `<` has to be written in another way.
fn reads_marks(line: &Connection) -> bool {
    let answer = line.call_method(Some(NAME), AT, Some(NAME), "GetCapabilities", &());
    answer.is_ok_and(|answer| answer.body().deserialize::<Vec<String>>().is_ok_and(|all| all.iter().any(|it| it == "body-markup")))
}

fn show(line: &Connection, note: &Note, before: Option<u32>, reads_marks: bool) -> zbus::Result<u32> {
    let body = if reads_marks { in_marks(&note.body) } else { note.body.clone() };
    let picture = Url::from_file_path(picture()).map(String::from).unwrap_or_default();
    let id = id();
    let about: HashMap<&str, Value> = HashMap::from([
        ("desktop-entry", Value::from(id.as_str())),
        ("image-path", Value::from(picture.as_str())),
        // The website makes its own.
        ("suppress-sound", Value::from(true)),
        ("category", Value::from("im.received")),
    ]);
    // 0: until somebody does something about it. -1: as the desktop does it.
    let until = if note.stays { 0 } else { -1_i32 };
    let given = (crate::NAME, before.unwrap_or(0), picture.as_str(), note.title.as_str(), body.as_str(), &CLICK[..], about, until);
    line.call_method(Some(NAME), AT, Some(NAME), "Notify", &given)?.body().deserialize()
}

fn in_marks(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// Beside the words of each one stands the website's icon, in the colours of its theme.
fn picture() -> PathBuf {
    let picture = data_folder().join("note.png");
    if !picture.exists() {
        wear(BUILT_IN);
    }
    picture
}

pub fn wear(icon: &[u8]) {
    let picture = data_folder().join("note.png");
    if fs::read(&picture).is_ok_and(|is| is == icon) {
        return;
    }
    let _ = fs::write(picture, icon);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whatever_somebody_writes_is_only_text() {
        assert_eq!(in_marks("<img src=\"x\"> Tom & Jerry <3"), "&lt;img src=\"x\"&gt; Tom &amp; Jerry &lt;3");
    }
}
