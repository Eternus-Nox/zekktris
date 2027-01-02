//! Whether Zekktris starts with the computer. Windows starts everything that stands under one key of its registry.

use super::{id, registry};
use registry::HKEY_CURRENT_USER;
use std::env;
use std::path::Path;

const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
/// What somebody switches off in the settings of Windows stays under the first key. Here it says that it doesn't count.
const SWITCHED_OFF: &str = r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";

pub fn starts_at_login() -> Option<bool> {
    let program = env::current_exe().ok()?;
    let stands = registry::text(HKEY_CURRENT_USER, RUN, &id()).is_some_and(|command| starts(&command, &program));
    let off = registry::bytes(HKEY_CURRENT_USER, SWITCHED_OFF, &id()).is_some_and(|is| is_off(&is));
    Some(stands && !off)
}

/// Gives what is true afterwards. The Electron app writes the same under the same name.
pub fn start_at_login(on: bool) -> bool {
    if let Ok(program) = env::current_exe()
        && on
    {
        registry::write(RUN, &id(), &format!("\"{}\" {}", program.display(), crate::HIDDEN));
        registry::remove(SWITCHED_OFF, &id());
    } else {
        registry::remove(RUN, &id());
    }
    starts_at_login().unwrap_or(false)
}

/// Here the program is told with `--hidden`.
pub fn started_at_login() -> bool {
    false
}

/// Not some other Zekktris that lay elsewhere once.
fn starts(command: &str, program: &Path) -> bool {
    let program = program.to_string_lossy().to_lowercase();
    command.trim_start_matches('"').to_lowercase().starts_with(&program)
}

/// Windows writes twelve bytes. In the first one the lowest bit says "off", and behind it stands since when.
fn is_off(is: &[u8]) -> bool {
    is.first().is_some_and(|first| first & 1 == 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_this_program_counts() {
        let here = Path::new(r"C:\Users\Zoë\AppData\Local\Programs\Zekktris\Zekktris.exe");
        assert!(starts(r#""C:\Users\Zoë\AppData\Local\Programs\Zekktris\Zekktris.exe" --hidden"#, here));
        assert!(starts(r"c:\users\zoë\appdata\local\programs\zekktris\zekktris.exe --hidden", here));
        assert!(!starts(r#""C:\Old\Zekktris.exe" --hidden"#, here));
        assert!(!starts("", here));
    }

    #[test]
    fn what_windows_has_switched_off_is_off() {
        assert!(is_off(&[3, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8]) && is_off(&[7]));
        assert!(!is_off(&[2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]) && !is_off(&[6]) && !is_off(&[]));
    }

    /// Under the id of the tests, and only for a moment.
    #[test]
    fn it_can_be_switched_on_and_off() {
        assert_eq!(starts_at_login(), Some(false));
        assert!(start_at_login(true));
        let command = registry::text(HKEY_CURRENT_USER, RUN, "test.zekktris.desktop").unwrap();
        assert!(command.starts_with('"') && command.ends_with("\" --hidden"), "{command}");
        assert_eq!(starts_at_login(), Some(true));
        assert!(!start_at_login(false));
        assert_eq!(registry::text(HKEY_CURRENT_USER, RUN, "test.zekktris.desktop"), None);
    }
}
