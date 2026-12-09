//! SSDP discovery: an M-SEARCH is sent to `239.255.255.250:1900`, the answers of the TVs (DLNA media renderers) are collected and their description document URLs taken out.

use std::{
    collections::HashMap,
    io::ErrorKind,
    net::{IpAddr, Ipv4Addr, SocketAddrV4, UdpSocket},
    time::{Duration, Instant},
};

const MULTICAST: SocketAddrV4 = SocketAddrV4::new(Ipv4Addr::new(239, 255, 255, 250), 1900);

/// Description documents taken from one answering address: a device holds a renderer or two.
const PER_SENDER: usize = 4;
/// Description documents taken in all. Each one is fetched on its own thread, so a device answering with thousands of
/// addresses must not get them all in (nor crowd out the other devices: see [`PER_SENDER`]).
const MAX_LOCATIONS: usize = 64;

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

/// The description document URLs collected, deduplicated and in the order they arrived.
#[derive(Default)]
struct Found {
    locations: Vec<String>,
    per_sender: HashMap<IpAddr, usize>,
}

impl Found {
    /// Takes one answer from `sender`; returns `(accepted_location, has_room)`.
    fn add_streaming(&mut self, sender: IpAddr, answer: &str) -> (Option<String>, bool) {
        let mut accepted = None;
        if self.locations.len() < MAX_LOCATIONS
            && let Some(location) = location_of(answer)
            && !self.locations.contains(&location)
        {
            let taken = self.per_sender.entry(sender).or_default();
            if *taken < PER_SENDER {
                *taken += 1;
                accepted = Some(location.clone());
                self.locations.push(location);
            }
        }
        (accepted, self.locations.len() < MAX_LOCATIONS)
    }

    #[cfg(test)]
    fn add(&mut self, sender: IpAddr, answer: &str) -> bool {
        self.add_streaming(sender, answer).1
    }
}

/// Searches for `timeout`, invoking `on_location` immediately as each new deduplicated description document URL arrives
/// ([`PER_SENDER`] from one address, [`MAX_LOCATIONS`] in all). Every target is sent twice (UDP may drop packets).
pub(super) fn search_streaming(
    timeout: Duration,
    mut on_location: impl FnMut(String),
) -> std::io::Result<()> {
    let socket = UdpSocket::bind("0.0.0.0:0")?;
    socket.set_multicast_ttl_v4(4)?;
    for _ in 0..2 {
        for target in TARGETS {
            socket.send_to(search_message(target).as_bytes(), MULTICAST)?;
        }
    }
    let deadline = Instant::now() + timeout;
    let mut found = Found::default();
    let mut buffer = [0u8; 4096];
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break;
        }
        socket.set_read_timeout(Some(left))?;
        match socket.recv_from(&mut buffer) {
            Ok((n, from)) => {
                let (accepted, has_room) =
                    found.add_streaming(from.ip(), &String::from_utf8_lossy(&buffer[..n]));
                if let Some(loc) = accepted {
                    on_location(loc);
                }
                if !has_room {
                    break;
                }
            }
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => break,
            Err(e) => return Err(e),
        }
    }
    Ok(())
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
    fn one_device_cannot_flood_the_search() {
        let answer = |host: &str, port: u32| {
            format!("HTTP/1.1 200 OK\r\nLOCATION: http://{host}:{port}/d.xml\r\n\r\n")
        };
        let mut found = Found::default();
        let flooder = IpAddr::from([10, 0, 0, 9]);
        for port in 0..10_000 {
            assert!(found.add(flooder, &answer("10.0.0.9", port)));
        }
        assert_eq!(found.locations.len(), PER_SENDER);
        // Another TV still gets in, and its second answer with the same address counts once
        let tv = IpAddr::from([10, 0, 0, 2]);
        found.add(tv, &answer("10.0.0.2", 1400));
        found.add(tv, &answer("10.0.0.2", 1400));
        assert_eq!(found.locations.len(), PER_SENDER + 1);
        assert_eq!(found.locations[PER_SENDER], "http://10.0.0.2:1400/d.xml");

        // In all at most MAX_LOCATIONS, after which the search stops listening
        let mut found = Found::default();
        let room: Vec<bool> = (0..MAX_LOCATIONS as u32 + 5)
            .map(|i| found.add(IpAddr::from(i.to_be_bytes()), &answer("10.0.0.3", i)))
            .collect();
        assert_eq!(found.locations.len(), MAX_LOCATIONS);
        assert_eq!(room.iter().filter(|r| **r).count(), MAX_LOCATIONS - 1);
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
