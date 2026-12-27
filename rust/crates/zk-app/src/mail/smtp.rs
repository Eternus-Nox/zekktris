//! Handing mails to the operator's mail server (apps/api/src/lib/smtp.ts): the
//! sending half of SMTP (RFC 5321), as much of it as relays ask for. TLS from
//! the first byte or after STARTTLS (RFC 3207), a login with PLAIN or LOGIN
//! (RFC 4954), one recipient per mail.
//!
//!  - Encryption. STARTTLS is used whenever the server offers it, and then its
//!    certificate has to be right, or nothing is sent. But whoever sits on the
//!    way can take the offer out of the server's answer, and would be sent the
//!    password and every reset link. So without encryption this talks only to
//!    servers close by: on this computer, in Docker's networks, on the LAN.
//!  - One question, one answer. Nothing is sent ahead of an answer, so whatever
//!    the server says without being asked is a mistake, or not from the server,
//!    and ends the connection. That holds for what comes in before the
//!    encryption starts, too: it would be read as if it had come after
//!    (RFC 3207 5).
//!  - Never twice. A server closes a connection that was idle for a while, and
//!    that can cross with the next mail. The mail then goes out over a new one,
//!    but only if nothing of the message itself was sent: a server that has it
//!    may have taken the mail, whether its answer gets here or not
//!    (RFC 5321 4.1.1.4).
//!  - What the server says stays out of the errors: it quotes the recipient's
//!    address.

use super::letter::{Letter, is_domain};
use crate::outside::{Outside, Why, find, reach};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use std::future::{Future, poll_fn};
use std::io;
use std::net::IpAddr;
use std::ops::RangeInclusive;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::Poll;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt as _, ReadBuf};
use tokio::sync::Semaphore;
use tokio::time::{Instant, sleep, timeout};

/// At once. Microsoft allows a mailbox no more.
const CONNECTIONS: usize = 3;
/// So many wait only if the server has been out of reach for a while.
const MOST_WAITING: usize = 1000;
/// Whoever asked for the mail has given up by then.
const WAITING: Duration = Duration::from_secs(5 * 60);
/// For finding the address and connecting, and again for the TLS handshake.
const CONNECT: Duration = Duration::from_secs(15);
/// Some servers keep everyone waiting for the first answer, to see which
/// spammers don't.
const ANSWER: Duration = Duration::from_secs(30);
/// For the answer to the message itself. The server may look for viruses first,
/// and giving up here leaves open whether the mail went out.
const ACCEPT: Duration = Duration::from_secs(120);
/// How long a connection waits for the next mail: enough for a run of them.
const KEPT_FOR: Duration = Duration::from_secs(5);
/// For a goodbye to get through.
const GOODBYE: Duration = Duration::from_secs(2);
/// With all its lines. Real ones have a few hundred bytes.
const LONGEST_ANSWER: usize = 16 * 1024;
/// RFC 5321 4.5.3.1.4, without the CRLF.
const LONGEST_COMMAND: usize = 510;

const YES: RangeInclusive<u16> = 200..=299;
const READY: RangeInclusive<u16> = 220..=220;
const GO_ON: RangeInclusive<u16> = 334..=334;
const START: RangeInclusive<u16> = 354..=354;

/// Why a mail didn't go out, for the log.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NotSent {
    /// Those the log has always had:
    /// - `EDNS`: the server's name can't be found
    /// - `ESOCKET`: it can't be reached, or the connection broke
    /// - `ECONNECTION`: it hung up
    /// - `ETIMEDOUT`: it took too long
    /// - `ETLS`: no encryption, or a certificate that isn't right
    /// - `EPROTOCOL`: it doesn't want to talk, or makes no sense
    /// - `EAUTH`: user or password refused
    /// - `EENVELOPE`: sender or recipient refused
    /// - `EMESSAGE`: the message refused
    /// - `EQUEUE`: too many mails were waiting already
    pub code: &'static str,
    /// The number of the server's answer, if that was the trouble.
    pub answer: Option<u16>,
}

pub(super) fn no(code: &'static str) -> NotSent {
    NotSent { code, answer: None }
}

pub(super) struct Server {
    pub host: String,
    pub port: u16,
    /// TLS from the first byte (port 465), rather than STARTTLS (587, 25).
    pub secure: bool,
    /// User and password. Without them there is no login.
    pub login: Option<(String, String)>,
}

/// One mail server. Its connections are kept for a moment, so a run of mails
/// doesn't pay for a new one each time.
pub(super) struct Client {
    server: Server,
    outside: Arc<Outside>,
    /// For the mails that wait, and those on their way.
    places: Semaphore,
    turns: Semaphore,
    kept: Arc<Mutex<Vec<(Connection, Instant)>>>,
}

