//! Looking up a name that somebody else chose (apps/api/src/lib/resolveHost.ts).
//!
//! The system does it on a thread of ours, which waits ten seconds and more
//! while the name's own server says nothing. A few hundred such names, as links
//! in messages, would hold all of these threads, and files and passwords need
//! them too. So the question goes out from here: over UDP, and over TCP where
//! the answer is too long for that (https://www.rfc-editor.org/rfc/rfc1035).

use super::Why;
use aws_lc_rs::rand;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::{TcpStream, UdpSocket};
use tokio::task::JoinSet;
use tokio::time::{Instant, sleep, sleep_until, timeout};

/// Nobody waits longer for a name.
const PATIENCE: Duration = Duration::from_secs(5);
/// Questions get lost, and name servers go down: after so long the next one is
/// asked, and the first again. A name that nobody has in store takes a second,
/// and Docker's own name server four while the first behind it is down.
const ASK_AGAIN: Duration = Duration::from_millis(1500);
/// With an address of the fourth version in hand, how much longer to wait for
/// those of the sixth.
const SIXTH_LATER: Duration = Duration::from_millis(250);

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    A = 1,
    Aaaa = 28,
}

/// All addresses that a name has, those of the fourth version first.
pub async fn look_up(name: &str) -> Result<Vec<IpAddr>, Why> {
    look_up_at(name, &name_servers()).await
}

async fn look_up_at(name: &str, servers: &[SocketAddr]) -> Result<Vec<IpAddr>, Why> {
    let (fourth, sixth) = (addresses(name, Kind::A, servers), addresses(name, Kind::Aaaa, servers));
    tokio::pin!(fourth, sixth);
    let mut found = Vec::new();
    let mut others = None;
    // Whether there are any of the sixth only matters if there are none of the
    // fourth.
    let first = tokio::select! {
        first = &mut fourth => first,
        second = &mut sixth => {
            others = Some(second);
            fourth.await
        }
    };
    let nothing = first.as_ref().map_or(true, Vec::is_empty);
    let failed = first.map(|first| found = first).err();
    let others = match others {
        Some(others) => others,
        None if nothing => sixth.await,
        None => timeout(SIXTH_LATER, sixth).await.unwrap_or(Ok(Vec::new())),
    };
    found.extend(others.unwrap_or_default());
    if found.is_empty() { Err(failed.unwrap_or(Why::NoAddress)) } else { Ok(found) }
}

/// The first real answer counts, whoever it is from. Empty: there is no such
/// name, or it has none of these.
async fn addresses(name: &str, kind: Kind, servers: &[SocketAddr]) -> Result<Vec<IpAddr>, Why> {
    if servers.is_empty() {
        return Err(Why::NoAddress);
    }
    let mut asked = JoinSet::new();
    let (mut times, mut due) = (0, Instant::now());
    let given_up = sleep(PATIENCE);
    tokio::pin!(given_up);
    loop {
        tokio::select! {
            () = &mut given_up => return Err(Why::NoAddress),
            () = sleep_until(due) => {
                let question = Question::new(name, kind).ok_or(Why::NoAddress)?;
                asked.spawn(ask(question, servers[times % servers.len()]));
                times += 1;
                due = Instant::now() + ASK_AGAIN;
            }
            Some(answer) = asked.join_next() => match answer {
                Ok(Some(found)) => return Ok(found),
                // This one can't say. The next may, as long as there is one
                // that wasn't asked yet.
                _ if !asked.is_empty() => {}
                _ if times < servers.len() => due = Instant::now(),
                _ if times > servers.len() => return Err(Why::NoAddress),
                _ => {}
            },
        }
    }
}

/// `None`: it couldn't say.
async fn ask(question: Question, server: SocketAddr) -> Option<Vec<IpAddr>> {
    let here: IpAddr = if server.is_ipv4() { Ipv4Addr::UNSPECIFIED.into() } else { Ipv6Addr::UNSPECIFIED.into() };
    // From another port each time, and heard from nobody but this server.
    let socket = UdpSocket::bind((here, 0)).await.ok()?;
    socket.connect(server).await.ok()?;
    socket.send(&question.message).await.ok()?;
    let mut answer = [0; 4096];
    loop {
        let size = socket.recv(&mut answer).await.ok()?;
        match question.read(&answer[..size]) {
            Read::Said(found) => return Some(found),
            Read::CannotSay => return None,
            Read::NotToThis => {}
            Read::CutOff => return ask_for_all_of_it(question, server).await,
        }
    }
}

