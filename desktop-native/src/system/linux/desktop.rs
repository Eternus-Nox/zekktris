//! What the desktop knows about the program: small files in this person's own folder. One puts it into the menu of all
//! programs and says that it opens links of Zekktris, another one starts it at login.

use super::pictures::BUILT_IN;
use super::{id, program};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::{env, fs, io, thread};
use zekktris_desktop::log;

const SCHEME: &str = "x-scheme-handler/zekktris";

/// Under this name the desktop finds the program, also by its windows.
fn entry() -> String {
    format!("{}.desktop", id())
}

fn data() -> PathBuf {
    folder("XDG_DATA_HOME", ".local/share")
}

/// As the desktops have agreed. What isn't a whole path doesn't count.
pub fn folder(name: &str, usual: &str) -> PathBuf {
    let named = env::var_os(name).map(PathBuf::from).filter(|path| path.is_absolute());
    named.unwrap_or_else(|| env::home_dir().unwrap_or_default().join(usual))
}

/// Somebody has loaded one file and started it. From now on it is in the menu. Not for a program that only was built here.
pub fn introduce() {
    if env::var_os("APPIMAGE").is_none() {
        return;
    }
    thread::spawn(|| {
        let program = program();
        // Some desktops have a helper that has done so already, under a name of its own.
        if !is_there_already(&data().join("applications"), &program) && offer(&program).is_err() {
            log::add("it couldn't be put into the menu");
        }
    });
}

fn is_there_already(entries: &Path, program: &Path) -> bool {
    let others = fs::read_dir(entries).into_iter().flatten().flatten().filter(|file| *file.file_name() != *entry());
    others.map(|file| fs::read_to_string(file.path()).unwrap_or_default()).any(|text| starts(&text, program) && text.contains(SCHEME))
}

fn offer(program: &Path) -> io::Result<()> {
    let icons = data().join("icons/hicolor/256x256/apps");
    fs::create_dir_all(&icons)?;
    write(&icons.join(format!("{}.png", id())), BUILT_IN)?;
    let entries = data().join("applications");
    fs::create_dir_all(&entries)?;
    if !write(&entries.join(entry()), in_the_menu(program, &id()).as_bytes())? {
        return Ok(());
    }
    // Both belong to the desktop. Where one is missing, its work isn't needed or can't be done.
    run(Command::new("update-desktop-database").arg(&entries));
    run(Command::new("xdg-mime").args(["default", &entry(), SCHEME]));
    Ok(())
}

fn run(command: &mut Command) {
    let _ = command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
}

/// Whether anything had to be written.
fn write(file: &Path, what: &[u8]) -> io::Result<bool> {
    let is_new = fs::read(file).ok().as_deref() != Some(what);
    if is_new {
        fs::write(file, what)?;
    }
    Ok(is_new)
}

/// `TryExec`: where the file is gone, the entry is, too.
fn in_the_menu(program: &Path, id: &str) -> String {
    format!(
        "[Desktop Entry]\nType=Application\nName=Zekktris\nComment=Chat, voice and video for communities\nExec={} %u\nTryExec={}\n\
         Icon={id}\nTerminal=false\nCategories=Network;InstantMessaging;\nStartupNotify=true\nStartupWMClass={id}\nMimeType={SCHEME};\n",
        in_a_command(program),
        in_a_value(&program.to_string_lossy()),
    )
}

/// A path as one word of a command. In such a file a percent sign stands for something else.
fn in_a_command(program: &Path) -> String {
    let mut word = String::from("\"");
    for letter in program.to_string_lossy().chars() {
        match letter {
            '"' | '`' | '$' | '\\' => word.extend(['\\', letter]),
            '%' => word.push_str("%%"),
            _ => word.push(letter),
        }
    }
    word.push('"');
    in_a_value(&word)
}

/// Each value is one line, and in it a backslash means something.
fn in_a_value(text: &str) -> String {
    text.replace('\\', "\\\\").replace('\n', "\\n").replace('\r', "\\r").replace('\t', "\\t")
}

