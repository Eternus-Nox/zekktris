//! Chromium locks each page into a process that reaches nothing on this computer. For that a program has to be allowed a
//! small world of its own ("user namespaces"). Some systems allow that only to programs they know: Ubuntu since 23.10, by
//! AppArmor. There somebody has to allow it once, with an administrator's password. Without it Zekktris doesn't start.

use super::gtk::{self, Asks, Button, Says};
use super::program;
use std::ffi::CStr;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::{env, fs, io, process};
use zekktris_desktop::config::Theme;
use zekktris_desktop::log;

/// Given to the program when it runs as administrator. It writes the rule for its own file, and ends.
pub const SET_UP: &str = "--set-up-sandbox";

const RULES: &str = "/etc/apparmor.d";
/// AppArmor stands in the way, and a rule helps.
const RESTRICTED: &str = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";

// ── Before Chromium starts ──

/// Comes back only if Chromium can lock its pages in.
pub fn ensure(theme: &Theme) {
    if works() {
        return;
    }
    log::add("this computer doesn't let the program lock its pages in, so it can't start yet");
    let asks = Setup { program: program(), child: None };
    let first = asks.first();
    eprintln!("{}\n{}\n{}", first.heading, first.text, first.line.as_deref().unwrap_or_default());
    gtk::show(theme, &first, Box::new(asks));
    process::exit(1);
}

/// Tries what Chromium will do, in a process of its own that ends at once.
fn works() -> bool {
    // SAFETY: both only ask for a number.
    let (user, group) = unsafe { (libc::geteuid(), libc::getegid()) };
    let line = |number: u32| format!("{number} {number} 1\n");
    let files = [
        (c"/proc/self/setgroups", "deny".to_owned()),
        (c"/proc/self/uid_map", line(user)),
        (c"/proc/self/gid_map", line(group)),
    ];
    let mut look = Command::new("/proc/self/exe");
    // SAFETY: it runs in the new process before that has become another program, and it never does. Until then nothing but
    // plain questions to the system is allowed, and no memory may be asked for. That holds: all texts are ready.
    unsafe {
        look.pre_exec(move || {
            let own_world = libc::CLONE_NEWUSER | libc::CLONE_NEWPID | libc::CLONE_NEWNET;
            let is_there = libc::unshare(own_world) == 0 && files.iter().all(|(file, text)| write_to(file, text.as_bytes()));
            // Where it is only allowed in name, this last step fails.
            let locked = is_there && libc::chroot(c"/proc/self/fdinfo".as_ptr()) == 0;
            libc::_exit(if locked { 0 } else { 1 })
        });
    }
    look.stdin(Stdio::null()).status().is_ok_and(|ended| ended.success())
}

/// # Safety
/// It asks for no memory, so it can be called between a fork and its end.
unsafe fn write_to(file: &CStr, text: &[u8]) -> bool {
    // SAFETY: a path that ends with a zero, and a text with its length.
    unsafe {
        let open = libc::open(file.as_ptr(), libc::O_WRONLY | libc::O_CLOEXEC);
        open >= 0 && libc::write(open, text.as_ptr().cast(), text.len()) == text.len() as isize && libc::close(open) == 0
    }
}

/// What the window has to do with. It stays until the sandbox works, or somebody quits.
struct Setup {
    program: PathBuf,
    /// Asks for the password, and then writes the rule.
    child: Option<Child>,
}