async fn ask_for_all_of_it(question: Question, server: SocketAddr) -> Option<Vec<IpAddr>> {
    let mut stream = TcpStream::connect(server).await.ok()?;
    let length = u16::try_from(question.message.len()).ok()?;
    stream.write_all(&[&length.to_be_bytes()[..], &question.message].concat()).await.ok()?;
    let mut answer = vec![0; usize::from(stream.read_u16().await.ok()?)];
    stream.read_exact(&mut answer).await.ok()?;
    match question.read(&answer) {
        Read::Said(found) => Some(found),
        _ => None,
    }
}

enum Read {
    Said(Vec<IpAddr>),
    CannotSay,
    NotToThis,
    CutOff,
}

struct Question {
    message: Vec<u8>,
    kind: Kind,
}

impl Question {
    /// `None`: it isn't a name.
    fn new(name: &str, kind: Kind) -> Option<Question> {
        let mut message = vec![0; 12];
        // So that nobody can answer who hasn't seen it.
        rand::fill(&mut message[..2]).ok()?;
        // "Find out for me", and one question.
        message[2] = 1;
        message[5] = 1;
        let name = name.strip_suffix('.').unwrap_or(name);
        for label in name.split('.') {
            let length = u8::try_from(label.len()).ok().filter(|length| (1..64).contains(length))?;
            message.push(length);
            message.extend_from_slice(label.as_bytes());
        }
        message.extend_from_slice(&[0, 0, kind as u8, 0, 1]);
        // 12 before the name, 4 behind it.
        (message.len() <= 12 + 255 + 4).then_some(Question { message, kind })
    }

    fn read(&self, answer: &[u8]) -> Read {
        let asked = self.message.len();
        let is_to_this = answer.len() >= asked && answer[..2] == self.message[..2] && answer[2] & 0x80 != 0 && answer[12..asked].eq_ignore_ascii_case(&self.message[12..]);
        if !is_to_this {
            return Read::NotToThis;
        }
        if answer[2] & 2 != 0 {
            return Read::CutOff;
        }
        match answer[3] & 15 {
            0 => {}
            // There is no such name.
            3 => return Read::Said(Vec::new()),
            _ => return Read::CannotSay,
        }
        let records = u16::from_be_bytes([answer[6], answer[7]]);
        let mut rest = &answer[asked..];
        let mut found = Vec::new();
        for _ in 0..records {
            let Some((record, after)) = record(rest) else { return Read::CannotSay };
            rest = after;
            // Others say which name it goes by in truth.
            let address = match (self.kind, record) {
                (Kind::A, ([0, 1, 0, 1], data)) => <[u8; 4]>::try_from(data).ok().map(IpAddr::from),
                (Kind::Aaaa, ([0, 28, 0, 1], data)) => <[u8; 16]>::try_from(data).ok().map(IpAddr::from),
                _ => None,
            };
            found.extend(address);
        }
        Read::Said(found)
    }
}

/// Its kind and class with its data, and what comes after it.
fn record(from: &[u8]) -> Option<(([u8; 4], &[u8]), &[u8])> {
    let mut rest = from;
    // Whose record it is: labels, until an empty one or a reference to a name
    // further up.
    loop {
        let (length, after) = rest.split_first()?;
        match length {
            0 => rest = after,
            0xc0.. => rest = after.get(1..)?,
            _ => {
                rest = after.get(usize::from(*length)..)?;
                continue;
            }
        }
        break;
    }
    let (kind, after) = rest.split_first_chunk::<4>()?;
    // Four bytes say how long it holds.
    let (length, after) = after.get(4..)?.split_first_chunk::<2>()?;
    let (data, after) = after.split_at_checked(usize::from(u16::from_be_bytes(*length)))?;
    Some(((*kind, data), after))
}

/// Those of the system. Read each time, since they can change; in a container
/// it is always Docker's own.
fn name_servers() -> Vec<SocketAddr> {
    let file = std::fs::read_to_string("/etc/resolv.conf").unwrap_or_default();
    let mut servers = named_in(&file);
    if servers.is_empty() {
        servers.push((Ipv4Addr::LOCALHOST, 53).into());
    }
    servers
}

