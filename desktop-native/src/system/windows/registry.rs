//! Windows' registry: what is asked and written under one name.

use std::iter;
use windows::Win32::Foundation::WIN32_ERROR;
pub use windows::Win32::System::Registry::{HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
use windows::Win32::System::Registry::{REG_SZ, RRF_RT_REG_BINARY, RRF_RT_REG_DWORD, RRF_RT_REG_SZ, RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW};
use windows::core::{HSTRING, PCWSTR};

/// Nothing that is asked here is longer.
const LONGEST: usize = 4_096;

pub fn text(from: HKEY, key: &str, name: &str) -> Option<String> {
    let mut text = [0_u16; LONGEST / 2];
    let mut bytes = LONGEST as u32;
    // SAFETY: both names live until the call is over, and it writes into `text`, which is as long as it says.
    let read = unsafe {
        RegGetValueW(from, &HSTRING::from(key), &HSTRING::from(name), RRF_RT_REG_SZ, None, Some(text.as_mut_ptr().cast()), Some(&mut bytes))
    };
    // It always ends with a zero, and that counts.
    (read == WIN32_ERROR(0)).then(|| String::from_utf16_lossy(&text[..bytes as usize / 2]).trim_end_matches('\0').to_owned())
}

pub fn number(from: HKEY, key: &str, name: &str) -> Option<u32> {
    let mut number = 0_u32;
    let mut long = size_of::<u32>() as u32;
    // SAFETY: as above.
    let read = unsafe {
        RegGetValueW(from, &HSTRING::from(key), &HSTRING::from(name), RRF_RT_REG_DWORD, None, Some((&raw mut number).cast()), Some(&mut long))
    };
    (read == WIN32_ERROR(0)).then_some(number)
}

pub fn bytes(from: HKEY, key: &str, name: &str) -> Option<Vec<u8>> {
    let mut all = vec![0; LONGEST];
    let mut long = LONGEST as u32;
    // SAFETY: as above.
    let read = unsafe {
        RegGetValueW(from, &HSTRING::from(key), &HSTRING::from(name), RRF_RT_REG_BINARY, None, Some(all.as_mut_ptr().cast()), Some(&mut long))
    };
    all.truncate(long as usize);
    (read == WIN32_ERROR(0)).then_some(all)
}

/// Only in the person's own part: nobody else has to allow it. Makes what is missing on the way.
pub fn write(key: &str, name: &str, text: &str) -> bool {
    let text: Vec<u16> = text.encode_utf16().chain(iter::once(0)).collect();
    // SAFETY: all three texts live until the call is over, and the length is that of the last one.
    let wrote = unsafe {
        let (key, name) = (HSTRING::from(key), HSTRING::from(name));
        RegSetKeyValueW(HKEY_CURRENT_USER, &key, &name, REG_SZ.0, Some(text.as_ptr().cast()), size_of_val(&*text) as u32)
    };
    wrote == WIN32_ERROR(0)
}

/// The same for taking it away. What isn't there is gone, too.
pub fn remove(key: &str, name: &str) {
    // SAFETY: both names live until the call is over.
    let _ = unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, &HSTRING::from(key), PCWSTR(HSTRING::from(name).as_ptr())) };
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::System::Registry::RegDeleteTreeW;

    #[test]
    fn what_is_written_can_be_read_and_taken_away() {
        let key = format!(r"Software\test.zekktris.registry-{}", std::process::id());
        let read = || text(HKEY_CURRENT_USER, &key, "a name");
        assert_eq!(read(), None);
        assert!(write(&key, "a name", "\"C:\\Zoë's\\Zekktris.exe\" --hidden"));
        assert_eq!(read().as_deref(), Some("\"C:\\Zoë's\\Zekktris.exe\" --hidden"));
        assert!(write(&key, "a name", ""));
        assert_eq!(read().as_deref(), Some(""));
        assert_eq!(bytes(HKEY_CURRENT_USER, &key, "a name"), None, "a text isn't bytes");
        remove(&key, "a name");
        remove(&key, "a name");
        assert_eq!(read(), None);
        // SAFETY: the key this test has made.
        let _ = unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, &HSTRING::from(&key)) };
    }

    #[test]
    fn windows_says_what_it_is() {
        let build = text(HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows NT\CurrentVersion", "CurrentBuildNumber").unwrap();
        assert!(build.parse::<u32>().unwrap() >= 17_763, "{build}");
    }
}
