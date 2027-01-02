//! A device gets its next tokens. With each renewal the one in its cookie is
//! replaced. If that comes once more, either its owner didn't get our answer,
//! or two tabs came at once, or somebody has stolen it. The first two happen
//! all the time, and nobody may be signed out for it; and after a theft the
//! session has to end.

use super::lost::{self, Next};
use crate::active;
use crate::cookies;
use crate::device::{self, Device};
use crate::refusal::{Refusal, conflict, unauthenticated};
use crate::request::{Answer, Cx, ok};
use crate::sessions::{cancel_what_they_left, end};
use crate::sign_ins::{Renewed, by_token, by_token_before};
use std::time::Duration;
use tokio::time::sleep;
use zk_core::db::{Failed, Millis, Query, Type};
use zk_core::id::Id;

const MAY_STAY: Query = Query {
    name: "may somebody stay signed in",
    sql: concat!("SELECT 1 FROM users WHERE id = $1 AND ", active!("users")),
};

async fn may_stay(cx: &Cx, who: Id) -> Result<bool, Failed> {
    cx.db.any(&MAY_STAY, [(&who, Type::INT8)]).await
}

/// Of two that come with the same token one gets the next. A session that was
/// ended in the meantime stays so.
const REPLACE: Query = Query {
    name: "renew a session",
    sql: "
UPDATE sessions SET refresh_token_hash = $3, previous_refresh_token_hash = $2, last_used_at = $4, expires_at = $5, app = coalesce($6, app)
WHERE id = $1 AND refresh_token_hash = $2 AND revoked_at IS NULL AND expires_at > $4 RETURNING 1",
};

const LIVE: Query = Query { name: "does a session go on", sql: "SELECT 1 FROM sessions WHERE id = $1 AND revoked_at IS NULL AND expires_at > now()" };

/// There is no limit on this. Behind one address there can be a whole school,
/// and being kept from renewing is being signed out.
pub async fn renew(cx: &Cx, (): ()) -> Answer {
    let token = cookies::refresh_token(&cx.head.headers).ok_or_else(|| unauthenticated("No refresh token"))?;
    let device = Device::of(&cx.head.headers);
    let Some(session) = by_token(cx, &token).await? else {
        return match by_token_before(cx, &token).await? {
            Some(session) => once_more(cx, session, &token, &device).await,
            None => Err(over(cx)),
        };
    };
    if !may_stay(cx, session.user_id).await? {
        return Err(over(cx));
    }
    let (before, next, now, ends) = (cx.tokens.kept(&token), cx.tokens.refresh(), Millis::now(), cx.tokens.refresh_ends());
    // It may have been updated since it signed in.
    let app = device::app(&cx.head.headers);
    let replaced = cx.db.any(
        &REPLACE,
        [
            (&session.id as _, Type::INT8), (&before, Type::TEXT), (&next.kept, Type::TEXT), (&now, Type::TIMESTAMPTZ), (&ends, Type::TIMESTAMPTZ),
            (&app, Type::TEXT),
        ],
    );
    if !replaced.await? {
        return overtaken(cx, session.id, &token, &device).await;
    }
    lost::keep(cx, &token, &next.token, &device).await;
    // They may have been banned in this moment, by somebody who has seen only
    // the token before.
    if !may_stay(cx, session.user_id).await? {
        end(cx, session.id).await.ok();
        return Err(over(cx));
    }
    hand_out(cx, session.user_id, session.id, &next.token)
}

/// They have to sign in again.
fn over(cx: &Cx) -> Refusal {
    cx.set_cookie(cx.cookies.without());
    unauthenticated("Refresh token is no longer valid")
}

/// The device keeps its cookie and comes again.
fn later() -> Refusal {
    conflict("A refresh for this session is already in flight; retry")
}

fn hand_out(cx: &Cx, who: Id, session: Id, token: &str) -> Answer {
    cx.set_cookie(cx.cookies.with(token));
    ok(&cx.tokens.access(who, session))
}

