//! Small things that JavaScript does in its own way. Apps and people have
//! built on them for years, so they are done the same way here.
//!
//! The tests replay what Node said (js-vectors.mjs and base64-vectors.mjs in
//! rust/tools).

/// `\s`, and what `trim()` takes away.
pub fn is_space(c: char) -> bool {
    c == '\u{FEFF}' || c.is_whitespace() && c != '\u{85}'
}

pub fn trim(text: &str) -> &str {
    text.trim_matches(is_space)
}

/// `text.length`
pub fn len16(text: &str) -> usize {
    text.encode_utf16().count()
}

/// The beginning of a text, as far as `most` of its `length` reaches. A
/// character that would be cut in half is left out.
pub fn cut16(text: &str, most: usize) -> &str {
    let mut length = 0;
    let fits = |c: &char| {
        length += c.len_utf16();
        length <= most
    };
    let end = text.chars().take_while(fits).map(char::len_utf8).sum();
    &text[..end]
}

/// `Number(text)`. Hexadecimal and the like is exact up to 2^53, and no use of
/// a number reaches further.
pub fn number(text: &str) -> f64 {
    let text = trim(text);
    match text {
        "" => return 0.0,
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    for (prefixes, radix) in [(["0x", "0X"], 16), (["0o", "0O"], 8), (["0b", "0B"], 2)] {
        if let Some(digits) = prefixes.iter().find_map(|p| text.strip_prefix(p)) {
            let more = |n: f64, c: char| Some(n * f64::from(radix) + f64::from(c.to_digit(radix)?));
            return digits.chars().try_fold(0.0, more).filter(|_| !digits.is_empty()).unwrap_or(f64::NAN);
        }
    }
    // Rust takes "inf" and "nan" too.
    let decimal = text.bytes().all(|b| b.is_ascii_digit() || b".eE+-".contains(&b));
    decimal.then(|| text.parse().ok()).flatten().unwrap_or(f64::NAN)
}

/// `encodeURIComponent(text)`
pub fn encode_component(text: &str) -> String {
    let mut out = String::with_capacity(text.len() * 3 / 2);
    for b in text.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(char::from(b));
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// `decodeURIComponent(text)`. `None` where that throws.
pub fn decode_component(text: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(text.len());
    let mut rest = text.as_bytes();
    while let [first, after @ ..] = rest {
        if *first == b'%' {
            bytes.push(escaped(rest.get(..3)?)?);
            rest = &rest[3..];
        } else {
            bytes.push(*first);
            rest = after;
        }
    }
    String::from_utf8(bytes).ok()
}

/// Of something in an address, which an app may have escaped twice.
pub fn decoded_again(text: String) -> String {
    decode_component(&text).unwrap_or(text)
}

/// The names and values of a query (what stands behind the `?`), as Hono reads
/// them: what isn't an escape stays as it is.
pub fn query(text: &str) -> Vec<(String, String)> {
    let part = |text: &str| unescape(&text.replace('+', " "));
    text.split('&')
        .map(|pair| pair.split_once('=').unwrap_or((pair, "")))
        .map(|(name, value)| (part(name), part(value)))
        .filter(|(name, _)| !name.is_empty())
        .collect()
}

/// Each run of `%XX` becomes text if it is some, and stays if it isn't.
fn unescape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('%') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        let bytes: Vec<u8> = rest.as_bytes().chunks(3).map_while(escaped).collect();
        let run = &rest[..bytes.len() * 3];
        if run.is_empty() {
            out.push('%');
            rest = &rest[1..];
        } else {
            out.push_str(&String::from_utf8(bytes).unwrap_or_else(|_| run.to_owned()));
            rest = &rest[run.len()..];
        }
    }
    out + rest
}

/// `Buffer.from(text, 'base64')`: as far as the first `=`, and without whatever
/// doesn't belong there.
pub fn base64(text: &str) -> Vec<u8> {
    let mut data = Vec::with_capacity(text.len() / 4 * 3 + 3);
    let (mut bits, mut have) = (0u32, 0);
    for unit in text.encode_utf16() {
        // Of a letter from elsewhere Node takes the lower half.
        let six = match unit as u8 {
            b @ b'A'..=b'Z' => b - b'A',
            b @ b'a'..=b'z' => b - b'a' + 26,
            b @ b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        bits = bits << 6 | u32::from(six);
        have += 6;
        if have >= 8 {
            have -= 8;
            data.push((bits >> have) as u8);
        }
    }
    data
}

fn escaped(three: &[u8]) -> Option<u8> {
    let [b'%', high, low] = three else { return None };
    let digit = |b: &u8| char::from(*b).to_digit(16);
    u8::try_from(digit(high)? * 16 + digit(low)?).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::print_number;
    use serde_json::Value;

    #[test]
    fn reads_the_base64_that_node_reads() {
        let vectors: Vec<(String, String)> = serde_json::from_str(include_str!("../tests/vectors/base64.json")).unwrap();
        assert!(vectors.len() > 200);
        for (text, hex) in vectors {
            let here: String = base64(&text).iter().map(|b| format!("{b:02x}")).collect();
            assert_eq!(here, hex, "{text:?}");
        }
    }

    #[test]
    fn does_what_node_does() {
        let vectors: Value = serde_json::from_str(include_str!("../tests/vectors/js.json")).unwrap();
        let of = |name: &str| vectors[name].as_array().unwrap().clone();
        let text = |v: &Value| v.as_str().unwrap().to_owned();
        for v in of("number") {
            let n = number(&text(&v[0]));
            assert_eq!(if n.is_nan() { "NaN".into() } else { print_number(n) }, text(&v[1]), "{}", v[0]);
        }
        for v in of("trimmed") {
            assert_eq!(trim(&text(&v[0])), text(&v[1]));
        }
        let spaces: Vec<u64> = ('\0'..=char::MAX).filter(|c| is_space(*c)).map(u64::from).collect();
        assert_eq!(spaces, of("spaces").iter().map(|v| v.as_u64().unwrap()).collect::<Vec<_>>());
        for v in of("encodeURIComponent") {
            assert_eq!(encode_component(&text(&v[0])), text(&v[1]));
        }
        for v in of("decodeURIComponent") {
            assert_eq!(decode_component(&text(&v[0])), v[1].as_str().map(str::to_owned), "{}", v[0]);
        }
        for v in of("length") {
            assert_eq!(len16(&text(&v[0])) as u64, v[1].as_u64().unwrap(), "{}", v[0]);
        }
        for v in of("query") {
            let asked = text(&v[0]);
            let given = query(asked.strip_prefix('?').unwrap_or(""));
            let mut want = v[1].as_array().unwrap().iter().map(|pair| (text(&pair[0]), &pair[1])).collect::<Vec<_>>();
            // Node has them by name, each with the list of its values.
            for (name, value) in &given {
                let (_, values) = want.iter().find(|(n, _)| n == name).unwrap_or_else(|| panic!("{asked}: {name}"));
                assert!(values.as_array().unwrap().iter().any(|v| v == value), "{asked}: {name} = {value:?}, not {values}");
            }
            want.retain(|(name, _)| !given.iter().any(|(n, _)| n == name));
            assert!(want.is_empty(), "{asked}: {want:?}");
        }
    }
}
