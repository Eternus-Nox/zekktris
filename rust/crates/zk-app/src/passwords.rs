//! Passwords are kept as hashes that take time and memory to make
//! (apps/api/src/auth/passwords.ts). Exactly as typed: not trimmed, and `ä` in
//! one piece is another password than `ä` in two.

use aws_lc_rs::constant_time::verify_slices_are_equal;
use scrypt::{Params, scrypt};
use tokio::sync::Semaphore;
use tokio::task::spawn_blocking;
use zk_core::{hex, random};

/// In front of each hash: how it was made. Whoever changes the numbers in
/// `derived` calls it something else, and goes on reading these.
const KIND: &str = "scrypt-v1";
type Salt = [u8; 16];
type Derived = [u8; 64];

/// At once, for everybody together: each takes 16 MB for a moment.
const AT_ONCE: usize = 4;
static TURNS: Semaphore = Semaphore::const_new(AT_ONCE);

async fn derived(password: &str, salt: Salt) -> Derived {
    let password = password.to_owned();
    let turn = TURNS.acquire().await.expect("never closed");
    let work = spawn_blocking(move || {
        // Until the work is over, also if nobody waits for it any more.
        let _turn = turn;
        let how = Params::new(14, 8, 1).expect("numbers that fit");
        let mut derived = [0; 64];
        scrypt(password.as_bytes(), &salt, &how, &mut derived).expect("a length that fits");
        derived
    });
    work.await.expect("it doesn't panic")
}

/// What is kept of a password.
pub async fn hash(password: &str) -> String {
    let salt = random::bytes();
    let derived = derived(password, salt).await;
    format!("{KIND}${}${}", hex::of(&salt), hex::of(&derived))
}

/// Whether it is the one that this was made of. What isn't such a hash fits
/// nobody (a bot's account, an account without a password).
pub async fn fits(password: &str, kept: &str) -> bool {
    let Some((salt, expected)) = parts(kept).filter(|_| !password.is_empty()) else { return false };
    verify_slices_are_equal(&derived(password, salt).await, &expected).is_ok()
}

/// Takes as long as `fits`: how long an answer takes must not tell whether
/// there is such an account.
pub async fn fits_nobody(password: &str) {
    derived(password, random::bytes()).await;
}

fn parts(kept: &str) -> Option<(Salt, Derived)> {
    let mut parts = kept.split('$');
    let (kind, salt, derived) = (parts.next()?, parts.next()?, parts.next()?);
    if kind != KIND || parts.next().is_some() {
        return None;
    }
    Some((hex::read(salt)?.try_into().ok()?, hex::read(derived)?.try_into().ok()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Made by Node: `scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 })`.
    const NODES: &[(&str, &str)] = &[
        ("correct horse", "0cd3940de4471eab8dd83a85790eab97fbbf8587e47076a15eacdbdf00d1ea2b03787a22bdc1706e7b681536771d290a61706eb1622bb7b0081686696a5cdd60"),
        ("p\u{e4}ssw\u{f6}rd \u{1f511}", "97c956a103229cc4ae9e5825e245e7e061578260d0d4c8c756c6fc24a4836e64803d82e1b3338c979f7606ee3765e71101dd8ebdc50a58d45c6b11eed81e6199"),
    ];
    const SALT: &str = "000102030405060708090a0b0c0d0eff";

    #[tokio::test]
    async fn a_hash_that_node_has_made() {
        for (password, derived) in NODES {
            let kept = format!("scrypt-v1${SALT}${derived}");
            assert!(fits(password, &kept).await, "{password}");
            assert!(fits(password, &kept.replace(derived, &derived.to_uppercase())).await, "{password}");
            assert!(!fits("another one", &kept).await);
        }
    }

    #[tokio::test]
    async fn one_of_our_own() {
        let kept = hash(" as typed ").await;
        assert!(kept.starts_with("scrypt-v1$") && kept.len() == 10 + 32 + 1 + 128, "{kept}");
        assert!(fits(" as typed ", &kept).await);
        assert!(!fits("as typed", &kept).await);
        assert_ne!(kept, hash(" as typed ").await, "each has a salt of its own");
    }

    #[tokio::test]
    async fn what_is_no_hash_fits_nobody() {
        let (password, derived) = NODES[0];
        let kept = format!("scrypt-v1${SALT}${derived}");
        for odd in ["", "bot-account-no-password-login", "scrypt-v1$$", &kept.replace("v1", "v2"), &format!("{kept}$"), &kept[..kept.len() - 1], &kept.replace("00", "0g")] {
            assert!(!fits(password, odd).await, "{odd}");
        }
        assert!(!fits("", &hash("").await).await);
    }
}
