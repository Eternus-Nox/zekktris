//! Whether we still answer. Where Node has started us it sees to that
//! (apps/api/src/zkServer.ts). Where there is none we do it ourselves, from a
//! thread of its own, because what hangs can't look at itself.

use std::io::{ErrorKind, Read as _, Result, Write as _};
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::sync::mpsc::channel;
use std::thread;
use std::time::Duration;

const EVERY: Duration = Duration::from_secs(5);
/// So many times in a row without an answer, and the program ends. Docker starts
/// it again.
const MOST_MISSED: u32 = 3;

pub fn start(listens: SocketAddr) {
    let address = from_here(listens);
    thread::spawn(move || {
        until_it_hangs(EVERY, || answers(address, EVERY));
        within(Duration::from_secs(1), || log!(Error, "does not answer any more, stopping"));
        std::process::exit(1);
    });
}

/// What hangs may be the log itself, if nobody takes what is in it.
fn within(patience: Duration, last_words: impl FnOnce() + Send + 'static) {
    let (done, said) = channel();
    thread::spawn(move || {
        last_words();
        done.send(()).ok();
    });
    said.recv_timeout(patience).ok();
}

fn until_it_hangs(every: Duration, answers: impl Fn() -> bool) {
    let mut missed = 0;
    while missed < MOST_MISSED {
        thread::sleep(every);
        missed = if answers() { 0 } else { missed + 1 };
    }
}

/// Where that is reached from this machine.
fn from_here(mut listens: SocketAddr) -> SocketAddr {
    if listens.ip().is_unspecified() {
        listens.set_ip(if listens.is_ipv4() { Ipv4Addr::LOCALHOST.into() } else { Ipv6Addr::LOCALHOST.into() });
    }
    listens
}

fn answers(address: SocketAddr, patience: Duration) -> bool {
    let asked = || -> Result<[u8; 12]> {
        let mut server = TcpStream::connect_timeout(&address, patience)?;
        server.set_read_timeout(Some(patience))?;
        server.write_all(b"GET /health/rust HTTP/1.1\r\nHost: zk-server\r\nConnection: close\r\n\r\n")?;
        let mut begins = [0; 12];
        server.read_exact(&mut begins)?;
        Ok(begins)
    };
    is_fine(asked())
}

/// Where no port is free to ask from, nothing is known about us.
fn is_fine(answer: Result<[u8; 12]>) -> bool {
    match answer {
        Ok(begins) => begins == *b"HTTP/1.1 200",
        Err(why) => why.kind() == ErrorKind::AddrNotAvailable,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::net::TcpListener;

    #[test]
    fn stops_only_after_several_misses_in_a_row() {
        let asked = Cell::new(0);
        until_it_hangs(Duration::ZERO, || {
            asked.set(asked.get() + 1);
            [3, 6].contains(&asked.get())
        });
        assert_eq!(asked.get(), 9);
    }

    #[test]
    fn stops_even_if_the_log_hangs() {
        let (say, heard) = channel();
        within(Duration::from_secs(60), move || say.send("stopping").unwrap());
        assert_eq!(heard.try_recv(), Ok("stopping"));
        within(Duration::from_millis(10), || thread::sleep(Duration::from_secs(60)));
    }

    #[test]
    fn an_answer_is_one_that_comes_in_time_and_says_yes() {
        let asked = |says: Option<&'static str>| {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let server = thread::spawn(move || {
                let (mut client, _) = listener.accept().unwrap();
                match says {
                    Some(says) => client.write_all(says.as_bytes()).unwrap(),
                    None => thread::sleep(Duration::from_millis(200)),
                }
                // Until it has gone.
                client.read_to_end(&mut Vec::new()).ok();
            });
            let fine = answers(address, Duration::from_millis(100));
            server.join().unwrap();
            fine
        };
        assert!(asked(Some("HTTP/1.1 200 OK\r\n\r\n")));
        assert!(!asked(Some("HTTP/1.1 502 Bad Gateway\r\n\r\n")));
        assert!(!asked(None));
        let nobody = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
        assert!(!answers(nobody, Duration::from_millis(100)));
    }

    #[test]
    fn does_not_stop_because_it_could_not_ask() {
        assert!(is_fine(Err(ErrorKind::AddrNotAvailable.into())));
        assert!(!is_fine(Err(ErrorKind::ConnectionRefused.into())));
        assert!(!is_fine(Err(ErrorKind::TimedOut.into())));
    }

    #[test]
    fn knows_where_it_is_reached() {
        for (listens, address) in [("0.0.0.0:1", "127.0.0.1:1"), ("[::]:1", "[::1]:1"), ("10.0.0.7:1", "10.0.0.7:1"), ("[::1]:1", "[::1]:1")] {
            assert_eq!(from_here(listens.parse().unwrap()).to_string(), address);
        }
    }
}
