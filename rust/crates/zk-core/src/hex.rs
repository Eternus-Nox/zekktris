//! Bytes as hexadecimal numbers.

pub fn of(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// In large letters as well as in small ones. `None` if it is anything else.
pub fn read(text: &str) -> Option<Vec<u8>> {
    let digit = |b: &u8| char::from(*b).to_digit(16).map(|d| d as u8);
    text.as_bytes().chunks(2).map(|two| Some(digit(two.first()?)? << 4 | digit(two.get(1)?)?)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn there_and_back() {
        assert_eq!(of(&[0, 10, 255]), "000aff");
        assert_eq!(read("000aFf"), Some(vec![0, 10, 255]));
        assert_eq!(read(""), Some(vec![]));
        for odd in ["0", "000", "0g", "+1", " 1", "\u{e9}"] {
            assert_eq!(read(odd), None, "{odd}");
        }
    }
}