impl Client {
    pub fn new(server: Server, outside: Arc<Outside>) -> Client {
        let (places, turns) = (Semaphore::new(MOST_WAITING + CONNECTIONS), Semaphore::new(CONNECTIONS));
        Client { server, outside, places, turns, kept: Arc::default() }
    }

    /// Once this is there, the server has taken the mail.
    pub async fn send(&self, letter: &Letter) -> Result<(), NotSent> {
        let _place = self.places.try_acquire().map_err(|_| no("EQUEUE"))?;
        let _turn = timeout(WAITING, self.turns.acquire()).await.map_err(|_| no("ETIMEDOUT"))?;
        let connection = self.deliver(letter).await?;
        self.keep(connection);
        Ok(())
    }

    /// Returns the connection that took the mail, for the next one.
    async fn deliver(&self, letter: &Letter) -> Result<Connection, NotSent> {
        let kept = self.kept.lock().expect("never poisoned").pop();
        if let Some((mut used, _)) = kept {
            let Err(why) = used.send(letter).await else { return Ok(used) };
            // It may just have been open for too long, or have had its share of
            // mails. A no for good (5xx) stays a no.
            let is_final = used.may_have_mail || why.answer >= Some(500);
            used.end(why);
            if is_final {
                return Err(why);
            }
        }
        let mut new = Connection::open(&self.server, &self.outside).await?;
        match new.send(letter).await {
            Ok(()) => Ok(new),
            Err(why) => Err(new.end(why)),
        }
    }

    fn keep(&self, connection: Connection) {
        self.kept.lock().expect("never poisoned").push((connection, Instant::now()));
        let kept = self.kept.clone();
        tokio::spawn(async move {
            sleep(KEPT_FOR).await;
            let old: Vec<_> = kept.lock().expect("never poisoned").extract_if(.., |(_, since)| since.elapsed() >= KEPT_FOR).collect();
            old.into_iter().for_each(|(connection, _)| connection.say_goodbye());
        });
    }
}

trait Stream: AsyncRead + AsyncWrite + Send + Unpin {}
impl<S: AsyncRead + AsyncWrite + Send + Unpin> Stream for S {}

struct Connection {
    stream: Box<dyn Stream>,
    /// What came in and wasn't read yet.
    unread: Vec<u8>,
    /// Whether the server may have the last mail: from the first byte of its
    /// message on.
    may_have_mail: bool,
}

impl Connection {
    fn on(stream: impl Stream + 'static) -> Connection {
        Connection { stream: Box::new(stream), unread: Vec::new(), may_have_mail: false }
    }

    /// One that is ready for mails: encrypted if need be, and logged in.
    async fn open(server: &Server, outside: &Outside) -> Result<Connection, NotSent> {
        let connecting = async { reach(find(&server.host).await?, server.port).await };
        let stream = timeout(CONNECT, connecting).await.map_err(|_| no("ETIMEDOUT"))?;
        let stream = stream.map_err(|why| no(if why == Why::NoAddress { "EDNS" } else { "ESOCKET" }))?;
        let is_close = stream.peer_addr().is_ok_and(|there| is_close_by(there.ip()));
        let mut connection = Connection::on(stream);
        match connection.start(server, is_close, outside).await {
            Ok(()) => Ok(connection),
            Err(why) => Err(connection.end(why)),
        }
    }

    async fn start(&mut self, server: &Server, is_close: bool, outside: &Outside) -> Result<(), NotSent> {
        if server.secure {
            self.encrypt(&server.host, outside).await?;
        }
        within(ANSWER, self.answer(READY, "EPROTOCOL")).await?;
        let mut offers = self.hello().await?;
        let may_start = !server.secure && offered(&offers, "STARTTLS").is_some();
        if may_start {
            self.ask("STARTTLS", READY, "ETLS").await?;
            self.encrypt(&server.host, outside).await?;
            offers = self.hello().await?;
        }
        if !(server.secure || may_start || is_close) {
            return Err(no("ETLS"));
        }
        // One that offers no login may still take mails from this address. If it
        // doesn't, it will say so.
        match (&server.login, offered(&offers, "AUTH")) {
            (Some((user, password)), Some(ways)) => self.log_in(user, password, &ways).await,
            _ => Ok(()),
        }
    }

    async fn encrypt(&mut self, host: &str, outside: &Outside) -> Result<(), NotSent> {
        self.expect_silence().await?;
        let plain = std::mem::replace(&mut self.stream, Box::new(tokio::io::empty()));
        let secure = timeout(CONNECT, outside.encrypt(host, plain)).await.map_err(|_| no("ETIMEDOUT"))?;
        self.stream = Box::new(secure.map_err(|_| no("ETLS"))?);
        Ok(())
    }

