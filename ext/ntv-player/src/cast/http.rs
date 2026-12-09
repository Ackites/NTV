//! The minimal HTTP/1.1 client for talking to a TV on the LAN (http only, no TLS): fetching the description document (GET) and SOAP control (POST).
//! Reading a response understands `Content-Length` and `chunked`, falling back to reading until the connection closes.
//! Whatever answers is a device on the LAN (any of them can answer the search), so a response is bounded in size and in time.

use crate::i18n::tr;
use std::{
    fmt::Write as FmtWrite,
    io::{self, BufRead, BufReader, Read, Write},
    net::{IpAddr, SocketAddr, TcpStream, ToSocketAddrs},
    time::{Duration, Instant},
};

/// The timeout of connecting and of each read and write: the TV is on the LAN and normally answers in tens of milliseconds.
const TIMEOUT: Duration = Duration::from_secs(5);

/// The time the whole response may take. The per-read timeout alone lets a device that keeps trickling bytes hold a request
/// (and the device search waiting for it) forever.
const RESPONSE_TIME: Duration = Duration::from_secs(10);

/// The limit of a response body (description documents and SOAP answers are both small).
const MAX_BODY: usize = 1024 * 1024;

/// The limit of everything read for one response (status line, headers, chunk framing and body), so a device sending a
/// line that never ends cannot fill the memory.
const MAX_RESPONSE: u64 = MAX_BODY as u64 + 64 * 1024;

#[derive(Debug)]
pub(crate) struct Response {
    pub(crate) status: u16,
    pub(crate) body: String,
}

/// Splits `http://host:port/path`.
pub(super) fn split_url(url: &str) -> Option<(String, u16, String)> {
    let rest = url.strip_prefix("http://")?;
    let (authority, path) = rest
        .split_once('/')
        .map_or((rest, "/".to_owned()), |(a, p)| (a, format!("/{p}")));
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) => (h.to_owned(), p.parse().ok()?),
        None => (authority.to_owned(), 80),
    };
    (!host.is_empty()).then_some((host, port, path))
}

pub(super) fn get(url: &str) -> Result<Response, String> {
    request("GET", url, &[], "")
}

/// POSTs a SOAP request.
pub(crate) fn soap(url: &str, action: &str, body: &str) -> Result<Response, String> {
    request(
        "POST",
        url,
        &[
            ("Content-Type", "text/xml; charset=\"utf-8\""),
            ("SOAPACTION", action),
        ],
        body,
    )
}

fn request(
    method: &str,
    url: &str,
    headers: &[(&str, &str)],
    body: &str,
) -> Result<Response, String> {
    let (host, port, path) = split_url(url).ok_or_else(|| tr!("cast.bad_address", url = url))?;
    // Fast path for LAN IP literals (nearly all DLNA devices) avoiding OS DNS resolution
    let addr: SocketAddr = match host.parse::<IpAddr>() {
        Ok(ip) => SocketAddr::new(ip, port),
        Err(_) => (host.as_str(), port)
            .to_socket_addrs()
            .map_err(|e| e.to_string())?
            .next()
            .ok_or_else(|| tr!("cast.host_not_found", host = host))?,
    };
    let mut stream = TcpStream::connect_timeout(&addr, TIMEOUT).map_err(|e| e.to_string())?;
    let _ = stream.set_nodelay(true);
    stream
        .set_write_timeout(Some(TIMEOUT))
        .map_err(|e| e.to_string())?;
    // Coalesce headers and body into a single buffer to send in one write syscall (avoiding Nagle + delayed-ACK stalls)
    let mut packet = String::with_capacity(192 + path.len() + host.len() + body.len());
    let _ = write!(
        packet,
        "{method} {path} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\nContent-Length: {}\r\nUser-Agent: Android UPnP/1.1 NTV/1.0\r\n",
        body.len()
    );
    for (name, value) in headers {
        let _ = write!(packet, "{name}: {value}\r\n");
    }
    packet.push_str("\r\n");
    packet.push_str(body);
    stream
        .write_all(packet.as_bytes())
        .map_err(|e| e.to_string())?;
    read_response(BufReader::new(Deadline {
        stream,
        until: Instant::now() + RESPONSE_TIME,
    }))
}

/// The connection, read with one deadline for the whole response.
struct Deadline {
    stream: TcpStream,
    until: Instant,
}

impl Read for Deadline {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let left = self.until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(io::ErrorKind::TimedOut.into());
        }
        self.stream.set_read_timeout(Some(left.min(TIMEOUT)))?;
        self.stream.read(buf)
    }
}

