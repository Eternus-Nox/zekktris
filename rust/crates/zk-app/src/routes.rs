//! Which address leads where, and who may ask.

use crate::proof::Standing;
use crate::request::{Answer, Cx};
pub use hyper::Method;
use std::pin::Pin;
use zk_core::js;

type Work<'a> = Pin<Box<dyn Future<Output = Answer> + Send + 'a>>;

pub struct Route {
    pub method: Method,
    pub path: &'static str,
    /// `None`: Node answers, though another route here would fit as well.
    pub run: Option<for<'a> fn(&'a Cx) -> Work<'a>>,
}

impl Route {
    pub fn only_reads(&self) -> bool {
        self.method == Method::GET
    }
}

/// `GET "/api/v1/things/:thingId" => anyone(show)`: `anyone` finds out who
/// asks, or refuses, and `show` is told, once it is their turn. `=> node` leaves
/// it to Node.
///
/// Such a list is a `static`. What stands in a `const` is compiled where that is
/// used: all of it in the last crate, which then needs 1.5 GB instead of 0.5.
#[macro_export]
macro_rules! routes {
    (@ node) => { None };
    (@ $who:ident $route:path) => {
        Some(|cx| {
            Box::pin(async move {
                let who = $who(cx).await?;
                // They may have been signed out while they waited.
                let who = if cx.wait_for_turn().await? { $who(cx).await? } else { who };
                $route(cx, who).await
            })
        })
    };
    ($($method:ident $path:literal => $who:ident $(($route:path))?),* $(,)?) => {
        &[$($crate::routes::Route { method: $crate::routes::Method::$method, path: $path, run: $crate::routes!(@ $who $($route)?) }),*]
    };
}
pub use routes;