/// Whether such a file starts this program, and not some other Zekktris that lay elsewhere once.
fn starts(text: &str, program: &Path) -> bool {
    let (quoted, plain) = (in_a_command(program), in_a_value(&program.to_string_lossy()));
    text.lines().filter_map(|line| line.strip_prefix("Exec=")).any(|command| {
        let after = [quoted.as_str(), plain.as_str()].into_iter().find_map(|name| command.strip_prefix(name));
        after.is_some_and(|rest| rest.is_empty() || rest.starts_with(' '))
    })
}

// ── At login ──

fn at_login() -> PathBuf {
    folder("XDG_CONFIG_HOME", ".config").join("autostart").join(entry())
}

pub fn starts_at_login() -> Option<bool> {
    let text = fs::read_to_string(at_login()).unwrap_or_default();
    Some(starts(&text, &program()) && !is_off(&text))
}

/// Gives what is true afterwards.
pub fn start_at_login(on: bool) -> bool {
    let file = at_login();
    if on {
        let _ = file.parent().map(fs::create_dir_all);
        let _ = fs::write(&file, for_the_login(&program(), &id()));
    } else {
        let _ = fs::remove_file(&file);
    }
    starts_at_login().unwrap_or(false)
}

/// Here the program is told with `--hidden`.
pub fn started_at_login() -> bool {
    false
}

fn for_the_login(program: &Path, id: &str) -> String {
    format!(
        "[Desktop Entry]\nType=Application\nName=Zekktris\nExec={} {}\nTryExec={}\nIcon={id}\nTerminal=false\nX-GNOME-Autostart-enabled=true\n",
        in_a_command(program),
        crate::HIDDEN,
        in_a_value(&program.to_string_lossy()),
    )
}

/// The settings of a desktop leave the file where it is, and write into it that it doesn't count.
fn is_off(text: &str) -> bool {
    text.lines().map(str::trim).any(|line| ["Hidden=true", "X-GNOME-Autostart-enabled=false"].contains(&line))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_menu_names_exactly_this_file() {
        let text = in_the_menu(Path::new("/home/zoë/My Apps/Zekktris.AppImage"), "com.example");
        assert!(text.contains("\nExec=\"/home/zoë/My Apps/Zekktris.AppImage\" %u\nTryExec=/home/zoë/My Apps/Zekktris.AppImage\n"), "{text}");
        assert!(!text.contains("sandbox"));
        // Whatever somebody calls a folder stays one word, and no line begins in it.
        let odd = Path::new("/a\"b`c$d\\e%f\nExec=g/Z");
        assert_eq!(in_a_command(odd), r#""/a\\"b\\`c\\$d\\\\e%%f\nExec=g/Z""#);
        assert_eq!(in_the_menu(odd, "x").lines().filter(|line| line.starts_with("Exec=")).count(), 1);
    }

    #[test]
    fn only_this_program_counts() {
        let here = Path::new("/home/sam/Zekktris.AppImage");
        assert!(starts(&for_the_login(here, "x"), here) && starts(&in_the_menu(here, "x"), here));
        assert!(starts("[Desktop Entry]\nExec=/home/sam/Zekktris.AppImage %U\n", here));
        assert!(starts("Exec=/home/sam/Zekktris.AppImage", here));
        for other in ["Exec=/home/sam/Zekktris.AppImage.old %U", "Exec=\"/opt/Zekktris.AppImage\" --hidden", "Name=/home/sam/Zekktris.AppImage", ""] {
            assert!(!starts(other, here), "{other}");
        }
    }

    #[test]
    fn what_the_desktop_has_switched_off_is_off() {
        let text = for_the_login(Path::new("/a"), "x");
        assert!(!is_off(&text) && text.contains(" --hidden\n"));
        assert!(is_off(&format!("{text}Hidden=true\n")));
        assert!(is_off(&text.replace("enabled=true", "enabled=false")));
    }
}