/// The token that another request got for this one, if it is still the last.
/// With whose it is.
async fn found(cx: &Cx, session: Id, token: &str, device: &Device) -> Result<Option<(Id, Next)>, Failed> {
    let Some(next) = lost::find(cx, token, device).await else { return Ok(None) };
    Ok(by_token(cx, &next.token).await?.filter(|live| live.id == session).map(|live| (live.user_id, next)))
}

async fn hand_over(cx: &Cx, who: Id, session: Id, next: &Next) -> Answer {
    if may_stay(cx, who).await? { hand_out(cx, who, session, &next.token) } else { Err(over(cx)) }
}

/// Another tab was faster, and what it got is good for this one as well. It may
/// not have been put down yet.
async fn overtaken(cx: &Cx, session: Id, token: &str, device: &Device) -> Answer {
    for wait in [0, 50] {
        sleep(Duration::from_millis(wait)).await;
        if let Some((who, next)) = found(cx, session, token, device).await? {
            return hand_over(cx, who, session, &next).await;
        }
    }
    Err(if cx.db.any(&LIVE, [(&session, Type::INT8)]).await? { later() } else { over(cx) })
}

/// A token that has been replaced already.
async fn once_more(cx: &Cx, session: Renewed, token: &str, device: &Device) -> Answer {
    let ago = Millis::now().0 - session.last_used_at.0;
    if ago >= lost::SECONDS * 1000 {
        // Nobody waits that long for an answer: two have it, and one of them
        // isn't its owner. Whatever goes wrong now, this one gets nothing.
        end(cx, session.id).await.ok();
        cancel_what_they_left(cx, session.user_id).await.ok();
        return Err(over(cx));
    }
    let (who, next) = found(cx, session.id, token, device).await?.ok_or_else(later)?;
    let answer = hand_over(cx, who, session.id, &next).await?;
    // Two tabs at once, in one place: that is nothing to talk about.
    if ago >= 1000 || next.address != device.address {
        log!(Warn, "refresh replay recovered", sessionId = session.id, userId = session.user_id);
        note(cx, session, token.to_owned(), device.clone());
    }
    Ok(answer)
}

const TELL: Query = Query {
    name: "tell of a suspicious session",
    sql: "INSERT INTO security_events (id, kind, user_id, detail) VALUES ($1, 'refresh_replay_repeated', $2, $3)",
};

