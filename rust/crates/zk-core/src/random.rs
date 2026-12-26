//! What nobody can guess.

/// So many bytes from the system.
pub fn bytes<const N: usize>() -> [u8; N] {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).expect("the system's random source");
    bytes
}

/// Sixteen bytes in hexadecimal.
pub fn hex() -> String {
    hex_of(&bytes::<16>())
}

/// A UUID (version 4).
pub fn uuid() -> String {
    let mut b = bytes::<16>();
    b[6] = b[6] & 0x0f | 0x40;
    b[8] = b[8] & 0x3f | 0x80;
    let h = hex_of(&b);
    format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
}

/// `len` characters that are fine in a URL. (The alphabet of nanoid.)
pub fn text(len: usize) -> String {
    const ALPHABET: &[u8; 64] = b"useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjklqvwyzrict";
    let mut bytes = vec![0; len];
    getrandom::fill(&mut bytes).expect("the system's random source");
    bytes.iter().map(|b| char::from(ALPHABET[usize::from(b & 63)])).collect()
}

/// Less than `n`, each number as likely as the others.
pub fn below(n: u32) -> u32 {
    loop {
        let number = u32::from_le_bytes(bytes());
        // At the very end there is no room for all of them once more.
        if number < u32::MAX - u32::MAX % n {
            return number % n;
        }
    }
}

/// So many of these characters, each as likely as the others.
pub fn code(alphabet: &str, len: usize) -> String {
    let alphabet = alphabet.as_bytes();
    (0..len).map(|_| char::from(alphabet[below(alphabet.len() as u32) as usize])).collect()
}

fn hex_of(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_uuid_says_that_it_is_a_random_one() {
        for _ in 0..50 {
            let u = uuid();
            let parts: Vec<usize> = u.split('-').map(str::len).collect();
            assert_eq!(parts, [8, 4, 4, 4, 12]);
            assert!(u.as_bytes()[14] == b'4' && b"89ab".contains(&u.as_bytes()[19]), "{u}");
        }
        assert_ne!(uuid(), uuid());
        assert_eq!(hex().len(), 32);
    }

    #[test]
    fn a_text_uses_its_whole_alphabet() {
        let t = text(10_000);
        assert!(t.len() == 10_000 && t.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'));
        assert_eq!(t.bytes().collect::<std::collections::BTreeSet<_>>().len(), 64);
    }

    #[test]
    fn a_code_has_every_character_as_often() {
        let code = code("abc", 30_000);
        for c in "abc".chars() {
            let times = code.matches(c).count();
            assert!((9_000..11_000).contains(&times), "{c} {times} times");
        }
        assert!(code.len() == 30_000 && below(1) == 0);
    }
}
