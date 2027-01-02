//! What the whole computer does: whether somebody uses it, whether its screen can be seen, and staying awake in a call.

use super::hidden_window;
use std::cell::RefCell;
use std::os::windows::io::{FromRawHandle, OwnedHandle};
use std::rc::Rc;
use windows::Win32::Foundation::*;
use windows::Win32::System::Power::*;
use windows::Win32::System::RemoteDesktop::*;
use windows::Win32::System::SystemInformation::GetTickCount;
use windows::Win32::System::SystemServices::{GUID_SESSION_DISPLAY_STATUS, POWER_REQUEST_CONTEXT_VERSION};
use windows::Win32::System::Threading::{POWER_REQUEST_CONTEXT_SIMPLE_STRING, REASON_CONTEXT, REASON_CONTEXT_0};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::core::{BOOL, HSTRING, PWSTR, w};
use zekktris_desktop::app::Computer;
use zekktris_desktop::idle::Sample;

/// A look at the computer.
pub fn read_computer() -> Option<Sample> {
    if cfg!(feature = "stand-in") {
        return Some(Sample { untouched: 0, locked: false });
    }
    let mut last = LASTINPUTINFO { cbSize: size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
    // SAFETY: fills in a value that says itself how large it is, and asks for the time.
    let (known, now) = unsafe { (GetLastInputInfo(&mut last).as_bool(), GetTickCount()) };
    // Both count in milliseconds and begin again at 0 after 49 days.
    known.then(|| Sample { untouched: (now.wrapping_sub(last.dwTime) / 1_000).into(), locked: is_locked() || is_saving_the_screen() })
}

fn is_locked() -> bool {
    let (mut about, mut long) = (PWSTR::null(), 0);
    // SAFETY: Windows makes the value and says how long it is. It is given back after somebody has looked into it.
    unsafe {
        if WTSQuerySessionInformationW(None, WTS_CURRENT_SESSION, WTSSessionInfoEx, &mut about, &mut long).is_err() {
            return false;
        }
        let is: *const WTSINFOEXW = about.0.cast();
        let locked = long as usize >= size_of::<WTSINFOEXW>() && (*is).Data.WTSInfoExLevel1.SessionFlags == WTS_SESSIONSTATE_LOCK as i32;
        WTSFreeMemory(about.0.cast());
        locked
    }
}

/// Nobody is told when one begins, so it is only found by looking.
fn is_saving_the_screen() -> bool {
    let mut is = BOOL(0);
    // SAFETY: writes one such value.
    let known = unsafe { SystemParametersInfoW(SPI_GETSCREENSAVERRUNNING, 0, Some((&raw mut is).cast()), SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0)) };
    known.is_ok() && is.as_bool()
}

/// Windows gives a window's procedure nothing but numbers, so what it needs lies here.
struct Ear {
    tell: Rc<dyn Fn(Computer)>,
    sleep: Sleep,
}

/// Whether the whole computer sleeps, or its screen is dark. The website asks for no more than whether one of them is so.
#[derive(Default)]
struct Sleep {
    whole: bool,
    screen: bool,
}

thread_local! {
    static EAR: RefCell<Option<Ear>> = const { RefCell::new(None) };
    /// It holds for as long as this is here.
    static AWAKE: RefCell<Option<OwnedHandle>> = const { RefCell::new(None) };
}

/// Hears of it at once. A look from time to time would find most of it, only later.
pub fn watch_computer(tell: impl Fn(Computer) + 'static) {
    if cfg!(feature = "stand-in") {
        return;
    }
    listen(tell);
}

fn listen(tell: impl Fn(Computer) + 'static) -> HWND {
    EAR.set(Some(Ear { tell: Rc::new(tell), sleep: Sleep::default() }));
    let window = hidden_window(w!("ZekktrisComputer"), Some(HWND_MESSAGE), heard);
    // SAFETY: the window lives as long as the program.
    unsafe {
        let _ = WTSRegisterSessionNotification(window, NOTIFY_FOR_THIS_SESSION);
        let _ = RegisterSuspendResumeNotification(HANDLE(window.0), DEVICE_NOTIFY_WINDOW_HANDLE);
        let _ = RegisterPowerSettingNotification(HANDLE(window.0), &GUID_SESSION_DISPLAY_STATUS, DEVICE_NOTIFY_WINDOW_HANDLE);
    }
    window
}

extern "system" fn heard(window: HWND, message: u32, what: WPARAM, more: LPARAM) -> LRESULT {
    match (message, what.0 as u32) {
        // The last two: somebody else signs in here, or the person used this computer from afar and has gone.
        (WM_WTSSESSION_CHANGE, WTS_SESSION_LOCK | WTS_CONSOLE_DISCONNECT | WTS_REMOTE_DISCONNECT) => tell(Computer::Locked),
        (WM_WTSSESSION_CHANGE, WTS_SESSION_UNLOCK) => tell(Computer::Unlocked(read_computer())),
        (WM_POWERBROADCAST, PBT_APMSUSPEND) => sleeps(|sleep| sleep.whole = true),
        (WM_POWERBROADCAST, PBT_APMRESUMEAUTOMATIC) => sleeps(|sleep| sleep.whole = false),
        (WM_POWERBROADCAST, PBT_POWERSETTINGCHANGE) => {
            // SAFETY: this is what comes with such a message, and only the screen was asked for. 0: it is dark.
            let dark = unsafe { (*(more.0 as *const POWERBROADCAST_SETTING)).Data[0] } == 0;
            sleeps(|sleep| sleep.screen = dark);
        }
        // SAFETY: passes on what came.
        _ => return unsafe { DefWindowProcW(window, message, what, more) },
    }
    LRESULT(1)
}

