//! Settings, from the environment.
//!
//! An empty value counts as not set: Compose passes one for whatever `.env`
//! doesn't have.

use crate::js;
use std::ops::RangeInclusive;

/// Above it JavaScript skips some.
const MOST: u64 = (1 << 53) - 1;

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
        self.even_empty(name).filter(|v| !v.is_empty())
    }

    /// For where Node makes something else of an empty one than of none.
    pub fn even_empty(&self, name: &str) -> Option<String> {
        (self.get)(name)
    }

    /// What is on unless somebody switches it off.
    pub fn is_on(&self, name: &str) -> bool {
        !matches!(self.text(name).as_deref(), Some("false" | "0"))
    }

    pub fn required(&mut self, name: &str) -> String {
        self.required_as(name, |text| Ok(text.to_owned())).unwrap_or_default()
    }

    /// `None`: that is one of the problems now.
    pub fn required_as<T>(&mut self, name: &str, parse: impl Fn(&str) -> Result<T, &'static str>) -> Option<T> {
        let value = self.text(name).ok_or("Required").and_then(|text| parse(&text));
        value.map_err(|problem| self.problems.push(format!("{name}: {problem}"))).ok()
    }

    /// It may be left out. But if it is there, it has to fit.
    pub fn expect(&mut self, name: &str, problem: &str, fits: impl Fn(&str) -> bool) {
        if self.text(name).is_some_and(|text| !fits(&text)) {
            self.problems.push(format!("{name}: {problem}"));
        }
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
        self.or(name, default, &problem, |text| whole(text, least..=most))
    }
}

/// However Node would take it: `5.0` and `1e3` too.
pub fn whole(text: &str, range: RangeInclusive<u64>) -> Option<u64> {
    let number = js::number(text);
    let fits = number.fract() == 0.0 && (0.0..=MOST as f64).contains(&number);
    fits.then_some(number as u64).filter(|number| range.contains(number))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What `z.coerce.number().int().min(0)` makes of them.
    #[test]
    fn a_number_is_what_node_takes_it_for() {
        let read = |text: &str| {
            let mut s = Settings::new(|_| Some(text.to_owned()));
            let number = s.number("N", 7, 0, u64::MAX);
            s.problems.is_empty().then_some(number)
        };
        for (text, number) in [("5", 5), (" 5\r", 5), ("08", 8), ("5.0", 5), ("5.", 5), ("1e3", 1000), ("100e-2", 1), ("0x10", 16), ("0b11", 3), ("+5", 5), ("-0", 0), (" ", 0), ("9007199254740991", MOST)] {
            assert_eq!(read(text), Some(number), "{text:?}");
        }
        for text in ["-5", "5.5", ".5", "5m", "1,000", "1_000", "1 000", "--5", "NaN", "nan", "inf", "Infinity", "1e400", "9007199254740992", "18446744073709551616", "٣"] {
            assert_eq!(read(text), None, "{text:?}");
        }
        // Here alone nothing is as good as none.
        assert_eq!(read(""), Some(7));
        assert_eq!([whole("1023", 0..=1023), whole("1024", 0..=1023), whole("0", 1..=9)], [Some(1023), None, None]);
    }
}