    /// Returns the lines of the answer. All but the first say what it offers.
    async fn hello(&mut self) -> Result<Vec<String>, NotSent> {
        let me = own_name();
        match self.ask(&format!("EHLO {me}"), YES, "EPROTOCOL").await {
            // From before there was anything to offer (RFC 5321 3.2).
            Err(NotSent { answer: Some(500..), .. }) => self.ask(&format!("HELO {me}"), YES, "EPROTOCOL").await,
            answer => answer,
        }
    }

    async fn log_in(&mut self, user: &str, password: &str, ways: &[&str]) -> Result<(), NotSent> {
        if ways.contains(&"PLAIN") {
            let both = STANDARD.encode(format!("\0{user}\0{password}"));
            let in_one = format!("AUTH PLAIN {both}");
            if in_one.len() <= LONGEST_COMMAND {
                self.ask(&in_one, YES, "EAUTH").await?;
            } else {
                self.ask("AUTH PLAIN", GO_ON, "EAUTH").await?;
                self.ask(&both, YES, "EAUTH").await?;
            }
        } else if ways.contains(&"LOGIN") {
            self.ask("AUTH LOGIN", GO_ON, "EAUTH").await?;
            self.ask(&STANDARD.encode(user), GO_ON, "EAUTH").await?;
            self.ask(&STANDARD.encode(password), YES, "EAUTH").await?;
        } else {
            return Err(no("EAUTH"));
        }
        Ok(())
    }

    async fn send(&mut self, letter: &Letter) -> Result<(), NotSent> {
        self.may_have_mail = false;
        self.ask(&format!("MAIL FROM:<{}>", letter.from), YES, "EENVELOPE").await?;
        self.ask(&format!("RCPT TO:<{}>", letter.to), YES, "EENVELOPE").await?;
        self.ask("DATA", START, "EENVELOPE").await?;
        self.may_have_mail = true;
        // A line with nothing but a dot is the end, so every line that starts
        // with one gets another (RFC 5321 4.5.2). The first is a header.
        let message = letter.message.replace("\r\n.", "\r\n..");
        self.ask(&format!("{message}."), YES, "EMESSAGE").await?;
        Ok(())
    }

    /// Sends a line. Returns those of the answer if its number is as wanted.
    async fn ask(&mut self, line: &str, wanted: RangeInclusive<u16>, otherwise: &'static str) -> Result<Vec<String>, NotSent> {
        self.expect_silence().await?;
        let patience = if self.may_have_mail { ACCEPT } else { ANSWER };
        let asked = async {
            self.stream.write_all(format!("{line}\r\n").as_bytes()).await.map_err(|_| no("ESOCKET"))?;
            self.stream.flush().await.map_err(|_| no("ESOCKET"))?;
            self.answer(wanted, otherwise).await
        };
        within(patience, asked).await
    }

    async fn answer(&mut self, wanted: RangeInclusive<u16>, otherwise: &'static str) -> Result<Vec<String>, NotSent> {
        let mut answer: Option<(u16, Vec<String>)> = None;
        let mut heard = self.unread.len();
        loop {
            while let Some(end) = self.unread.iter().position(|b| *b == b'\n') {
                let line: Vec<u8> = self.unread.drain(..=end).collect();
                let (number, is_last, text) = read(&String::from_utf8_lossy(&line)).ok_or(no("EPROTOCOL"))?;
                let (first, lines) = answer.get_or_insert((number, Vec::new()));
                lines.push(text);
                // Each line has the same number (RFC 5321 4.2.1).
                if *first != number {
                    return Err(no("EPROTOCOL"));
                }
                if is_last && wanted.contains(&number) {
                    return Ok(std::mem::take(lines));
                }
                if is_last {
                    return Err(NotSent { code: otherwise, answer: Some(number) });
                }
            }
            if heard > LONGEST_ANSWER {
                return Err(no("EPROTOCOL"));
            }
            match self.stream.read_buf(&mut self.unread).await {
                Ok(0) => return Err(no("ECONNECTION")),
                Ok(more) => heard += more,
                Err(_) => return Err(no("ESOCKET")),
            }
        }
    }

    /// Fails if the server has said something that it wasn't asked, or is gone.
    async fn expect_silence(&mut self) -> Result<(), NotSent> {
        let mut one = [0];
        let mut said = ReadBuf::new(&mut one);
        match poll_fn(|cx| Poll::Ready(Pin::new(&mut self.stream).poll_read(cx, &mut said))).await {
            Poll::Pending if self.unread.is_empty() => Ok(()),
            Poll::Ready(Ok(())) if said.filled().is_empty() => Err(no("ECONNECTION")),
            Poll::Ready(Err(_)) => Err(no("ESOCKET")),
            _ => Err(no("EPROTOCOL")),
        }
    }

