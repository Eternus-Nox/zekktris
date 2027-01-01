//! What a device is to sign, until it has (apps/api/src/auth/webauthn-challenges.ts).
//! It is nobody's: whoever signs in with a passkey doesn't say who they are before
//! that. Without Redis nobody does.

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use std::time::Duration;
use zk_core::db::changing;
use zk_core::random;
use zk_core::redis::{Failed, Redis};

const SECONDS: &str = "120";
const PATIENCE: Duration = Duration::from_secs(1);

fn name_of(id: &str) -> String {
    format!("zekktris:webauthn:challenge:{id}")
}

/// A new one, and the ID under which it waits.
pub async fn create(redis: &Redis) -> Result<(String, String), Failed> {
    let (id, challenge) = (URL_SAFE_NO_PAD.encode(random::bytes::<18>()), URL_SAFE_NO_PAD.encode(random::bytes::<32>()));
    redis.ask(&["SET", &name_of(&id), &challenge, "EX", SECONDS], PATIENCE).await?;
    Ok((id, challenge))
}

/// It is used up by that.
pub async fn take(redis: &Redis, id: &str) -> Result<Option<String>, Failed> {
    changing();
    Ok(redis.ask(&["GETDEL", &name_of(id)], PATIENCE).await?.text())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpListener;
    use zk_core::redis::Address;

    /// Of several who ask at the same moment one hears it. That is only so if it
    /// is gone in the same step in which it is read.
    #[tokio::test]
    async fn one_is_gone_as_it_is_read() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redis = Redis::start(Address::parse(&format!("redis://{}", listener.local_addr().unwrap())).unwrap());
        let (mut server, _) = listener.accept().await.unwrap();
        while !redis.is_up() {
            tokio::task::yield_now().await;
        }
        let (taken, asked) = tokio::join!(take(&redis, "x"), async {
            let mut asked = [0; 1000];
            let n = server.read(&mut asked).await.unwrap();
            server.write_all(b"$3\r\nabc\r\n").await.unwrap();
            String::from_utf8_lossy(&asked[..n]).into_owned()
        });
        assert_eq!(asked, "*2\r\n$6\r\nGETDEL\r\n$29\r\nzekktris:webauthn:challenge:x\r\n");
        assert_eq!(taken.unwrap().as_deref(), Some("abc"));
    }
}
