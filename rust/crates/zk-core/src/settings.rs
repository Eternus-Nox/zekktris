//! Settings, from the environment.
//!
//! An empty value counts as not set: Compose passes one for whatever `.env`
//! doesn't have.

pub struct Settings<F> {
    get: F,
    /// A line for each value that won't do.
    pub problems: Vec<String>,
}

impl<F: Fn(&str) -> Option<String>> Settings<F> {
    /// `get` looks a name up in the environment.
    pub fn new(get: F) -> Settings<F> {
        Settings { get, problems: Vec::new() }
    }

    pub fn text(&self, name: &str) -> Option<String> {
        (self.get)(name).filter(|v| !v.is_empty())
    }

    pub fn required(&mut self, name: &str) -> String {
        self.text(name).unwrap_or_else(|| {
            self.problems.push(format!("{name}: Required"));
            String::new()
        })
    }

    pub fn or<T>(&mut self, name: &str, default: T, problem: &str, parse: impl Fn(&str) -> Option<T>) -> T {
        let Some(text) = self.text(name) else {
            return default;
        };
        parse(text.trim()).unwrap_or_else(|| {
            self.problems.push(format!("{name}: {problem}"));
            default
        })
    }

    pub fn number(&mut self, name: &str, default: u64, least: u64, most: u64) -> u64 {
        let top = if most == u64::MAX { String::new() } else { format!(" to {most}") };
        let problem = format!("must be a whole number from {least}{top}");
        self.or(name, default, &problem, |v| {
            let digits = v.bytes().all(|b| b.is_ascii_digit());
            digits.then(|| v.parse().ok()).flatten().filter(|n| (least..=most).contains(n))
        })
    }
}