    /// Something went wrong. Who still answers gets a goodbye.
    fn end(self, why: NotSent) -> NotSent {
        if why.answer.is_some() {
            self.say_goodbye();
        }
        why
    }

    fn say_goodbye(mut self) {
        tokio::spawn(timeout(GOODBYE, async move {
            self.stream.write_all(b"QUIT\r\n").await?;
            self.stream.shutdown().await?;
            // Closed while something comes in, it could take that back.
            while self.stream.read_buf(&mut self.unread).await? > 0 {
                self.unread.clear();
            }
            io::Result::Ok(())
        }));
    }
}

async fn within<T>(patience: Duration, what: impl Future<Output = Result<T, NotSent>>) -> Result<T, NotSent> {
    timeout(patience, what).await.unwrap_or(Err(no("ETIMEDOUT")))
}

/// A line of an answer: its number, whether it is the last one, and what it
/// says, in capitals.
fn read(line: &str) -> Option<(u16, bool, String)> {
    let (number, rest) = line.trim_end().split_at_checked(3)?;
    let number = number.parse().ok().filter(|number| (200..600).contains(number))?;
    let text = if rest.is_empty() { "" } else { rest.strip_prefix([' ', '-'])? };
    Some((number, !rest.starts_with('-'), text.to_ascii_uppercase()))
}

/// What stands behind a word that the server offers. `None`: it doesn't.
fn offered<'a>(answer: &'a [String], word: &str) -> Option<Vec<&'a str>> {
    // Some repeat their logins as "AUTH=PLAIN LOGIN", for programs that are long
    // gone. The first line has the server's name.
    let words = answer.iter().skip(1).map(|line| line.split([' ', '=']).collect::<Vec<_>>());
    let found: Vec<_> = words.filter(|words| words[0] == word).collect();
    (!found.is_empty()).then(|| found.into_iter().flat_map(|words| words.into_iter().skip(1)).collect())
}

/// What this computer is called: its full name, or an address if it has none
/// (RFC 5321 4.1.4). A container has none.
fn own_name() -> String {
    let name = std::fs::read_to_string("/proc/sys/kernel/hostname").unwrap_or_default().trim().to_ascii_lowercase();
    if name.contains('.') && is_domain(&name) { name } else { "[127.0.0.1]".into() }
}

/// On this computer or in a private network, or in one of those that carriers
/// and Tailscale have (RFC 6598). In doubt it isn't.
fn is_close_by(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(ip) => ip.is_loopback() || ip.is_private() || ip.is_link_local() || matches!(ip.octets(), [100, 64..=127, ..]),
        IpAddr::V6(ip) => ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local(),
    }
}

#[cfg(test)]
mod tests {
    use super::super::letter::Mail;
    use super::*;
    use rustls::ServerConfig;
    use rustls::pki_types::pem::PemObject as _;
    use rustls::pki_types::{CertificateDer, PrivateKeyDer};
    use tokio::io::{AsyncBufReadExt as _, BufReader};
    use tokio::net::TcpListener;
    use tokio_rustls::TlsAcceptor;

    const CERTIFICATE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/outside/server.pem");
    const PLAIN: &str = "250-mx.test\r\n250 SIZE 1000000";

    /// What a mail server heard: each line with the number of its connection, and
    /// a star if it came encrypted. The end of a message is a dot.
    #[derive(Default)]
    struct Heard {
        lines: Vec<String>,
        mails: Vec<String>,
        open: usize,
        most_open: usize,
    }

    #[derive(Clone)]
    struct There {
        heard: Arc<Mutex<Heard>>,
        port: u16,
    }

    impl There {
        fn lines(&self) -> Vec<String> {
            self.heard.lock().unwrap().lines.clone()
        }

        fn mails(&self) -> Vec<String> {
            self.heard.lock().unwrap().mails.clone()
        }

        fn client(&self) -> Client {
            self.client_as(|_| ())
        }

        fn client_as(&self, set: impl Fn(&mut Server)) -> Client {
            let mut server = Server { host: "localhost".into(), port: self.port, secure: false, login: None };
            set(&mut server);
            Client::new(server, Arc::new(Outside::new(Some(CERTIFICATE))))
        }
    }

