//! With a notification of a call comes what lets one decline it: this call and
//! no other, for a few minutes. Whoever taps on the button there isn't signed in
//! for it (apps/api/src/auth/callDeclineToken.ts).

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, Mac as _};
use sha2::Sha256;
use zk_core::db::Millis;
use zk_core::id::Id;
use zk_core::token::keyed_for;

/// In seconds.
const GOOD_FOR: i64 = 5 * 60;

/// A call that rings.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Ringing {
    pub whom: Id,
    pub dm: Id,
    pub caller: Id,
    /// If they hang up and call again, that is another one.
    pub since: Millis,
}

pub struct Declines(Hmac<Sha256>);

impl Declines {
    pub fn new(secret: &str) -> Declines {
        Declines(keyed_for("zekktris/call-decline/v1", secret))
    }

    /// `v1.<whom>.<dm>.<caller>.<since>.<until>.<signature>`, where `until` is
    /// in seconds.
    pub fn of(&self, Ringing { whom, dm, caller, since }: Ringing, now: Millis) -> String {
        let signed = format!("v1.{whom}.{dm}.{caller}.{}.{}", since.0, now.0 / 1000 + GOOD_FOR);
        let signature = self.0.clone().chain_update(&signed).finalize().into_bytes();
        format!("{signed}.{}", URL_SAFE_NO_PAD.encode(signature))
    }

    /// `None` if we haven't made it, or it isn't good any more.
    pub fn read(&self, token: &str, now: Millis) -> Option<Ringing> {
        let (signed, signature) = token.rsplit_once('.')?;
        let signature = URL_SAFE_NO_PAD.decode(signature).ok()?;
        self.0.clone().chain_update(signed).verify_slice(&signature).ok()?;
        let numbers: Option<Vec<Id>> = signed.strip_prefix("v1.")?.split('.').map(Id::parse).collect();
        let [whom, dm, caller, Id(since), Id(until)] = numbers?.try_into().ok()?;
        (until > now.0 / 1000).then_some(Ringing { whom, dm, caller, since: Millis(since) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "test-only-jwt-secret-minimum-32-characters-long";
    const CALL: Ringing = Ringing { whom: Id(394101933712871424), dm: Id(12), caller: Id(7), since: Millis(1_766_700_000_123) };
    const NOW: Millis = Millis(1_766_700_004_999);
    // JWT_SECRET=test-only-… node --import @zekktris/tsconfig/run -e "import('./src/auth/callDeclineToken.ts').then(t =>
    //   console.log(t.signCallDeclineToken({ userId: 394101933712871424n, channelId: 12n, callerId: 7n, callStartedAtMs: 1766700000123 }, 1766700004999)))"
    const NODES: &str = "v1.394101933712871424.12.7.1766700000123.1766700304.Ddnm3AEoralB3y_FJsJcF_C6gX0GQyvWqRCE5HI6_P4";

    #[test]
    fn makes_and_takes_what_node_does() {
        let declines = Declines::new(SECRET);
        assert_eq!(declines.of(CALL, NOW), NODES);
        assert_eq!(declines.read(NODES, NOW), Some(CALL));
        // For five minutes, by the second.
        assert_eq!(declines.read(NODES, Millis(1_766_700_303_999)), Some(CALL));
        assert_eq!(declines.read(NODES, Millis(1_766_700_304_000)), None);
        assert_eq!(Declines::new("another").read(NODES, NOW), None);
        for changed in [NODES.replace(".12.", ".13."), NODES.replace("v1", "v2"), format!("{NODES}A"), NODES[..NODES.len() - 1].into(), NODES.rsplit_once('.').unwrap().0.into(), "".into()] {
            assert_eq!(declines.read(&changed, NOW), None, "{changed}");
        }
    }
}