impl Setup {
    fn first(&self) -> Says {
        let why = "Zekktris locks every page it shows into a box, so that nothing can get out of it. This system allows that only to \
                   programs it knows, and it doesn't know Zekktris yet.";
        if fs::read_to_string(RESTRICTED).unwrap_or_default().trim() != "1" {
            return Says {
                heading: "Zekktris can't start on this computer".into(),
                text: "Zekktris locks every page it shows into a box, so that nothing can get out of it. Here an administrator has \
                       switched off what it needs for that: \"user namespaces\". It doesn't start without them."
                    .into(),
                line: None,
                button: None,
            };
        }
        // SAFETY: only asks for a number.
        let person = unsafe { libc::geteuid() };
        if let Err(odd) = rule(&self.program, person).and_then(|_| belongs_to(&self.program, person)) {
            return Says {
                heading: "Put Zekktris into another folder first".into(),
                text: format!("{why}\n\nIt can be told once, but not for the place where this file lies: {odd}"),
                line: None,
                button: None,
            };
        }
        if !is_there("pkexec") {
            return self.by_hand("Zekktris has to be set up once", why);
        }
        Says {
            heading: "Zekktris has to be set up once".into(),
            text: format!("{why}\n\n\"Set up\" tells it. For that the system asks for an administrator's password, only this one time."),
            line: None,
            button: Some(Button { title: "Set up", waits: false }),
        }
    }

    fn by_hand(&self, heading: &str, text: &str) -> Says {
        Says {
            heading: heading.into(),
            text: format!("{text}\n\nYou can also tell it in a terminal. Paste this line there, and then start Zekktris again:"),
            line: Some(format!("sudo {} {SET_UP}", in_a_terminal(&self.program))),
            button: is_there("pkexec").then_some(Button { title: "Set up", waits: false }),
        }
    }

    /// Anew, because the system looks for its rule only when a program starts.
    fn start_again(&self) -> Says {
        let error = Command::new(&self.program).args(env::args_os().skip(1)).exec();
        self.by_hand("Zekktris is set up", &format!("But it couldn't start again: {error}."))
    }
}

impl Asks for Setup {
    /// `pkexec` shows the desktop's own question for the password, and runs exactly this one program. No shell reads any
    /// of it.
    fn pressed(&mut self) -> Says {
        match Command::new("pkexec").arg(&self.program).arg(SET_UP).stdin(Stdio::null()).spawn() {
            Ok(child) => self.child = Some(child),
            Err(_) => return self.by_hand("Zekktris isn't set up yet", "The system couldn't ask for the password."),
        }
        Says { button: Some(Button { title: "Set up", waits: true }), ..self.first() }
    }

    fn look(&mut self) -> Option<Says> {
        let ended = self.child.as_mut()?.try_wait().ok()??;
        self.child = None;
        log::add(&format!("setting it up ended with {ended}"));
        Some(if ended.success() {
            self.start_again()
        } else {
            self.by_hand("Zekktris isn't set up yet", "Nobody has given the password, or it didn't work.")
        })
    }
}

fn is_there(command: &str) -> bool {
    env::split_paths(&env::var_os("PATH").unwrap_or_default()).any(|folder| folder.join(command).is_file())
}

/// A path as one word for a shell. In single quotes nothing means anything but the next one.
fn in_a_terminal(program: &Path) -> String {
    format!("'{}'", program.display().to_string().replace('\'', r"'\''"))
}

// ── As administrator ──

/// Writes the rule for the file this was started from, and loads it.
pub fn set_up() -> process::ExitCode {
    match write_rule() {
        Ok(()) => process::ExitCode::SUCCESS,
        Err(why) => {
            eprintln!("Zekktris couldn't be set up: {why}");
            process::ExitCode::FAILURE
        }
    }
}

fn write_rule() -> io::Result<()> {
    // Both programs that can have started this say who has asked them.
    let person = ["PKEXEC_UID", "SUDO_UID"].iter().find_map(|name| env::var(name).ok()?.parse().ok()).unwrap_or(0);
    let program = program();
    belongs_to(&program, person).map_err(io::Error::other)?;
    let text = rule(&program, person).map_err(io::Error::other)?;
    // One for each person, so that it takes the place of the last one when somebody has moved the file.
    let (file, new) = (Path::new(RULES).join(name(person)), Path::new(RULES).join(format!(".{}.new", name(person))));
    fs::write(&new, text)?;
    fs::set_permissions(&new, fs::Permissions::from_mode(0o644))?;
    fs::rename(&new, &file)?;
    load(&file).inspect_err(|_| drop(fs::remove_file(&file)))
}

