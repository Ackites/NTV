//! SSDP discovery: an M-SEARCH is sent to `239.255.255.250:1900`, the answers of the TVs (DLNA media renderers) are collected and their description document URLs taken out.

use std::{
    collections::HashSet,
    io::ErrorKind,
    net::{Ipv4Addr, SocketAddrV4, UdpSocket},
    time::{Duration, Instant},
};

const MULTICAST: SocketAddrV4 = SocketAddrV4::new(Ipv4Addr::new(239, 255, 255, 250), 1900);

/// The device types searched for: a media renderer and an AVTransport service (some TVs answer only one of them).
const TARGETS: [&str; 2] = [
    "urn:schemas-upnp-org:device:MediaRenderer:1",
    "urn:schemas-upnp-org:service:AVTransport:1",
];

/// The M-SEARCH request (answer within `MX` seconds).
pub(super) fn search_message(target: &str) -> String {
    format!(
        "M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 2\r\nST: {target}\r\nUSER-AGENT: Android UPnP/1.1 NTV/1.0\r\n\r\n"
    )
}

/// Takes the description document URL (`LOCATION`) out of one answer; `None` for a non-200 answer or one without a URL.
pub(super) fn location_of(response: &str) -> Option<String> {
    let mut lines = response.lines();
    let status = lines.next()?;
    if !status.starts_with("HTTP/1.") || !status.contains(" 200") {
        return None;
    }
    lines.find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.trim()
            .eq_ignore_ascii_case("location")
            .then(|| value.trim().to_owned())
            .filter(|v| v.starts_with("http://"))
    })
}

/// Searches for `timeout` and returns the deduplicated description document URLs in the order they arrived. Every target is sent twice (UDP may drop packets).
pub(super) fn search(timeout: Duration) -> std::io::Result<Vec<String>> {
    let socket = UdpSocket::bind("0.0.0.0:0")?;
    socket.set_multicast_ttl_v4(4)?;
    for _ in 0..2 {
        for target in TARGETS {
            socket.send_to(search_message(target).as_bytes(), MULTICAST)?;
        }
    }
    let deadline = Instant::now() + timeout;
    let mut seen = HashSet::new();
    let mut found = Vec::new();
    let mut buffer = [0u8; 4096];
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break;
        }
        socket.set_read_timeout(Some(left))?;
        match socket.recv_from(&mut buffer) {
            Ok((n, _)) => {
                if let Some(location) = location_of(&String::from_utf8_lossy(&buffer[..n]))
                    && seen.insert(location.clone())
                {
                    found.push(location);
                }
            }
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => break,
            Err(e) => return Err(e),
        }
    }
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_location() {
        let response = "HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age=1800\r\nLocation: http://192.168.1.20:49152/description.xml\r\nST: urn:schemas-upnp-org:device:MediaRenderer:1\r\nUSN: uuid:abc::urn:schemas-upnp-org:device:MediaRenderer:1\r\n\r\n";
        assert_eq!(
            location_of(response).as_deref(),
            Some("http://192.168.1.20:49152/description.xml")
        );
        // Not an answer (another device's NOTIFY), no URL, or not http
        assert_eq!(
            location_of("NOTIFY * HTTP/1.1\r\nLOCATION: http://a/\r\n\r\n"),
            None
        );
        assert_eq!(location_of("HTTP/1.1 200 OK\r\nST: x\r\n\r\n"), None);
        assert_eq!(
            location_of("HTTP/1.1 200 OK\r\nLOCATION: https://a/\r\n\r\n"),
            None
        );
    }

    #[test]
    fn search_request_format() {
        let m = search_message(TARGETS[0]);
        assert!(m.starts_with("M-SEARCH * HTTP/1.1\r\n"));
        assert!(m.contains("MAN: \"ssdp:discover\"\r\n"));
        assert!(m.contains("ST: urn:schemas-upnp-org:device:MediaRenderer:1\r\n"));
        assert!(m.ends_with("\r\n\r\n"));
    }
}