/// Reads one HTTP response, at most [`MAX_RESPONSE`] bytes in all.
pub(crate) fn read_response(reader: impl BufRead) -> Result<Response, String> {
    let mut reader = reader.take(MAX_RESPONSE);
    let mut line = String::new();
    reader.read_line(&mut line).map_err(|e| e.to_string())?;
    let status = line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| {
            let start: String = line.trim().chars().take(80).collect();
            tr!("cast.not_http", start = start)
        })?;
    let (mut length, mut chunked) = (None, false);
    loop {
        line.clear();
        reader.read_line(&mut line).map_err(|e| e.to_string())?;
        let header = line.trim_end();
        if header.is_empty() {
            break;
        }
        if let Some((name, value)) = header.split_once(':') {
            let value = value.trim();
            if name.eq_ignore_ascii_case("content-length") {
                length = value.parse::<usize>().ok();
            } else if name.eq_ignore_ascii_case("transfer-encoding")
                && value.eq_ignore_ascii_case("chunked")
            {
                chunked = true;
            }
        }
    }
    // The headers used up the limit without ending
    if reader.limit() == 0 {
        return Err(tr!("cast.header_too_long"));
    }
    let mut body = Vec::new();
    if chunked {
        loop {
            line.clear();
            reader.read_line(&mut line).map_err(|e| e.to_string())?;
            let size = usize::from_str_radix(line.trim().split(';').next().unwrap_or("0"), 16)
                .unwrap_or(0);
            // Compared without adding: the size is the device's word, and one near usize::MAX would wrap past the limit
            if size == 0 || size > MAX_BODY - body.len() {
                break;
            }
            let prev = body.len();
            body.resize(prev + size, 0);
            reader
                .read_exact(&mut body[prev..])
                .map_err(|e| e.to_string())?;
            line.clear();
            reader.read_line(&mut line).map_err(|e| e.to_string())?;
        }
    } else if let Some(length) = length {
        body.resize(length.min(MAX_BODY), 0);
        reader.read_exact(&mut body).map_err(|e| e.to_string())?;
    } else {
        reader
            .take(MAX_BODY as u64)
            .read_to_end(&mut body)
            .map_err(|e| e.to_string())?;
    }
    let body = String::from_utf8(body)
        .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
    Ok(Response { status, body })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_url() {
        assert_eq!(
            split_url("http://192.168.1.2:49152/upnp/control/AVTransport1"),
            Some((
                "192.168.1.2".to_owned(),
                49152,
                "/upnp/control/AVTransport1".to_owned()
            ))
        );
        assert_eq!(
            split_url("http://tv.local"),
            Some(("tv.local".to_owned(), 80, "/".to_owned()))
        );
        assert_eq!(split_url("https://a/"), None);
    }

    #[test]
    fn reads_length_chunked_and_close_delimited_responses() {
        let r = read_response("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello!!".as_bytes())
            .unwrap();
        assert_eq!((r.status, r.body.as_str()), (200, "hello"));
        let r = read_response("HTTP/1.1 500 Internal\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n".as_bytes()).unwrap();
        assert_eq!((r.status, r.body.as_str()), (500, "abcde"));
        let r = read_response("HTTP/1.0 200 OK\r\n\r\nrest".as_bytes()).unwrap();
        assert_eq!(r.body, "rest");
        assert!(read_response("garbage\r\n\r\n".as_bytes()).is_err());
    }

    #[test]
    fn chunk_size_near_usize_max_does_not_wrap_past_the_limit() {
        // After a first chunk, adding the device's size to the length so far wrapped around and passed the limit check
        let r = read_response(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\nffffffffffffffff\r\nxyz\r\n0\r\n\r\n"
                .as_bytes(),
        )
        .unwrap();
        assert_eq!(r.body, "abc");
    }

    #[test]
    fn endless_line_stops_at_the_limit() {
        let e = read_response(BufReader::new(io::repeat(b'a'))).unwrap_err();
        assert!(
            e.chars().count() < 100,
            "the reason carries the whole line: {} bytes",
            e.len()
        );
        let endless_header = "HTTP/1.1 200 OK\r\n".as_bytes().chain(io::repeat(b'a'));
        assert!(read_response(BufReader::new(endless_header)).is_err());
    }

    #[test]
    fn trickling_response_ends_at_the_deadline() {
        use std::{net::TcpListener, thread};
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = server.local_addr().unwrap();
        thread::spawn(move || {
            let (mut client, _) = server.accept().unwrap();
            // A byte every 20 ms: every read gets data in time, so only the deadline ends the response
            let _ = client.write_all(b"HTTP/1.1 200 OK\r\n");
            while client.write_all(b"a").is_ok() {
                thread::sleep(Duration::from_millis(20));
            }
        });
        let started = Instant::now();
        let stream = TcpStream::connect(address).unwrap();
        let until = Instant::now() + Duration::from_millis(300);
        assert!(read_response(BufReader::new(Deadline { stream, until })).is_err());
        assert!(started.elapsed() < Duration::from_secs(3));
    }
}
