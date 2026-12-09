//! UPnP SOAP control: AVTransport (setting the URL, play, pause, stop, seek, progress and state) and RenderingControl (volume).

use std::borrow::Cow;
use std::fmt::Write as FmtWrite;

use roxmltree::Document;

use super::http;
use crate::i18n::tr;

const AV: &str = "urn:schemas-upnp-org:service:AVTransport:1";
const RC: &str = "urn:schemas-upnp-org:service:RenderingControl:1";

/// The TV's current playback state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Transport {
    Playing,
    Paused,
    Stopped,
    /// Loading (TRANSITIONING).
    Loading,
    NoMedia,
}

/// One control call: the service, the action name and the arguments.
pub(crate) fn envelope(service: &str, action: &str, args: &[(&str, &str)]) -> String {
    let args_len: usize = args.iter().map(|(k, v)| k.len() * 2 + v.len() + 8).sum();
    let mut out = String::with_capacity(240 + service.len() + action.len() * 2 + args_len);
    let _ = write!(
        out,
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>\
<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\">\
<s:Body><u:{action} xmlns:u=\"{service}\">"
    );
    for (name, value) in args {
        let _ = write!(out, "<{name}>{}</{name}>", escape(value));
    }
    let _ = write!(out, "</u:{action}></s:Body></s:Envelope>");
    out
}

/// Calls and takes the answer; on a non-200 the UPnP error description is handed out.
fn call(url: &str, service: &str, action: &str, args: &[(&str, &str)]) -> Result<String, String> {
    let response = http::soap(
        url,
        &format!("\"{service}#{action}\""),
        &envelope(service, action, args),
    )?;
    if response.status == 200 {
        Ok(response.body)
    } else {
        let detail = field_owned(&response.body, "errorDescription").unwrap_or_default();
        Err(if detail.is_empty() {
            tr!("cast.refused", action = action, status = response.status)
        } else {
            tr!(
                "cast.refused_detail",
                action = action,
                status = response.status,
                detail = detail
            )
        })
    }
}

/// Sets the URL to play (with DIDL-Lite metadata: some TVs refuse to play without it).
pub(super) fn set_uri(url: &str, media: &str, title: &str, mime: &str) -> Result<(), String> {
    let meta = didl(media, title, mime);
    call(
        url,
        AV,
        "SetAVTransportURI",
        &[
            ("InstanceID", "0"),
            ("CurrentURI", media),
            ("CurrentURIMetaData", &meta),
        ],
    )
    .map(drop)
}

pub(super) fn play(url: &str) -> Result<(), String> {
    call(url, AV, "Play", &[("InstanceID", "0"), ("Speed", "1")]).map(drop)
}

pub(super) fn pause(url: &str) -> Result<(), String> {
    call(url, AV, "Pause", &[("InstanceID", "0")]).map(drop)
}

pub(super) fn stop(url: &str) -> Result<(), String> {
    call(url, AV, "Stop", &[("InstanceID", "0")]).map(drop)
}

pub(super) fn seek(url: &str, seconds: f64) -> Result<(), String> {
    call(
        url,
        AV,
        "Seek",
        &[
            ("InstanceID", "0"),
            ("Unit", "REL_TIME"),
            ("Target", &clock(seconds)),
        ],
    )
    .map(drop)
}

/// (current position, duration) in seconds; 0 when the TV does not know.
pub(crate) fn position(url: &str) -> Result<(f64, f64), String> {
    let body = call(url, AV, "GetPositionInfo", &[("InstanceID", "0")])?;
    Ok(with_two_fields(
        &body,
        "RelTime",
        "TrackDuration",
        |rel, dur| {
            (
                rel.and_then(parse_clock).unwrap_or(0.0),
                dur.and_then(parse_clock).unwrap_or(0.0),
            )
        },
    ))
}

