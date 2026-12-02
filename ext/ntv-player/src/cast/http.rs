//! The minimal HTTP/1.1 client for talking to a TV on the LAN (http only, no TLS): fetching the description document (GET) and SOAP control (POST).
//! Reading a response understands `Content-Length` and `chunked`, falling back to reading until the connection closes.

use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{SocketAddr, TcpStream, ToSocketAddrs},
    time::Duration,
};

/// The timeout of connecting and of reading and writing: the TV is on the LAN and normally answers in tens of milliseconds.
const TIMEOUT: Duration = Duration::from_secs(5);

/// The limit of a response body (description documents and SOAP answers are both small).
const MAX_BODY: usize = 1024 * 1024;

#[derive(Debug)]
pub(super) struct Response {
    pub(super) status: u16,
    pub(super) body: String,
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
pub(super) fn soap(url: &str, action: &str, body: &str) -> Result<Response, String> {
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
    let (host, port, path) = split_url(url).ok_or_else(|| format!("地址不对：{url}"))?;
    let addr: SocketAddr = (host.as_str(), port)
        .to_socket_addrs()
        .map_err(|e| e.to_string())?
        .next()
        .ok_or_else(|| format!("找不到 {host}"))?;
    let mut stream = TcpStream::connect_timeout(&addr, TIMEOUT).map_err(|e| e.to_string())?;
    stream
        .set_read_timeout(Some(TIMEOUT))
        .map_err(|e| e.to_string())?;
    stream
        .set_write_timeout(Some(TIMEOUT))
        .map_err(|e| e.to_string())?;
    let mut head = format!(
        "{method} {path} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\nContent-Length: {}\r\nUser-Agent: Android UPnP/1.1 NTV/1.0\r\n",
        body.len()
    );
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    stream
        .write_all(head.as_bytes())
        .map_err(|e| e.to_string())?;
    stream
        .write_all(body.as_bytes())
        .map_err(|e| e.to_string())?;
    read_response(BufReader::new(stream))
}

/// Reads one HTTP response.
pub(super) fn read_response(mut reader: impl BufRead) -> Result<Response, String> {
    let mut line = String::new();
    reader.read_line(&mut line).map_err(|e| e.to_string())?;
    let status = line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| format!("不是 HTTP 响应：{}", line.trim()))?;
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
    let mut body = Vec::new();
    if chunked {
        loop {
            line.clear();
            reader.read_line(&mut line).map_err(|e| e.to_string())?;
            let size = usize::from_str_radix(line.trim().split(';').next().unwrap_or("0"), 16)
                .unwrap_or(0);
            if size == 0 || body.len() + size > MAX_BODY {
                break;
            }
            let mut chunk = vec![0; size];
            reader.read_exact(&mut chunk).map_err(|e| e.to_string())?;
            body.extend_from_slice(&chunk);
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
    Ok(Response {
        status,
        body: String::from_utf8_lossy(&body).into_owned(),
    })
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
}