    /// Takes everything, one step at a time. `answer` may say something else: it
    /// gets the line as `Heard` has it, and how many mails there are. The line is
    /// empty when a connection comes in, and with an empty answer it hangs up.
    async fn server(answer: impl Fn(&str, usize) -> Option<String> + Send + Sync + 'static) -> There {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let there = There { heard: Arc::default(), port: listener.local_addr().unwrap().port() };
        let (answer, all) = (Arc::new(answer), there.clone());
        tokio::spawn(async move {
            for connection in 1.. {
                let (stream, _) = listener.accept().await.unwrap();
                let (answer, heard) = (answer.clone(), all.heard.clone());
                tokio::spawn(async move {
                    {
                        let mut heard = heard.lock().unwrap();
                        heard.open += 1;
                        heard.most_open = heard.most_open.max(heard.open);
                    }
                    talk(Box::new(stream), connection, &*answer, &heard).await.ok();
                    heard.lock().unwrap().open -= 1;
                });
            }
        });
        there
    }

    async fn talk(stream: Box<dyn Stream>, connection: usize, answer: &(impl Fn(&str, usize) -> Option<String> + ?Sized), heard: &Mutex<Heard>) -> io::Result<()> {
        let certificate = CertificateDer::from_pem_file(CERTIFICATE).unwrap();
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let tls = ServerConfig::builder_with_provider(provider).with_safe_default_protocol_versions().unwrap().with_no_client_auth();
        let tls = Arc::new(tls.with_single_cert(vec![certificate], PrivateKeyDer::from_pem_file(CERTIFICATE).unwrap()).unwrap());
        let mut there = BufReader::new(stream);
        let mut who = connection.to_string();
        if answer("", 0).as_deref() == Some("TLS") {
            there = BufReader::new(Box::new(TlsAcceptor::from(tls.clone()).accept(there.into_inner()).await?));
            who.push('*');
        }
        let mut line = String::new();
        loop {
            let (word, mails) = (line.split(' ').next().unwrap(), heard.lock().unwrap().mails.len());
            let said = if line.is_empty() { String::new() } else { format!("{who} {line}") };
            let said = answer(&said, mails).filter(|answer| answer != "TLS").unwrap_or_else(|| {
                let usual = match word {
                    "" => "220 mx.test",
                    "EHLO" => PLAIN,
                    "STARTTLS" => "220 ready",
                    "DATA" => "354 go ahead",
                    "QUIT" => "221 bye",
                    _ => "250 ok",
                };
                usual.into()
            });
            // Whatever is sent ahead of the answer is a mistake.
            if said.is_empty() || !there.buffer().is_empty() {
                return Ok(());
            }
            there.write_all(format!("{said}\r\n").as_bytes()).await?;
            there.flush().await?;
            match (word, &said[..3]) {
                ("QUIT", _) => return Ok(()),
                ("STARTTLS", "220") => {
                    there = BufReader::new(Box::new(TlsAcceptor::from(tls.clone()).accept(there.into_inner()).await?));
                    who.push('*');
                }
                ("DATA", "354") => {
                    let mut message = String::new();
                    while !message.ends_with("\r\n.\r\n") {
                        if there.read_line(&mut message).await? == 0 {
                            return Ok(());
                        }
                    }
                    line = ".".into();
                    let mut heard = heard.lock().unwrap();
                    heard.lines.push(format!("{who} ."));
                    heard.mails.push(message.strip_suffix(".\r\n").unwrap().replace("\r\n..", "\r\n."));
                    continue;
                }
                _ => (),
            }
            line.clear();
            if there.read_line(&mut line).await? == 0 {
                return Ok(());
            }
            line.truncate(line.strip_suffix("\r\n").unwrap().len());
            heard.lock().unwrap().lines.push(format!("{who} {line}"));
        }
    }

    fn letter() -> Letter {
        let mail = Mail { subject: "It", text: ".\n..\n\n.x\n".into(), html: String::new() };
        Letter::new("us@example.com", "sam@example.org", &mail).unwrap()
    }

    /// The lines of one mail over a connection.
    fn mail(who: &str) -> Vec<String> {
        ["MAIL FROM:<us@example.com>", "RCPT TO:<sam@example.org>", "DATA", "."].iter().map(|line| format!("{who} {line}")).collect()
    }

    fn hello(who: &str) -> String {
        format!("{who} EHLO {}", own_name())
    }

    #[tokio::test]
    async fn hands_a_mail_over() {
        let there = server(|_, _| None).await;
        let letter = letter();
        assert_eq!(there.client().send(&letter).await, Ok(()));
        assert_eq!(there.lines(), [vec![hello("1")], mail("1")].concat());
        assert!(letter.message.contains("\r\n.\r\n..\r\n\r\n.x\r\n") && there.mails() == [letter.message]);
        // Also to one from before there was EHLO.
        let old = server(|line, _| line.contains("EHLO").then(|| "500 what?".into())).await;
        assert_eq!(old.client().send(&self::letter()).await, Ok(()));
        assert_eq!(old.lines()[..2], [hello("1"), format!("1 HELO {}", own_name())]);
    }