pub(super) fn transport(url: &str) -> Result<Transport, String> {
    let body = call(url, AV, "GetTransportInfo", &[("InstanceID", "0")])?;
    Ok(with_field(
        &body,
        "CurrentTransportState",
        |state| match state {
            Some("PLAYING") => Transport::Playing,
            Some("PAUSED_PLAYBACK") | Some("PAUSED_RECORDING") => Transport::Paused,
            Some("TRANSITIONING") => Transport::Loading,
            Some("NO_MEDIA_PRESENT") => Transport::NoMedia,
            _ => Transport::Stopped,
        },
    ))
}

/// The volume, 0 to 100.
pub(super) fn volume(url: &str) -> Result<u32, String> {
    let body = call(
        url,
        RC,
        "GetVolume",
        &[("InstanceID", "0"), ("Channel", "Master")],
    )?;
    Ok(with_field(&body, "CurrentVolume", |v| {
        v.and_then(|s| s.trim().parse().ok()).unwrap_or(0)
    }))
}

pub(super) fn set_volume(url: &str, volume: u32) -> Result<(), String> {
    let v = volume.min(100).to_string();
    call(
        url,
        RC,
        "SetVolume",
        &[
            ("InstanceID", "0"),
            ("Channel", "Master"),
            ("DesiredVolume", &v),
        ],
    )
    .map(drop)
}

/// DIDL-Lite metadata: one video item whose `res` carries the protocol information.
pub(crate) fn didl(media: &str, title: &str, mime: &str) -> String {
    format!(
        "<DIDL-Lite xmlns=\"urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" xmlns:upnp=\"urn:schemas-upnp-org:metadata-1-0/upnp/\">\
<item id=\"0\" parentID=\"-1\" restricted=\"1\"><dc:title>{}</dc:title><upnp:class>object.item.videoItem</upnp:class>\
<res protocolInfo=\"http-get:*:{mime}:*\">{}</res></item></DIDL-Lite>",
        escape(title),
        escape(media)
    )
}

/// Borrows the text of one element in a SOAP answer without heap allocation. Falls back to `<tag>...</` or `:tag>...</` for non-conforming TV XML.
fn with_field<R>(xml: &str, tag: &str, f: impl FnOnce(Option<&str>) -> R) -> R {
    if let Ok(doc) = Document::parse(xml) {
        let value = doc
            .descendants()
            .find(|n| n.tag_name().name() == tag)
            .map(|n| n.text().unwrap_or_default().trim());
        return f(value);
    }
    f(sloppy_field(xml, tag))
}

/// Convenience helper returning an owned `String` for error descriptions and tests.
fn field_owned(xml: &str, tag: &str) -> Option<String> {
    with_field(xml, tag, |v| v.map(str::to_owned))
}

/// Extracts two fields in a single XML parse without heap allocation.
fn with_two_fields<R>(
    xml: &str,
    tag_a: &str,
    tag_b: &str,
    f: impl FnOnce(Option<&str>, Option<&str>) -> R,
) -> R {
    if let Ok(doc) = Document::parse(xml) {
        let (mut a, mut b) = (None, None);
        for node in doc.descendants() {
            let name = node.tag_name().name();
            if a.is_none() && name == tag_a {
                a = Some(node.text().unwrap_or_default().trim());
                if b.is_some() {
                    break;
                }
            } else if b.is_none() && name == tag_b {
                b = Some(node.text().unwrap_or_default().trim());
                if a.is_some() {
                    break;
                }
            }
        }
        return f(a, b);
    }
    f(sloppy_field(xml, tag_a), sloppy_field(xml, tag_b))
}

fn sloppy_field<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    let bytes = xml.as_bytes();
    let tag_bytes = tag.as_bytes();
    let mut pos = 0usize;
    while let Some(rel) = xml[pos..].find(tag) {
        let at = pos + rel;
        let after = at + tag_bytes.len();
        if at > 0
            && (bytes[at - 1] == b'<' || bytes[at - 1] == b':')
            && bytes.get(after) == Some(&b'>')
        {
            let start = after + 1;
            let end = xml[start..].find("</")?;
            return Some(xml[start..start + end].trim());
        }
        pos = after;
    }
    None
}

/// Writes seconds as `H:MM:SS`.
pub(super) fn clock(seconds: f64) -> String {
    let s = seconds.max(0.0).round() as u64;
    format!("{}:{:02}:{:02}", s / 3600, s / 60 % 60, s % 60)
}

