//! What is done here without being asked. RUST_JOBS says which of it.

use zk_app::jobs::Job;

pub fn all() -> Vec<&'static Job> {
    [zk_accounts::jobs::ALL, zk_admin::jobs::ALL, zk_chat::jobs::ALL, zk_guilds::jobs::ALL, zk_people::jobs::ALL].into_iter().flatten().collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;
    use std::time::Duration;
    use zk_app::jobs::{Settings, When, first_after, once_after};
    use zk_core::settings;

    const NODE: &str = concat!(include_str!("../../../../apps/api/src/jobs.ts"), include_str!("../../../../apps/api/src/services/gatewayJobs.ts"));

    /// What stands in Node's `every: 30 * SECOND`, or `first: …`. A setting is a day.
    fn time(of: &str, which: &str) -> Option<Duration> {
        let (_, text) = of.split_once(&format!("{which}: "))?;
        let number = |word: &str| match word {
            "SECOND" => 1000,
            "MINUTE" => 60 * 1000,
            "HOUR" => 60 * 60 * 1000,
            setting if setting.starts_with("env.") => 24,
            number => number.replace('_', "").parse().unwrap(),
        };
        Some(Duration::from_millis(text.split(',').next()?.split(" * ").map(number).product()))
    }

    /// One under another name would be done twice, or by nobody.
    #[test]
    fn each_has_the_name_and_the_time_that_it_has_in_node() {
        let names: BTreeSet<&str> = all().into_iter().map(|job| job.name).collect();
        assert_eq!(names.len(), all().len());
        let settings = Settings::read(&mut settings::Settings::new(|_| None));
        // In Node that one has a time of its own (services/cdnRekey.ts). Both may do it.
        for job in all().into_iter().filter(|job| job.name != "old-links") {
            let (_, of) = NODE.split_once(&format!("name: '{}'", job.name)).unwrap_or_else(|| panic!("{}", job.name));
            let (of, _) = of.split_once("run:").unwrap();
            let when = match (time(of, "first"), time(of, "every")) {
                (first, Some(every)) => first_after(first.unwrap_or(every), every),
                (first, None) => once_after(first.unwrap()),
            };
            let when = if job.name == "left-the-gateway" { when.map(When::after_the_gateways) } else { when };
            assert_eq!((job.when)(&settings), when, "{}", job.name);
        }
    }
}