/// Nobody has to wait for that.
fn note(cx: &Cx, session: Renewed, token: String, device: Device) {
    let app = cx.app();
    cx.tasks.run(async move {
        let Some(what) = lost::suspicion(&app, session.id, &token, &device).await else { return };
        app.db.run(&TELL, [(&app.ids.next() as _, Type::INT8), (&session.user_id, Type::INT8), (&what, Type::TEXT)]).await.ok();
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::request::Reply;
    use crate::somebody::{gone, somebody, there_is};
    use crate::upload::Upload;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpListener;
    use zk_app::scene::Scene;
    use zk_core::db::counting_changes;
    use zk_core::redis::{Address, Redis};

    const SESSION: Query =
        Query { name: "test: a session", sql: "INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at) SELECT id, id, $2, now() + interval '1 hour' FROM users WHERE id = $1" };

    /// Signs somebody in. What they have in their cookie.
    async fn signed_in(scene: &Scene, who: i64) -> String {
        let next = scene.app.tokens.refresh();
        scene.other.run(&SESSION, [(&who as _, Type::INT8), (&next.kept, Type::TEXT)]).await.unwrap();
        next.token
    }

    fn asked(scene: &Scene, token: &str) -> Cx {
        let head = hyper::Request::post("/").header("cookie", format!("zekktris_refresh={token}")).body(()).unwrap().into_parts().0;
        Cx::new(scene.app.clone(), head, Vec::new(), Upload::none())
    }

    /// What a tab is told, and its cookie.
    async fn tab(scene: &Scene, token: &str) -> (u16, Option<String>) {
        let cx = asked(scene, token);
        let told = renew(&cx, ()).await.map_or_else(Reply::from, |reply| reply);
        (told.status.as_u16(), cx.cookie())
    }

    #[tokio::test]
    async fn of_two_tabs_one_gets_the_next_token() {
        let Some(scene) = Scene::with(&[gone!(7202)], &[somebody!(7202)]).await else { return };
        let token = signed_in(&scene, 7202).await;
        let tabs = async { tokio::join!(tab(&scene, &token), tab(&scene, &token), tab(&scene, &token)) };
        let (a, b, c) = scene.meanwhile(&["SELECT 1 FROM sessions WHERE id = 7202 FOR UPDATE"], tabs).await;
        let mut told = [a, b, c];
        told.sort();
        let next = told[0].1.clone().unwrap();
        // The others keep their cookie, which is the first one's by now.
        assert_eq!((told[0].0, &told[1..]), (200, &[(409, None), (409, None)][..]));
        let next = next.strip_prefix("zekktris_refresh=").unwrap().split(';').next().unwrap();
        let session = by_token(&scene.app, next).await.unwrap().unwrap();
        assert_eq!((session.id, by_token_before(&scene.app, &token).await.unwrap().unwrap().id), (Id(7202), Id(7202)));
        scene.ends().await;
    }

    #[tokio::test]
    async fn a_session_that_ends_in_this_moment_has_ended() {
        for ends in ["UPDATE sessions SET revoked_at = now() WHERE id = 7203", "UPDATE sessions SET expires_at = now() - interval '1 minute' WHERE id = 7203"] {
            let Some(scene) = Scene::with(&[gone!(7203)], &[somebody!(7203)]).await else { return };
            let token = signed_in(&scene, 7203).await;
            assert_eq!(scene.meanwhile(&[ends], tab(&scene, &token)).await, (401, Some(scene.app.cookies.without())), "{ends}");
            assert!(there_is(&scene, "SELECT 1 FROM sessions WHERE id = 7203 AND previous_refresh_token_hash IS NULL").await, "{ends}");
            scene.ends().await;
        }
    }

    /// The faster one has put down what it got only a moment later.
    #[tokio::test]
    async fn whoever_was_overtaken_looks_once_more() {
        let Some(mut scene) = Scene::with(&[gone!(7216)], &[somebody!(7216)]).await else { return };
        let (next, device) = (signed_in(&scene, 7216).await, Device { agent: None, address: None });
        let kept = lost::sealed("before", &next, &device);
        // Nothing, then that, and it was one of the three times.
        let answers = ["$-1\r\n".to_owned(), format!("${}\r\n{kept}\r\n", kept.len()), ":1\r\n".into()];
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redis = Redis::start(Address::parse(&format!("redis://{}", listener.local_addr().unwrap())).unwrap());
        let (mut server, _) = listener.accept().await.unwrap();
        tokio::spawn(async move {
            for answer in answers {
                assert_ne!(server.read(&mut [0; 1000]).await.unwrap(), 0);
                server.write_all(answer.as_bytes()).await.unwrap();
            }
        });
        while !redis.is_up() {
            tokio::task::yield_now().await;
        }
        Arc::get_mut(&mut scene.app).unwrap().redis = redis;
        let (cx, changes) = (asked(&scene, "before"), Arc::new(AtomicUsize::new(0)));
        counting_changes(changes.clone(), overtaken(&cx, Id(7216), "before", &device)).await.ok();
        assert_eq!(cx.cookie(), Some(scene.app.cookies.with(&next)));
        // Node isn't asked after that, whatever goes wrong.
        assert_eq!(changes.load(Ordering::Relaxed), 1);
        scene.ends().await;
    }

    #[tokio::test]
    async fn whoever_is_banned_in_this_moment_is_signed_out() {
        let Some(scene) = Scene::with(&[gone!(7204)], &[somebody!(7204)]).await else { return };
        let token = signed_in(&scene, 7204).await;
        let banned = ["SELECT 1 FROM sessions WHERE id = 7204 FOR UPDATE", "UPDATE users SET banned_at = now() WHERE id = 7204"];
        assert_eq!(scene.meanwhile(&banned, tab(&scene, &token)).await, (401, Some(scene.app.cookies.without())));
        assert!(there_is(&scene, "SELECT 1 FROM sessions WHERE id = 7204 AND revoked_at IS NOT NULL").await);
        scene.ends().await;
    }
}