fn named_in(file: &str) -> Vec<SocketAddr> {
    let address = |line: &str| {
        let mut words = line.split_ascii_whitespace();
        let of_a_server = words.next()? == "nameserver";
        words.next().filter(|_| of_a_server)?.parse::<IpAddr>().ok()
    };
    file.lines().filter_map(address).take(3).map(|ip| (ip, 53).into()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use tokio::net::TcpListener;

    const FOURTH: IpAddr = IpAddr::V4(Ipv4Addr::new(203, 0, 113, 5));
    const SIXTH: IpAddr = IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 1));

    /// What the name asks for: `a400` answers with an address of the fourth
    /// version after 400 ms, `aaaa20` with one of the sixth after 20, `lost`
    /// doesn't answer the first question, `none` says there is no such name,
    /// `broken` that something went wrong, `long` that it doesn't fit. What
    /// isn't in the name is never answered, or with `only`, that there is none.
    fn answer(question: &[u8], seen: &mut HashMap<Vec<u8>, u32>, whole: bool) -> Option<(Vec<u8>, Duration)> {
        let name = String::from_utf8_lossy(&question[13..13 + usize::from(question[12])]).into_owned();
        let words: Vec<&str> = name.split('-').collect();
        let kind = question[question.len() - 3];
        let times = seen.entry(question[12..].to_vec()).or_default();
        *times += 1;
        if words.contains(&"lost") && *times == 1 {
            return None;
        }
        let say = |flags: [u8; 2], records: &[&[u8]], after| {
            let head = [&question[..2], &flags, &[0, 1, 0, records.len() as u8, 0, 0, 0, 0]].concat();
            Some(([&head, &question[12..], &records.concat()].concat(), Duration::from_millis(after)))
        };
        if words.contains(&"none") {
            return say([0x81, 0x83], &[], 0);
        }
        if words.contains(&"broken") {
            return say([0x81, 0x82], &[], 0);
        }
        if words.contains(&"long") && !whole {
            return say([0x83, 0x80], &[], 0);
        }
        let prefix = if kind == 1 { "a" } else { "aaaa" };
        let after = words.iter().find_map(|word| word.strip_prefix(prefix)?.parse().ok());
        let Some(after) = after else { return words.contains(&"only").then(|| say([0x81, 0x80], &[], 0)).flatten() };
        // The name it goes by in truth, then the address of that.
        let other: &[u8] = &[0xc0, 12, 0, 5, 0, 1, 0, 0, 0, 60, 0, 6, 4, b'r', b'e', b'a', b'l', 0];
        let data = if kind == 1 { vec![203, 0, 113, 5] } else { Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 1).octets().to_vec() };
        let address = [&[4, b'r', b'e', b'a', b'l', 0, 0, kind, 0, 1, 0, 0, 0, 60, 0, data.len() as u8][..], &data].concat();
        say([0x81, 0x80], &[other, &address], after)
    }

    async fn server() -> SocketAddr {
        let (udp, tcp) = loop {
            let udp = UdpSocket::bind("127.0.0.1:0").await.unwrap();
            if let Ok(tcp) = TcpListener::bind(udp.local_addr().unwrap()).await {
                break (std::sync::Arc::new(udp), tcp);
            }
        };
        let address = udp.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut seen, mut question) = (HashMap::new(), [0; 512]);
            loop {
                let (size, from) = udp.recv_from(&mut question).await.unwrap();
                let Some((answer, after)) = answer(&question[..size], &mut seen, false) else { continue };
                let udp = udp.clone();
                tokio::spawn(async move {
                    // First one to a question that nobody asked.
                    let other = [&[!answer[0]], &answer[1..]].concat();
                    udp.send_to(&other, from).await.unwrap();
                    sleep(after).await;
                    udp.send_to(&answer, from).await.unwrap();
                });
            }
        });
        tokio::spawn(async move {
            loop {
                let (mut stream, _) = tcp.accept().await.unwrap();
                let mut question = vec![0; usize::from(stream.read_u16().await.unwrap())];
                stream.read_exact(&mut question).await.unwrap();
                let (answer, _) = answer(&question, &mut HashMap::new(), true).unwrap();
                stream.write_all(&[&(answer.len() as u16).to_be_bytes()[..], &answer].concat()).await.unwrap();
            }
        });
        address
    }

    /// One that never says a word.
    async fn silent() -> (UdpSocket, SocketAddr) {
        let socket = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let address = socket.local_addr().unwrap();
        (socket, address)
    }

    async fn timed(name: &str, servers: &[SocketAddr]) -> (Result<Vec<IpAddr>, Why>, u128) {
        let began = Instant::now();
        let found = look_up_at(name, servers).await;
        (found, began.elapsed().as_millis())
    }

    #[tokio::test]
    async fn names_the_fourth_version_first_and_waits_for_a_slow_answer() {
        let server = [server().await];
        let ((both, _), (slow, waited), (fourth, hurried), (sixth, _), (late, _)) = tokio::join!(
            timed("a40-aaaa0.test", &server),
            timed("a400-only.test", &server),
            // Of the sixth not a word: that isn't waited for long.
            timed("a0.test", &server),
            timed("only-aaaa20.test.", &server),
            timed("a0-aaaa400.test", &server),
        );
        assert_eq!((both, slow, fourth), (Ok(vec![FOURTH, SIXTH]), Ok(vec![FOURTH]), Ok(vec![FOURTH])));
        assert!(waited >= 400 && (250..1000).contains(&hurried), "{waited} {hurried}");
        assert_eq!((sixth, late), (Ok(vec![SIXTH]), Ok(vec![FOURTH])));
        let (long, _) = timed("long-a0-aaaa0.test", &server).await;
        assert_eq!(long, Ok(vec![FOURTH, SIXTH]));
    }

    #[tokio::test]
    async fn says_at_once_that_there_is_nothing() {
        let server = [server().await];
        for name in ["none.test", "only.test", "", ".", "a..test", &"a".repeat(64), &vec!["a".repeat(60); 5].join(".")] {
            let (found, waited) = timed(name, &server).await;
            assert!(found == Err(Why::NoAddress) && waited < 1000, "{name}: {found:?} after {waited}");
        }
    }

    #[tokio::test]
    async fn asks_again_and_the_next_server() {
        let (working, (_socket, silent)) = (server().await, silent().await);
        let (one, two, other_down) = ([working], [working, working], [silent, working]);
        let ((lost, first), (down, second), (failed, third), (broken, last)) = tokio::join!(
            timed("lost-a0-aaaa0.test", &one),
            timed("a0-aaaa0.test", &other_down),
            timed("broken-a0.test", &two),
            timed("broken-only.test", &one),
        );
        assert!(lost == Ok(vec![FOURTH, SIXTH]) && (1500..2500).contains(&first), "{lost:?} after {first}");
        assert!(down == Ok(vec![FOURTH, SIXTH]) && (1500..2500).contains(&second), "{down:?} after {second}");
        // Each of them once, and one more time.
        assert!(failed == Err(Why::NoAddress) && (1500..2500).contains(&third), "{failed:?} after {third}");
        assert!(broken == Err(Why::NoAddress) && (1500..2500).contains(&last), "{broken:?} after {last}");
    }

    #[tokio::test]
    async fn gives_up_on_silent_ones_and_holds_up_nobody() {
        let (working, (_socket, silent)) = (server().await, silent().await);
        let silent = [silent];
        let many = async {
            let mut all = JoinSet::new();
            for i in 0..600 {
                all.spawn(async move { timed(&format!("name{i}.test"), &silent).await });
            }
            all.join_all().await
        };
        let quick = async {
            sleep(Duration::from_millis(500)).await;
            timed("a0-aaaa0.test", &[working]).await
        };
        let (many, (quick, waited)) = tokio::join!(many, quick);
        assert!(many.iter().all(|(found, waited)| *found == Err(Why::NoAddress) && (5000..7000).contains(waited)));
        assert!(quick == Ok(vec![FOURTH, SIXTH]) && waited < 500, "{waited}");
    }

    #[test]
    fn reads_the_file_of_the_system() {
        let file = "# comment\nsearch lan\nnameserver 127.0.0.11\n nameserver\t::1 # x\nnameserver nobody\noptions ndots:0\n#nameserver 9.9.9.9\n";
        assert_eq!(named_in(file), ["127.0.0.11:53".parse().unwrap(), "[::1]:53".parse().unwrap()]);
    }

    #[test]
    fn takes_no_harm_from_a_broken_answer() {
        let question = Question::new("a.test", Kind::A).unwrap();
        let mut answer = question.message.clone();
        (answer[2], answer[3], answer[7]) = (0x81, 0x80, 2);
        answer.extend([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 203, 0, 113, 5]);
        answer.extend([1, b'b', 0, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 203, 0, 113, 6]);
        assert!(matches!(question.read(&answer), Read::Said(found) if found.len() == 2));
        for size in 0..answer.len() {
            assert!(!matches!(question.read(&answer[..size]), Read::Said(_)), "{size}");
        }
        // To another question, or a question itself.
        for (at, with) in [(0, !answer[0]), (2, 1), (13, b'b')] {
            let mut other = answer.clone();
            other[at] = with;
            assert!(matches!(question.read(&other), Read::NotToThis), "{at}");
        }
    }
}