    #[tokio::test]
    async fn encrypts_whenever_it_can() {
        let login = |server: &mut Server| server.login = Some(("me".into(), "pass".into()));
        let offers = |line: &str, _| {
            // What it says without encryption doesn't count.
            let offer = if line.contains('*') { "250 AUTH PLAIN" } else { "250-AUTH LOGIN\r\n250 STARTTLS" };
            line.contains("EHLO").then(|| format!("250-mx.test\r\n{offer}"))
        };
        let there = server(offers).await;
        assert_eq!(there.client_as(login).send(&letter()).await, Ok(()));
        let begin = [hello("1"), "1 STARTTLS".into(), hello("1*"), "1* AUTH PLAIN AG1lAHBhc3M=".into()];
        assert_eq!(there.lines(), [begin.to_vec(), mail("1*")].concat());

        // From the first byte, and by the server's address.
        let there = server(|line, _| line.is_empty().then(|| "TLS".into())).await;
        let secure = |server: &mut Server| (server.secure, server.host) = (true, "127.0.0.1".into());
        assert_eq!(there.client_as(secure).send(&letter()).await, Ok(()));
        assert_eq!(there.lines(), [vec![hello("1*")], mail("1*")].concat());
    }

    #[tokio::test]
    async fn sends_nothing_without_the_encryption_it_needs() {
        let offers = |line: &str| line.contains("EHLO").then(|| "250-mx.test\r\n250 STARTTLS".to_owned());
        // Nobody vouches for the certificate.
        let there = server(move |line, _| offers(line)).await;
        let stranger = Client { outside: Arc::new(Outside::new(None)), ..there.client() };
        assert_eq!(stranger.send(&letter()).await, Err(no("ETLS")));
        assert_eq!(there.lines(), [hello("1"), "1 STARTTLS".into()]);
        // Something slipped in that would be read as if it had come encrypted.
        let there = server(move |line, _| if line.contains("STARTTLS") { Some("220 ready\r\n250 AUTH PLAIN".into()) } else { offers(line) }).await;
        assert_eq!(there.client().send(&letter()).await, Err(no("EPROTOCOL")));
        assert_eq!(there.lines(), [hello("1"), "1 STARTTLS".into()]);
        // The server says no to it now, or offers none and isn't close by.
        let there = server(move |line, _| if line.contains("STARTTLS") { Some("454 not now".into()) } else { offers(line) }).await;
        assert_eq!(there.client().send(&letter()).await, Err(NotSent { code: "ETLS", answer: Some(454) }));
        let there = server(|_, _| None).await;
        let stream = reach(find("localhost").await.unwrap(), there.port).await.unwrap();
        let client = there.client();
        assert_eq!(Connection::on(stream).start(&client.server, false, &client.outside).await, Err(no("ETLS")));
        assert_eq!(there.lines(), [hello("1")]);
    }

    #[test]
    fn knows_who_is_close_by() {
        for (ip, close) in [
            ("127.0.0.1", true), ("10.1.2.3", true), ("172.17.0.1", true), ("192.168.1.1", true), ("169.254.1.1", true), ("100.64.0.1", true),
            ("100.127.255.254", true), ("::1", true), ("fd00::1", true), ("fe80::1", true), ("::ffff:10.0.0.1", true), ("8.8.8.8", false),
            ("172.32.0.1", false), ("100.63.0.1", false), ("100.128.0.1", false), ("0.0.0.0", false), ("2606:4700::1111", false), ("::", false),
            ("::ffff:8.8.8.8", false), ("ff02::1", false),
        ] {
            assert_eq!(is_close_by(ip.parse().unwrap()), close, "{ip}");
        }
    }