fn tell(what: Computer) {
    if let Some(tell) = EAR.with_borrow(|ear| ear.as_ref().map(|ear| ear.tell.clone())) {
        tell(what);
    }
}

fn sleeps(change: impl FnOnce(&mut Sleep)) {
    let (before, now) = EAR.with_borrow_mut(|ear| {
        let Some(Ear { sleep, .. }) = ear else { return (false, false) };
        let before = sleep.whole || sleep.screen;
        change(sleep);
        (before, sleep.whole || sleep.screen)
    });
    if before != now {
        tell(if now { Computer::Asleep } else { Computer::Awake(read_computer()) });
    }
}

/// In a call the computer doesn't fall asleep by itself. Its screen may go dark: the website keeps that on while
/// somebody looks at the call.
pub fn stay_awake(stays: bool) {
    AWAKE.set(if stays { awake() } else { None });
}

fn awake() -> Option<OwnedHandle> {
    let why = HSTRING::from("A call is on");
    let because = REASON_CONTEXT {
        Version: POWER_REQUEST_CONTEXT_VERSION,
        Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
        Reason: REASON_CONTEXT_0 { SimpleReasonString: PWSTR(why.as_ptr().cast_mut()) },
    };
    // SAFETY: the text lives until Windows has its own copy, and nobody else has the handle it gives.
    unsafe {
        let request = PowerCreateRequest(&because).ok()?;
        // The second one is for computers that only doze: there the program itself must go on, too.
        for what in [PowerRequestSystemRequired, PowerRequestExecutionRequired] {
            let _ = PowerSetRequest(request, what);
        }
        Some(OwnedHandle::from_raw_handle(request.0))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;
    use std::sync::mpsc;

    #[test]
    fn the_computer_can_be_read() {
        let Some(Sample { untouched, locked }) = read_computer() else { return };
        assert!(untouched < 50 * 24 * 3600, "{untouched}");
        assert!(!locked, "nobody locks the computer that runs this");
    }

    #[test]
    fn a_lock_and_sleep_are_heard() {
        let (send, told) = mpsc::channel();
        let ear = listen(move |what| send.send(what).unwrap());
        let say = |message, what: u32, more: isize| {
            // SAFETY: the window belongs to this thread, and `more` points to what belongs to the message.
            unsafe { SendMessageW(ear, message, Some(WPARAM(what as usize)), Some(LPARAM(more))) };
            told.try_recv().ok()
        };
        let screen = |on: u8| POWERBROADCAST_SETTING { PowerSetting: GUID_SESSION_DISPLAY_STATUS, DataLength: 4, Data: [on] };
        let (dark, bright) = (screen(0), screen(1));
        let (dark, bright) = (&raw const dark as isize, &raw const bright as isize);
        // Windows says at once how the screen is now, and that isn't news.
        while told.try_recv().is_ok() {}

        assert_eq!(say(WM_WTSSESSION_CHANGE, WTS_SESSION_LOCK, 1), Some(Computer::Locked));
        assert!(matches!(say(WM_WTSSESSION_CHANGE, WTS_SESSION_UNLOCK, 1), Some(Computer::Unlocked(Some(_)))));
        assert_eq!(say(WM_WTSSESSION_CHANGE, WTS_REMOTE_DISCONNECT, 1), Some(Computer::Locked));
        // First its screen goes dark, then all of it, and it wakes the other way round.
        assert_eq!(say(WM_POWERBROADCAST, PBT_POWERSETTINGCHANGE, dark), Some(Computer::Asleep));
        assert_eq!(say(WM_POWERBROADCAST, PBT_APMSUSPEND, 0), None);
        assert_eq!(say(WM_POWERBROADCAST, PBT_APMRESUMEAUTOMATIC, 0), None);
        assert!(matches!(say(WM_POWERBROADCAST, PBT_POWERSETTINGCHANGE, bright), Some(Computer::Awake(Some(_)))));
        assert_eq!(say(WM_POWERBROADCAST, PBT_POWERSETTINGCHANGE, bright), None);
    }

    /// Asks Windows itself. It answers only administrators, as GitHub's computers are.
    #[test]
    fn it_stays_awake_for_as_long_as_it_should() {
        let requests = || String::from_utf8_lossy(&Command::new("powercfg").arg("/requests").output().unwrap().stdout).into_owned();
        if !requests().contains("SYSTEM:") {
            return;
        }
        assert!(!requests().contains("A call is on"));
        stay_awake(true);
        stay_awake(true);
        assert!(requests().contains("A call is on"), "{}", requests());
        stay_awake(false);
        assert!(!requests().contains("A call is on"));
    }
}