/// Turns `H:MM:SS` (with optional fractional seconds) into seconds; `NOT_IMPLEMENTED` and the like give `None`.
/// `f64` parsing also takes `NaN`, `inf` and negative numbers, so each part must be finite and not negative.
pub(super) fn parse_clock(text: &str) -> Option<f64> {
    let mut total = 0.0;
    let mut parts = 0;
    for part in text.trim().split(':') {
        let value = part.parse::<f64>().ok()?;
        if !value.is_finite() || value < 0.0 {
            return None;
        }
        total = total * 60.0 + value;
        parts += 1;
    }
    (parts >= 2 && total.is_finite()).then_some(total)
}

/// Single-pass XML escaper: returns `Cow::Borrowed` with zero allocations when no special character is present.
fn escape(s: &str) -> Cow<'_, str> {
    let bytes = s.as_bytes();
    let Some(first) = bytes
        .iter()
        .position(|&b| matches!(b, b'&' | b'<' | b'>' | b'"'))
    else {
        return Cow::Borrowed(s);
    };
    let mut out = String::with_capacity(s.len() + 16);
    out.push_str(&s[..first]);
    for c in s[first..].chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(c),
        }
    }
    Cow::Owned(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clock_format_and_parse() {
        assert_eq!(clock(3725.4), "1:02:05");
        assert_eq!(clock(-3.0), "0:00:00");
        assert_eq!(parse_clock("0:45:30"), Some(2730.0));
        assert_eq!(parse_clock("01:02:03.500"), Some(3723.5));
        assert_eq!(parse_clock("NOT_IMPLEMENTED"), None);
        assert_eq!(parse_clock("12"), None);
        // Numbers that are no time: they would become the cast position, the saved progress and the phone's resume point
        for odd in [
            "NaN:00:00",
            "0:inf:00",
            "-1:00:05",
            "0:-30:00",
            "1e308:00:00",
        ] {
            assert_eq!(parse_clock(odd), None, "{odd}");
        }
    }

    #[test]
    fn request_escapes_arguments_and_metadata() {
        let e = envelope(
            AV,
            "SetAVTransportURI",
            &[("CurrentURI", "http://a/b?x=1&y=2")],
        );
        assert!(e.contains(
            "<u:SetAVTransportURI xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\">"
        ));
        assert!(e.contains("<CurrentURI>http://a/b?x=1&amp;y=2</CurrentURI>"));
        let meta = didl(
            "http://a/i.m3u8?t=1&u=2",
            "片<1>",
            "application/vnd.apple.mpegurl",
        );
        assert!(meta.contains("<dc:title>片&lt;1&gt;</dc:title>"));
        assert!(meta.contains("http-get:*:application/vnd.apple.mpegurl:*"));
        // The metadata is escaped once more as an argument
        let e = envelope(AV, "SetAVTransportURI", &[("CurrentURIMetaData", &meta)]);
        assert!(e.contains("&lt;DIDL-Lite"));
    }

    #[test]
    fn reads_response_fields() {
        let body = r#"<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>
            <u:GetPositionInfoResponse xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">
            <Track>1</Track><TrackDuration>0:46:06</TrackDuration><RelTime>0:01:30</RelTime>
            </u:GetPositionInfoResponse></s:Body></s:Envelope>"#;
        assert_eq!(field_owned(body, "RelTime").as_deref(), Some("0:01:30"));
        assert_eq!(field_owned(body, "Nope"), None);
        // A non-conforming answer with an undeclared prefix
        let sloppy = "<s:Envelope><s:Body><u:GetTransportInfoResponse><CurrentTransportState>PLAYING</CurrentTransportState></u:GetTransportInfoResponse></s:Body></s:Envelope>";
        assert_eq!(
            field_owned(sloppy, "CurrentTransportState").as_deref(),
            Some("PLAYING")
        );
        assert_eq!(
            field_owned(
                "<a:Volume><n:CurrentVolume>12</n:CurrentVolume>",
                "CurrentVolume"
            )
            .as_deref(),
            Some("12")
        );
    }
}