    #[tokio::test]
    async fn logs_in_the_way_the_server_knows() {
        let long = "p".repeat(400);
        let long_plain = STANDARD.encode(format!("\0me\0{long}"));
        for (offers, password, said) in [
            ("AUTH PLAIN LOGIN", "pass", vec!["AUTH PLAIN AG1lAHBhc3M="]),
            ("AUTH=GSSAPI LOGIN", "pass", vec!["AUTH LOGIN", "bWU=", "cGFzcw=="]),
            ("auth xoauth2\r\n250 AUTH=plain", "pass", vec!["AUTH PLAIN AG1lAHBhc3M="]),
            ("AUTH PLAIN", &long, vec!["AUTH PLAIN", &long_plain]),
            // It may take mails from this address all the same.
            ("SIZE 1", "pass", vec![]),
        ] {
            let offers_there = offers.replace("\r\n250 ", "\r\n250-");
            let there = server(move |line, _| match line {
                // The name of a server is no offer.
                _ if line.contains("EHLO") => Some(format!("250-AUTH LOGIN\r\n250-{offers_there}\r\n250 HELP")),
                "1 AUTH LOGIN" | "1 AUTH PLAIN" | "1 bWU=" => Some("334 VXNlcm5hbWU6".into()),
                _ => None,
            });
            let there = there.await;
            let client = there.client_as(|server| server.login = Some(("me".into(), password.into())));
            assert_eq!(client.send(&letter()).await, Ok(()), "{offers}");
            let said = said.iter().map(|line| format!("1 {line}")).collect();
            assert_eq!(there.lines(), [vec![hello("1")], said, mail("1")].concat(), "{offers}");
        }
        for (offers, answer) in [("AUTH GSSAPI NTLM", None), ("AUTH PLAIN", Some(535)), ("AUTH LOGIN", Some(535))] {
            let there = server(move |line, _| match line {
                _ if line.contains("EHLO") => Some(format!("250-mx.test\r\n250 {offers}")),
                "1 AUTH LOGIN" => Some("334 VXNlcm5hbWU6".into()),
                _ => Some("535 5.7.8 me and pass are wrong".into()).filter(|_| line.starts_with("1 ")),
            });
            let there = there.await;
            let client = there.client_as(|server| server.login = Some(("me".into(), "pass".into())));
            assert_eq!(client.send(&letter()).await, Err(NotSent { code: "EAUTH", answer }), "{offers}");
        }
    }

    #[tokio::test]
    async fn takes_only_a_yes_for_a_yes() {
        let long = format!("{}250 ok", "250-and so on\r\n".repeat(1200)).leak();
        let refused = |code, answer| Err(NotSent { code, answer: Some(answer) });
        for (at, says, comes_out) in [
            ("", "554 no", refused("EPROTOCOL", 554)),
            ("", "SSH-2.0-OpenSSH_9.9", Err(no("EPROTOCOL"))),
            ("", "", Err(no("ECONNECTION"))),
            ("EHLO", "421 too busy", refused("EPROTOCOL", 421)),
            ("MAIL", "450 later", refused("EENVELOPE", 450)),
            ("RCPT", "550 nobody", refused("EENVELOPE", 550)),
            ("RCPT", "251 they moved", Ok(())),
            ("RCPT", "250-ok\r\n250-ok\r\n250", Ok(())),
            ("RCPT", "250-ok\n250 ok", Ok(())),
            ("RCPT", "250-ok\r\n251 ok", Err(no("EPROTOCOL"))),
            ("RCPT", "250 ok\r\n250 ok", Err(no("EPROTOCOL"))),
            ("RCPT", "250ok", Err(no("EPROTOCOL"))),
            ("RCPT", "0250 ok", Err(no("EPROTOCOL"))),
            ("RCPT", "150 ok", Err(no("EPROTOCOL"))),
            ("RCPT", "650 ok", Err(no("EPROTOCOL"))),
            ("RCPT", "25", Err(no("EPROTOCOL"))),
            ("RCPT", "ok", Err(no("EPROTOCOL"))),
            ("RCPT", long, Err(no("EPROTOCOL"))),
            ("RCPT", "", Err(no("ECONNECTION"))),
            ("DATA", "250 ok", refused("EENVELOPE", 250)),
            (".", "554 5.7.1 looks like spam", refused("EMESSAGE", 554)),
            (".", "354 go on", refused("EMESSAGE", 354)),
            (".", "", Err(no("ECONNECTION"))),
        ] {
            let there = server(move |line, _| (line.split(' ').nth(1).unwrap_or_default() == at).then(|| says.into())).await;
            assert_eq!(there.client().send(&letter()).await, comes_out, "{at} {says:.40}");
        }
        let nobody = TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap().port();
        let there = There { heard: Arc::default(), port: nobody };
        assert_eq!(there.client().send(&letter()).await, Err(no("ESOCKET")));
        let nameless = there.client_as(|server| server.host = "nobody.invalid".into());
        assert_eq!(nameless.send(&letter()).await, Err(no("EDNS")));
    }

