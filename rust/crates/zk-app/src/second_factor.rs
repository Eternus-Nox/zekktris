//! The second factor (apps/api/src/services/twoFactor.ts): the codes of an
//! authenticator (RFC 6238), and those that somebody has written down for the
//! day it is lost. Each is good once.

use crate::app::App;
use crate::refusal::{Fault, Refusal};
use aws_lc_rs::constant_time::verify_slices_are_equal;
use aws_lc_rs::hmac::{HMAC_SHA1_FOR_LEGACY_USE_ONLY, Key, sign};
use sha2::{Digest as _, Sha256};
use zk_core::db::{Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::{hex, js, row};

const ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
/// How long an authenticator shows a code, in seconds.
pub const STEP: i64 = 30;

/// As a secret or a written code is shown (RFC 4648, base32).
pub fn letters(bytes: &[u8]) -> String {
    let bit = |at: usize| bytes.get(at / 8).map_or(0, |byte| byte >> (7 - at % 8) & 1);
    let letter = |n: usize| (0..5).fold(0, |five, i| five << 1 | bit(n * 5 + i));
    (0..(bytes.len() * 8).div_ceil(5)).map(|n| char::from(ALPHABET[usize::from(letter(n))])).collect()
}

fn secret_of(letters: &str) -> Option<Vec<u8>> {
    let (mut bits, mut have, mut bytes) = (0u32, 0, Vec::new());
    let letters: String = letters.chars().filter(|c| !js::is_space(*c)).collect();
    for letter in letters.trim_end_matches('=').bytes() {
        let five = ALPHABET.iter().position(|known| *known == letter.to_ascii_uppercase())?;
        bits = bits << 5 | five as u32;
        have += 5;
        if have >= 8 {
            have -= 8;
            bytes.push((bits >> have) as u8);
        }
    }
    Some(bytes)
}

fn shown(secret: &Key, step: i64) -> String {
    let mac = sign(secret, &step.to_be_bytes());
    let mac = mac.as_ref();
    let at = usize::from(mac[mac.len() - 1] & 15);
    let number = mac[at..at + 4].iter().fold(0, |all, byte| all << 8 | u32::from(*byte)) & 0x7fff_ffff;
    format!("{:06}", number % 1_000_000)
}

/// What an authenticator with this secret shows now.
#[cfg(any(test, feature = "for-tests"))]
pub fn shown_now(secret: &str) -> String {
    shown(&Key::new(HMAC_SHA1_FOR_LEGACY_USE_ONLY, &secret_of(secret).unwrap()), Millis::now().0 / 1000 / STEP)
}

/// The step in which an authenticator with this secret shows the code: this
/// one, or one next to it, as clocks differ. A secret that can't be read fits
/// nothing: `Err`.
pub fn step_of(secret: &str, code: &str, now: Millis) -> Result<Option<i64>, Refusal> {
    let secret = secret_of(secret).ok_or(Fault { why: "a second factor: the secret can't be read".into(), passes: true })?;
    let code: String = code.chars().filter(|c| !js::is_space(*c)).collect();
    let (secret, now) = (Key::new(HMAC_SHA1_FOR_LEGACY_USE_ONLY, &secret), now.0 / 1000 / STEP);
    Ok((now - 1..=now + 1).find(|step| verify_slices_are_equal(shown(&secret, *step).as_bytes(), code.as_bytes()).is_ok()))
}

/// Of two who come with the same code one gets in.
const USE_STEP: Query = Query {
    name: "use a code",
    sql: "UPDATE users SET totp_last_step = $2 WHERE id = $1 AND (totp_last_step IS NULL OR totp_last_step < $2) RETURNING 1",
};

/// What is kept of a written code, however it is typed.
pub fn kept(code: &str) -> String {
    let bare: String = code.chars().filter(|c| !js::is_space(*c) && *c != '-').collect();
    hex::of(&Sha256::digest(bare.to_uppercase()))
}

row! {
    struct Written { code_hash: String }
}

const UNUSED: Query = Query { name: "written codes", sql: "SELECT code_hash FROM user_recovery_codes WHERE user_id = $1 AND used_at IS NULL" };
const USE_WRITTEN: Query = Query {
    name: "use a written code",
    sql: "UPDATE user_recovery_codes SET used_at = $3 WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL RETURNING 1",
};

/// The secret as it is kept, opened.
pub fn opened(app: &App, secret: &str) -> Result<String, Refusal> {
    let fault = Fault { why: "a second factor: sealed with a key that this server doesn't have".into(), passes: true };
    app.sealed.open(secret).ok_or_else(|| fault.into())
}

/// Whether the code is right, by an authenticator with this secret or written
/// down. It is used up by that.
pub async fn use_up(app: &App, who: Id, secret: &str, code: &str) -> Result<bool, Refusal> {
    let step = step_of(&opened(app, secret)?, code, Millis::now())?;
    if let Some(step) = step
        && app.db.any(&USE_STEP, [(&who, Type::INT8), (&step, Type::INT8)]).await?
    {
        return Ok(true);
    }
    Ok(use_written(app, who, code).await?)
}

async fn use_written(app: &App, who: Id, code: &str) -> Result<bool, Failed> {
    let code = kept(code);
    let unused: Vec<Written> = app.db.all(&UNUSED, [(&who, Type::INT8)]).await?;
    // One that was sealed with a lost key fits nothing.
    let fits = |written: &Written| app.sealed.open(&written.code_hash).is_some_and(|kept| verify_slices_are_equal(kept.as_bytes(), code.as_bytes()).is_ok());
    match unused.into_iter().find(fits) {
        Some(Written { code_hash }) => app.db.any(&USE_WRITTEN, [(&who as _, Type::INT8), (&code_hash, Type::TEXT), (&Millis::now(), Type::TIMESTAMPTZ)]).await,
        None => Ok(false),
    }
}

row! {
    struct Factor { totp_secret: Option<String> }
}

const FACTOR: Query = Query { name: "a second factor", sql: "SELECT totp_secret FROM users WHERE id = $1 AND totp_enabled" };

/// The secret of somebody who has a second factor, as it is kept.
pub async fn of(app: &App, who: Id) -> Result<Option<String>, Failed> {
    let factor: Option<Factor> = app.db.one(&FACTOR, [(&who, Type::INT8)]).await?;
    Ok(factor.and_then(|factor| factor.totp_secret).filter(|secret| !secret.is_empty()))
}

const NOTE: Query = Query { name: "note a second factor", sql: "UPDATE users SET totp_verified_at = $2 WHERE id = $1" };

/// Whether the code lets somebody in who has a second factor.
pub async fn fits(app: &App, who: Id, code: &str) -> Result<bool, Refusal> {
    let Some(secret) = of(app, who).await? else { return Ok(false) };
    let fits = use_up(app, who, &secret, code).await?;
    if fits {
        app.db.run(&NOTE, [(&who as _, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    }
    Ok(fits)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

    /// Made by Node (`totpCode`). The first of each is in RFC 6238.
    #[test]
    fn shows_what_an_authenticator_shows() {
        for (at, rfcs, ours) in [
            (59, "287082", "503347"),
            (1_111_111_109, "081804", "088309"),
            (1_111_111_111, "050471", "474382"),
            (1_234_567_890, "005924", "401544"),
            (2_000_000_000, "279037", "978524"),
            (20_000_000_000, "353130", "890933"),
        ] {
            for (secret, code) in [("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", rfcs), (SECRET, ours)] {
                assert_eq!(step_of(secret, code, Millis(at * 1000)).unwrap(), Some(at / 30), "{at}");
            }
        }
    }

    #[test]
    fn a_code_fits_for_a_minute_and_a_half() {
        let (code, step) = ("474382", 1_111_111_111 / 30);
        let at = |step: i64| step_of(SECRET, code, Millis(step * 30_000)).unwrap();
        assert_eq!([at(step - 2), at(step - 1), at(step), at(step + 1), at(step + 2)], [None, Some(step), Some(step), Some(step), None]);
        let typed = |code: &str| step_of(SECRET, code, Millis(1_111_111_111_000)).unwrap().is_some();
        for right in ["474382", " 474 382\n", "4\u{a0}7\u{feff}4382"] {
            assert!(typed(right), "{right:?}");
        }
        for wrong in ["", " ", "47438", "4743822", "474-382", "４７４３８２", "474383", "-74382"] {
            assert!(!typed(wrong), "{wrong:?}");
        }
        // Typed in small letters, in groups, and filled up.
        assert_eq!(step_of("jbsw y3dp ehpk 3pxp JBSW Y3DP EHPK 3PXP==", code, Millis(1_111_111_111_000)).unwrap(), Some(step));
        for unreadable in ["JBSWY3D1", "é", "=A"] {
            assert!(step_of(unreadable, code, Millis(0)).unwrap_err().fault.is_some(), "{unreadable}");
        }
    }

    #[test]
    fn writes_secrets_as_authenticators_take_them() {
        // RFC 4648, without what fills it up.
        for (bytes, written) in [("", ""), ("f", "MY"), ("fo", "MZXQ"), ("foo", "MZXW6"), ("foob", "MZXW6YQ"), ("fooba", "MZXW6YTB"), ("foobar", "MZXW6YTBOI")] {
            assert_eq!(letters(bytes.as_bytes()), written);
            assert_eq!(secret_of(written).unwrap(), bytes.as_bytes());
        }
    }

    /// Made by Node: `hashRecoveryCode`.
    #[test]
    fn a_written_code_may_be_typed_in_any_way() {
        for typed in ["H7FQ-4K9P-XRMA-2WTC", " h7fq 4k9p\txrma\u{a0}2wtc\n", "h7fq4k9pxrma2wtc"] {
            assert_eq!(kept(typed), "2fb0623d7c3bfcc4bc8c2baec6be50fc0eb59f85c719bce575a8ac7b96a0b854", "{typed:?}");
        }
        assert_eq!(kept("straße"), "b97805af0949694d12dec848dcd294fef9d063f7965c7bb955a8c5eb51a8088f");
    }
}
