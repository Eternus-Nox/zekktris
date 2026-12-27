//! What is answered here, by area. RUST_AREAS says which of them are in use.

use zk_app::routes::Route;

/// Each area and its routes.
fn all() -> impl Iterator<Item = (&'static str, &'static [Route])> {
    [zk_accounts::areas::ALL, zk_admin::areas::ALL, zk_chat::areas::ALL, zk_guilds::areas::ALL, zk_people::areas::ALL].into_iter().flatten().copied()
}

/// The routes of the areas with these names. One that isn't known stays with
/// Node: a setting may be older or newer than this program.
pub fn named(names: &[String]) -> Vec<&'static Route> {
    for name in names {
        if name != "all" && !all().any(|(area, _)| area == name) {
            log!(Warn, "RUST_AREAS names an area that isn't there", area = name);
        }
    }
    let wanted = |area: &str| names.iter().any(|name| name == "all" || name == area);
    all().filter(|(area, _)| wanted(area)).flat_map(|(_, routes)| routes).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_route_is_there_once() {
        let mut routes: Vec<_> = all().flat_map(|(_, routes)| routes).map(|r| (r.method.as_str(), r.path)).collect();
        let many = routes.len();
        routes.sort_unstable();
        routes.dedup();
        assert_eq!(routes.len(), many);
    }
}