/// What stands in the path of a request where a route has a `:name`.
pub type Names = Vec<(&'static str, String)>;

/// What other servers say changes from one moment to the next, and is asked for
/// only once. How it goes each program says of itself, and what the files weigh each
/// has measured for itself. When one of the staff looks at whom somebody knows, who
/// is in a call or into a server, that leaves a line for the others: one, not two.
/// And to count everything takes a while, and it goes on changing meanwhile.
const NEVER_COMPARED: [&str; 13] = [
    "/metrics",
    "/api/v1/media-proxy",
    "/api/v1/admin/embed-test",
    "/api/v1/admin/guilds/:id/peek",
    "/api/v1/admin/metrics",
    "/api/v1/admin/stats",
    "/api/v1/admin/storage",
    "/api/v1/admin/storage/items",
    "/api/v1/admin/storage/weights",
    "/api/v1/admin/users/:id/contacts",
    "/api/v1/admin/users/:id/dm-peers",
    "/api/v1/admin/voice-diagnostic",
    "/api/v1/admin/voice-live",
];

/// A route, and how it has fared.
pub struct Place {
    pub route: &'static Route,
    pub standing: Standing,
}

/// The routes that are answered here.
pub struct Table {
    places: Vec<Place>,
    watched: bool,
}

impl Table {
    /// `watched`: a route that goes wrong is left to Node (proof.rs).
    pub fn new(routes: impl IntoIterator<Item = &'static Route>, watched: bool) -> Table {
        let standing = |route: &Route| Standing::new(watched && !NEVER_COMPARED.contains(&route.path));
        let mut places: Vec<Place> = routes.into_iter().map(|route| Place { route, standing: standing(route) }).collect();
        // Words before names, or `@me` would be taken for somebody's id.
        places.sort_by_key(|p| p.route.path.replace([':', '*'], "\u{7f}"));
        Table { places, watched }
    }

    /// The route for a request.
    pub fn find(&self, method: &Method, path: &str) -> Option<(&Place, Names)> {
        let mut fitting = self.places.iter().filter(|p| p.route.method == *method);
        let found = fitting.find_map(|p| Some((p, names(p.route.path, path)?)));
        found.filter(|(p, _)| p.route.run.is_some() && !p.standing.is_left_to_node())
    }

    /// For whoever runs this (scripts/rust.sh status). What isn't as it should
    /// be has a `!` in front, what nobody can say a `?`.
    pub fn report(&self) -> String {
        let ours = self.places.iter().filter(|p| p.route.run.is_some());
        let compared: u32 = ours.clone().map(|p| p.standing.compared()).sum();
        let how = if self.watched { format!(", {compared} answers were compared with Node's") } else { " without Node".into() };
        let trouble: Vec<String> = ours.clone().filter_map(|p| Some(format!("! {} {}: {}\n", p.route.method, p.route.path, p.standing.trouble()?))).collect();
        let said = if trouble.is_empty() { "nothing is wrong" } else { "this went wrong" };
        let unproven = ours.clone().filter(|p| p.standing.is_unproven());
        let unproven: Vec<String> = unproven.map(|p| format!("? {} {}: Node takes too long for it\n", p.route.method, p.route.path)).collect();
        format!("{} routes are answered in Rust{how}: {said}\n{}{}", ours.count(), trouble.concat(), unproven.concat())
    }
}

/// `None` if it is another path, or one that Node might read in another way.
/// A `:name` stands for an id or a word, a `*name` for any text.
fn names(route: &'static str, path: &str) -> Option<Vec<(&'static str, String)>> {
    let mut names = Vec::new();
    let mut parts = path.split('/');
    for expected in route.split('/') {
        let part = parts.next()?;
        if let Some(name) = expected.strip_prefix(':') {
            names.push((name, plain(part, b"@_-")?));
        } else if let Some(name) = expected.strip_prefix('*') {
            let text = js::decode_component(&plain(part, b"-_.!~*'()@:$&+,;=%")?)?;
            // On the way to Node these would be taken for steps.
            names.push((name, Some(text).filter(|t| t != "." && t != "..")?));
        } else if part != expected {
            return None;
        }
    }
    parts.next().is_none().then_some(names)
}

fn plain(part: &str, signs: &[u8]) -> Option<String> {
    (!part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric() || signs.contains(&b))).then(|| part.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn asks_twice_only_for_what_leaves_nothing_behind() {
        const ROUTES: &[Route] = routes![
            GET "/api/v1/media-proxy" => node,
            GET "/api/v1/admin/embed-test" => node,
            GET "/api/v1/admin/metrics" => node,
            GET "/api/v1/admin/users/:id/contacts" => node,
            GET "/api/v1/admin/users/:id/dm-peers" => node,
            GET "/api/v1/admin/guilds/:id/peek" => node,
            GET "/api/v1/admin/stats" => node,
            GET "/api/v1/unfurl" => node,
        ];
        let wrong = |watched: bool| {
            let table = Table::new(ROUTES, watched);
            (0..3).for_each(|_| table.places.iter().for_each(|place| place.standing.wrong("x")));
            table.places.iter().map(|place| place.standing.is_left_to_node()).collect::<Vec<_>>()
        };
        assert_eq!([wrong(true), wrong(false)], [[false, false, false, false, false, false, false, true], [false; 8]]);
    }

    async fn nobody(_: &Cx) -> Result<(), crate::refusal::Refusal> {
        Ok(())
    }
    async fn nothing(_: &Cx, (): ()) -> Answer {
        Err(crate::refusal::bad_request("never asked"))
    }
    const ROUTES: &[Route] = routes![
        GET "/users/:userId" => nobody(nothing),
        GET "/users/@me" => nobody(nothing),
        GET "/users/2fa" => nobody(nothing),
        GET "/users/:userId/notes/:noteId" => nobody(nothing),
        PUT "/users/@me" => nobody(nothing),
        PUT "/users/:userId" => nobody(nothing),
        PUT "/users/@everyone" => node,
        GET "/notes/*text/ends" => nobody(nothing),
    ];

    #[test]
    fn finds_a_route_or_leaves_it_to_node() {
        let table = Table::new(ROUTES, false);
        let find = |path: &str| {
            let (place, names) = table.find(&Method::GET, path)?;
            Some(format!("{} {}", place.route.path, names.iter().map(|(n, v)| format!("{n}={v}")).collect::<Vec<_>>().join(",")))
        };
        assert_eq!(find("/users/@me").unwrap(), "/users/@me ");
        assert_eq!(find("/users/2fa").unwrap(), "/users/2fa ");
        assert_eq!(find("/users/12").unwrap(), "/users/:userId userId=12");
        assert_eq!(find("/users/12/notes/a_b-c").unwrap(), "/users/:userId/notes/:noteId userId=12,noteId=a_b-c");
        for path in [
            "/", "/users", "/users/", "/users/12/", "//users/12", "/users/12/notes", "/users/12/notes/3/4", "/Users/12", "users/12",
            "/users/..", "/users/./12", "/users/1%32", "/users/a\\b", "/users/1;2", "/users/é",
        ] {
            assert_eq!(find(path), None, "{path}");
        }
        assert_eq!(find("/notes/%F0%9F%91%8D%2F%25/ends").unwrap(), "/notes/*text/ends text=👍/%");
        assert_eq!(find("/notes/a:1.b/ends").unwrap(), "/notes/*text/ends text=a:1.b");
        for text in ["", "%", "%F0", "%zz", ".", "..", "%2e%2E", "👍", "a b", "a\\b", "a/b", "a|b"] {
            assert_eq!(find(&format!("/notes/{text}/ends")), None, "{text}");
        }
        assert!(table.find(&Method::POST, "/users/@me").is_none());
        assert!(table.find(&Method::PUT, "/users/@everybody").is_some());
        assert!(table.find(&Method::PUT, "/users/@everyone").is_none());
    }

    #[test]
    fn leaves_a_route_to_node_that_goes_wrong_and_says_so() {
        let table = Table::new(ROUTES, true);
        let find = || table.find(&Method::PUT, "/users/@me");
        assert_eq!(table.report(), "7 routes are answered in Rust, 0 answers were compared with Node's: nothing is wrong\n");
        assert_eq!(Table::new(ROUTES, false).report(), "7 routes are answered in Rust without Node: nothing is wrong\n");
        for _ in 0..3 {
            find().unwrap().0.standing.wrong("away: 42P01");
        }
        assert!(find().is_none());
        assert!(table.report().ends_with(": this went wrong\n! PUT /users/@me: 3x away: 42P01, with Node for another 60 min\n"), "{}", table.report());
    }
}