fn load(rule: &Path) -> io::Result<()> {
    let parser = ["/usr/sbin/apparmor_parser", "/sbin/apparmor_parser"].into_iter().find(|it| Path::new(it).is_file());
    let parser = parser.ok_or_else(|| io::Error::other("there is no apparmor_parser"))?;
    let ended = Command::new(parser).arg("--replace").arg(rule).env_clear().stdin(Stdio::null()).status()?;
    if ended.success() { Ok(()) } else { Err(io::Error::other("AppArmor doesn't take the rule")) }
}

fn name(person: u32) -> String {
    format!("zekktris-{person}")
}

/// A rule that allows exactly this file what it needs, and takes nothing away from it.
fn rule(program: &Path, person: u32) -> Result<String, &'static str> {
    let path = program.to_str().filter(|path| path.starts_with('/') && path.len() < 1_000);
    let path = path.ok_or("its path can't be read.")?;
    // In such a file some letters mean something: a star any name, quotes the end of the path. None of them gets in there.
    let is_plain = |letter: char| letter.is_alphanumeric() || " /._-+()".contains(letter);
    if !path.chars().all(is_plain) {
        return Err("its path has letters in it that have a meaning there. Use only usual ones and digits.");
    }
    let name = name(person);
    Ok(format!(
        "# Lets Zekktris lock the pages it shows into a box of their own. Written by Zekktris.\n\
         abi <abi/4.0>,\ninclude <tunables/global>\n\nprofile {name} \"{path}\" flags=(unconfined) {{\n  userns,\n}}\n"
    ))
}

/// Otherwise somebody else could put a program of theirs there, and the rule would count for that.
fn belongs_to(program: &Path, person: u32) -> Result<(), &'static str> {
    for it in program.ancestors() {
        let about = fs::symlink_metadata(it).map_err(|_| "there is no such file.")?;
        if about.mode() & 0o002 != 0 || ![0, person].contains(&about.uid()) {
            return Err("somebody else could change what lies there. Put it into a folder of your own.");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_rule_is_for_exactly_this_file() {
        let text = rule(Path::new("/home/zoë/My Apps/Zekktris (1).AppImage"), 1000).unwrap();
        assert!(text.contains("profile zekktris-1000 \"/home/zoë/My Apps/Zekktris (1).AppImage\" flags=(unconfined) {\n  userns,\n}\n"), "{text}");
        assert_eq!(text.matches("profile ").count(), 1);
    }

    #[test]
    fn nothing_that_means_something_gets_into_the_rule() {
        for odd in [
            "/home/sam/*", "/home/sam/a\" {}\nprofile x /** {}", "/home/sam/a\nb", "/home/sam/{a,b}", "/home/sam/@{HOME}", "/a\\b", "/a#b", "/a?b",
            "/a[b]", "/a^b", "/a\tb", "/a\u{0}b", "/a\u{202e}b", "relative/Zekktris.AppImage", "",
        ] {
            assert!(rule(Path::new(odd), 1000).is_err(), "{odd:?}");
        }
        assert!(rule(Path::new(&format!("/{}", "a".repeat(2_000))), 1000).is_err());
    }

    #[test]
    fn a_file_that_others_can_change_gets_no_rule() {
        // SAFETY: asks for a number.
        let me = unsafe { libc::geteuid() };
        let folder = env::temp_dir().join(format!("zekktris-rule-{}", process::id()));
        fs::create_dir_all(&folder).unwrap();
        let file = folder.join("Zekktris.AppImage");
        fs::write(&file, "").unwrap();
        // Everybody may write into the folder for temporary files.
        assert!(belongs_to(&file, me).is_err());
        assert!(belongs_to(Path::new("/nowhere/Zekktris.AppImage"), me).is_err());
        assert_eq!(belongs_to(Path::new("/usr/bin/env"), me), Ok(()));
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn a_terminal_reads_the_path_as_one_word() {
        assert_eq!(in_a_terminal(Path::new("/a b/c$(d)'e")), r"'/a b/c$(d)'\''e'");
    }
}
