//! Which address leads where, and who may ask.

use crate::request::{Answer, Cx};
use hyper::Method;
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
/// asks, or refuses, and `show` is told. `=> node` leaves it to Node.
macro_rules! routes {
    (@ node) => { None };
    (@ $who:ident $route:path) => { Some(|cx| Box::pin(async move { $route(cx, $who(cx).await?).await })) };
    ($($method:ident $path:literal => $who:ident $(($route:path))?),* $(,)?) => {
        &[$($crate::routes::Route { method: hyper::Method::$method, path: $path, run: routes!(@ $who $($route)?) }),*]
    };
}
pub(crate) use routes;

/// The routes that are answered here.
pub struct Table(Vec<&'static Route>);

impl Table {
    pub fn new(routes: impl IntoIterator<Item = &'static Route>) -> Table {
        let mut routes: Vec<&Route> = routes.into_iter().collect();
        // Words before names, or `@me` would be taken for somebody's id.
        routes.sort_by_key(|r| r.path.replace([':', '*'], "\u{7f}"));
        Table(routes)
    }

    /// The route for a request, and what stands in its path for the names.
    pub fn find(&self, method: &Method, path: &str) -> Option<(&'static Route, Vec<(&'static str, String)>)> {
        self.0.iter().filter(|r| r.method == *method).find_map(|r| Some((*r, names(r.path, path)?))).filter(|(r, _)| r.run.is_some())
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
        let table = Table::new(ROUTES);
        let find = |path: &str| {
            let (route, names) = table.find(&Method::GET, path)?;
            Some(format!("{} {}", route.path, names.iter().map(|(n, v)| format!("{n}={v}")).collect::<Vec<_>>().join(",")))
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
    fn every_route_is_there_once() {
        let mut all: Vec<_> = crate::areas::ALL.iter().flat_map(|(_, routes)| *routes).map(|r| (r.method.as_str(), r.path)).collect();
        let many = all.len();
        all.sort_unstable();
        all.dedup();
        assert_eq!(all.len(), many);
    }
}
