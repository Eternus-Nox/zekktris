//! Whether 32 bytes are a key of Ed25519 at all. The library that checks our
//! signatures takes any 32 bytes for one, and finds only later that no signature
//! fits. And for a few of them anybody can make signatures, without a private
//! key.
//!
//! This only keeps such keys out. No signature is checked here.

/// Below 2^256, lowest part first. What counts is what it leaves modulo `PRIME`.
type Number = [u64; 4];

const ALL: u64 = u64::MAX;
/// 2^255 - 19
const PRIME: Number = [ALL - 18, ALL, ALL, ALL >> 1];
const ZERO: Number = [0; 4];
const ONE: Number = [1, 0, 0, 0];
const MINUS_ONE: Number = [PRIME[0] - 1, ALL, ALL, ALL >> 1];
/// The constant d of the curve (RFC 8032, section 5.1).
const D: Number = [0x75eb_4dca_1359_78a3, 0x0070_0a4d_4141_d8ab, 0x8cc7_4079_7779_e898, 0x5203_6cee_2b6f_fe73];

/// How high the points of small order are.
const SMALL: [Number; 5] = [
    ZERO,
    ONE,
    MINUS_ONE,
    [0xb027_b2c2_8f95_e826, 0xf098_eff2_89f4_c345, 0x3933_c6d3_05ac_dfd5, 0x05fc_536d_8802_38b1],
    [0x4fd8_4d3d_706a_17c7, 0x0f67_100d_760b_3cba, 0xc6cc_392c_fa53_202a, 0x7a03_ac92_77fd_c74e],
];

/// A point of the curve (RFC 8032, section 5.1.3), and not of small order.
pub fn is_point(key: &[u8]) -> bool {
    let Ok(key) = <[u8; 32]>::try_from(key) else { return false };
    let mut y: Number = std::array::from_fn(|i| u64::from_le_bytes(key.as_chunks().0[i]));
    // The highest bit says which of the two points at this height it is.
    y[3] &= ALL >> 1;
    y.iter().rev().lt(PRIME.iter().rev()) && !SMALL.contains(&y) && is_on_curve(y)
}

/// At the height y, x² is (y² - 1) / (d·y² + 1). That has a root exactly if the
/// product of the two has: if its power (prime - 1) / 2 leaves 1.
fn is_on_curve(y: Number) -> bool {
    let yy = product(y, y, ZERO);
    let base = product(product(yy, ONE, MINUS_ONE), product(D, yy, ONE), ZERO);
    let mut power = ONE;
    // That is 2^254 - 10, of whose bits all are ones but these two.
    for bit in (0..254).rev() {
        power = product(power, power, ZERO);
        if bit != 3 && bit != 0 {
            power = product(power, base, ZERO);
        }
    }
    // There are three of them below 2^256.
    [ONE, [PRIME[0] + 1, ALL, ALL, ALL >> 1], [ALL - 36, ALL, ALL, ALL]].contains(&power)
}

/// `a·b + more`
fn product(a: Number, b: Number, more: Number) -> Number {
    let mut sum = [0; 8];
    sum[..4].copy_from_slice(&more);
    for (i, a) in a.into_iter().enumerate() {
        let mut carry = 0;
        for (j, b) in b.into_iter().enumerate() {
            carry += u128::from(sum[i + j]) + u128::from(a) * u128::from(b);
            sum[i + j] = carry as u64;
            carry >>= 64;
        }
        sum[i + 4] = carry as u64;
    }
    // 2^256 leaves 38.
    let [low @ .., a, b, c, d] = sum;
    if [a, b, c, d] == ZERO { low } else { product([a, b, c, d], [38, 0, 0, 0], low) }
}

#[cfg(test)]
mod tests {
    use super::super::super::vectors::{Points, bytes, vectors};
    use super::*;

    /// The lowest and the highest, many in between, and some of real keys.
    #[test]
    fn knows_the_points_that_node_knows() {
        let Points { on, off } = vectors().points;
        assert!(on.len() > 300 && off.len() > 300);
        for key in on {
            assert!(is_point(&bytes(&key)), "{key}");
        }
        for key in off {
            assert!(!is_point(&bytes(&key)), "{key}");
        }
        // 3 in 32 bytes is one.
        for length in [0, 31, 33, 40] {
            assert!(!is_point(&[&[3], &[0; 39][..]].concat()[..length]));
        }
    }
}