    /// The time runs on by itself while nobody has anything to do.
    #[tokio::test(start_paused = true)]
    async fn waits_only_so_long() {
        let there = There { heard: Arc::default(), port: 25 };
        let client = there.client();
        let began = Instant::now();
        let (ours, theirs) = tokio::io::duplex(1024);
        assert_eq!(Connection::on(ours).start(&client.server, true, &client.outside).await, Err(no("ETIMEDOUT")));
        assert_eq!(began.elapsed().as_secs(), 30);
        // Longer for the message itself, also if nobody reads it.
        for buffer in [64, 1 << 20] {
            let (ours, theirs) = tokio::io::duplex(buffer);
            tokio::spawn(async move {
                let mut there = BufReader::new(theirs);
                for answer in ["250 ok\r\n", "250 ok\r\n", "354 go ahead\r\n"] {
                    there.read_line(&mut String::new()).await.unwrap();
                    there.write_all(answer.as_bytes()).await.unwrap();
                }
                std::future::pending::<()>().await;
            });
            let began = Instant::now();
            assert_eq!(Connection::on(ours).send(&letter()).await, Err(no("ETIMEDOUT")));
            assert_eq!(began.elapsed().as_secs(), 120);
        }
        // And for its turn.
        let busy = Client { turns: Semaphore::new(0), ..there.client() };
        let began = Instant::now();
        assert_eq!(busy.send(&letter()).await, Err(no("ETIMEDOUT")));
        assert_eq!(began.elapsed().as_secs(), 300);
        let full = Client { places: Semaphore::new(0), ..there.client() };
        assert_eq!(full.send(&letter()).await, Err(no("EQUEUE")));
        drop(theirs);
    }

    #[tokio::test]
    async fn needs_few_connections() {
        let there = server(|_, _| None).await;
        let client = there.client();
        for _ in 0..3 {
            assert_eq!(client.send(&letter()).await, Ok(()));
        }
        assert_eq!(there.lines(), [vec![hello("1")], mail("1"), mail("1"), mail("1")].concat());
        // It leaves politely when there is nothing more to do.
        sleep(KEPT_FOR + Duration::from_millis(300)).await;
        assert_eq!((there.lines().last().unwrap().as_str(), there.heard.lock().unwrap().open), ("1 QUIT", 0));

        let there = server(|_, _| None).await;
        let client = Arc::new(there.client());
        let letters: Vec<Letter> = (0..40).map(|_| letter()).collect();
        let mut all: Vec<String> = letters.iter().map(|letter| letter.message.clone()).collect();
        let sent: Vec<_> = letters.into_iter().map(|letter| (client.clone(), letter)).map(|(client, letter)| tokio::spawn(async move { client.send(&letter).await })).collect();
        for sent in sent {
            assert_eq!(sent.await.unwrap(), Ok(()));
        }
        let mut mails = there.mails();
        (mails.sort(), all.sort());
        assert_eq!(mails, all);
        assert_eq!(there.heard.lock().unwrap().most_open, CONNECTIONS);
    }

    #[tokio::test]
    async fn sends_nothing_twice() {
        let refused = |code, answer| Err(NotSent { code, answer: Some(answer) });
        // What becomes of the second mail, over a connection that has been used,
        // and how many connections there were.
        for (at, says, comes_out, connections) in [
            ("MAIL", "", Ok(()), 2),
            ("MAIL", "421 that is enough", Ok(()), 2),
            ("RCPT", "", Ok(()), 2),
            ("RCPT", "450 later", Ok(()), 2),
            ("DATA", "", Ok(()), 2),
            ("DATA", "what?", Ok(()), 2),
            ("MAIL", "550 never", refused("EENVELOPE", 550), 1),
            ("RCPT", "550 nobody", refused("EENVELOPE", 550), 1),
            (".", "", Err(no("ECONNECTION")), 1),
            (".", "451 later", refused("EMESSAGE", 451), 1),
            (".", "what?", Err(no("EPROTOCOL")), 1),
        ] {
            // The server counts what it has: at the dot that is one more.
            let before = if at == "." { 2 } else { 1 };
            let there = server(move |line, mails| (mails == before && line.starts_with(&format!("1 {at}"))).then(|| says.into())).await;
            let client = there.client();
            assert_eq!(client.send(&letter()).await, Ok(()));
            assert_eq!(client.send(&letter()).await, comes_out, "{at} {says}");
            let greeted = there.lines().iter().filter(|line| line.contains("EHLO")).count();
            assert_eq!((greeted, there.mails().len()), (connections, if at == "." || comes_out.is_ok() { 2 } else { 1 }), "{at} {says}");
        }
        // The server hung up in the meantime, or said that it will.
        for says in ["", "250 ok\r\n421 idle for too long"] {
            let there = server(move |line, mails| (line == "1 ." && mails == 1).then(|| says.into())).await;
            let client = there.client();
            let first = client.send(&letter()).await;
            assert_eq!(first, if says.is_empty() { Err(no("ECONNECTION")) } else { Ok(()) });
            sleep(Duration::from_millis(50)).await;
            assert_eq!((client.send(&letter()).await, there.mails().len()), (Ok(()), 2), "{says}");
        }
    }
}
