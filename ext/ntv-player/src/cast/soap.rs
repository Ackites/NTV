//! UPnP SOAP control: AVTransport (setting the URL, play, pause, stop, seek, progress and state) and RenderingControl (volume).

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
pub(super) fn envelope(service: &str, action: &str, args: &[(&str, &str)]) -> String {
    let mut body = String::new();
    for (name, value) in args {
        body.push_str(&format!("<{name}>{}</{name}>", escape(value)));
    }
    format!(
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>\
<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\">\
<s:Body><u:{action} xmlns:u=\"{service}\">{body}</u:{action}></s:Body></s:Envelope>"
    )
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
        let detail = field(&response.body, "errorDescription").unwrap_or_default();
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
pub(super) fn position(url: &str) -> Result<(f64, f64), String> {
    let body = call(url, AV, "GetPositionInfo", &[("InstanceID", "0")])?;
    let seconds = |tag| {
        field(&body, tag)
            .as_deref()
            .and_then(parse_clock)
            .unwrap_or(0.0)
    };
    Ok((seconds("RelTime"), seconds("TrackDuration")))
}

pub(super) fn transport(url: &str) -> Result<Transport, String> {
    let body = call(url, AV, "GetTransportInfo", &[("InstanceID", "0")])?;
    Ok(match field(&body, "CurrentTransportState").as_deref() {
        Some("PLAYING") => Transport::Playing,
        Some("PAUSED_PLAYBACK") | Some("PAUSED_RECORDING") => Transport::Paused,
        Some("TRANSITIONING") => Transport::Loading,
        Some("NO_MEDIA_PRESENT") => Transport::NoMedia,
        _ => Transport::Stopped,
    })
}

/// The volume, 0 to 100.
pub(super) fn volume(url: &str) -> Result<u32, String> {
    let body = call(
        url,
        RC,
        "GetVolume",
        &[("InstanceID", "0"), ("Channel", "Master")],
    )?;
    Ok(field(&body, "CurrentVolume")
        .and_then(|v| v.trim().parse().ok())
        .unwrap_or(0))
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
pub(super) fn didl(media: &str, title: &str, mime: &str) -> String {
    format!(
        "<DIDL-Lite xmlns=\"urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" xmlns:upnp=\"urn:schemas-upnp-org:metadata-1-0/upnp/\">\
<item id=\"0\" parentID=\"-1\" restricted=\"1\"><dc:title>{}</dc:title><upnp:class>object.item.videoItem</upnp:class>\
<res protocolInfo=\"http-get:*:{mime}:*\">{}</res></item></DIDL-Lite>",
        escape(title),
        escape(media)
    )
}

/// The text of one element in an answer (whatever the namespace). Some TVs answer with non-conforming XML (an undeclared prefix and the like), so when it does not parse the text is searched for `<tag>...</` or `:tag>...</`.
fn field(xml: &str, tag: &str) -> Option<String> {
    if let Ok(doc) = Document::parse(xml) {
        let node = doc.descendants().find(|n| n.tag_name().name() == tag)?;
        return Some(node.text().unwrap_or_default().trim().to_owned());
    }
    let start = [format!("<{tag}>"), format!(":{tag}>")]
        .iter()
        .find_map(|open| xml.find(open.as_str()).map(|i| i + open.len()))?;
    let end = xml[start..].find("</")?;
    Some(xml[start..start + end].trim().to_owned())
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

fn escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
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
        assert_eq!(field(body, "RelTime").as_deref(), Some("0:01:30"));
        assert_eq!(field(body, "Nope"), None);
        // A non-conforming answer with an undeclared prefix
        let sloppy = "<s:Envelope><s:Body><u:GetTransportInfoResponse><CurrentTransportState>PLAYING</CurrentTransportState></u:GetTransportInfoResponse></s:Body></s:Envelope>";
        assert_eq!(
            field(sloppy, "CurrentTransportState").as_deref(),
            Some("PLAYING")
        );
        assert_eq!(
            field(
                "<a:Volume><n:CurrentVolume>12</n:CurrentVolume>",
                "CurrentVolume"
            )
            .as_deref(),
            Some("12")
        );
    }
}
