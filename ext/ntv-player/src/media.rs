//! The episode handed to the player, downloads and casting ([`PlayMedia`]): the URL, the headers and the transfer settings.
//!
//! TSX's `playUrlOf` computes it from the episode (and the URL the playback source resolved itself or a web resolver produced) and hands it to Java as it is (Java's `com.ntv.player.Media` reads the same JSON).
//! The transfer settings are described in docs/transfer.md: a single file needing several connections or a renewable URL goes through the concurrent range transfer (`com.ntv.player.transfer`).

use std::collections::BTreeMap;

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

/// Transport pipeline hint for resolving extensionless or direct-protocol streams.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StreamHint {
    /// Infer transport from URL scheme/extension or lightweight HTTP probing on extensionless URLs.
    #[default]
    Auto,
    /// HLS playlist served through the local media proxy.
    Hls,
    /// DASH manifest served through the local media proxy.
    Dash,
    /// Single-file progressive stream served through `StreamBridge`.
    Progressive,
    /// Direct pass-through to `libmpv` (e.g., `rtmp://`, `rtsp://`, `ftp://`).
    Direct,
}

/// One episode's playback URL and transfer settings.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayMedia {
    /// The media URL (already resolved).
    pub url: String,
    /// The headers (Referer, User-Agent, Cookie and so on), sent with every request.
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    /// The file's stable identity: a signed direct link differs every time while the identity stays.
    #[serde(default)]
    pub key: String,
    /// How many connections fetch ranges at once (single files only).
    #[serde(default = "one")]
    pub connections: u32,
    /// Whether the URL can be resolved again after expiry.
    #[serde(default)]
    pub renewable: bool,
    /// When the URL expires (a millisecond timestamp); null when unknown.
    #[serde(default)]
    pub expires_at: Option<f64>,
    /// External subtitles fetched with this episode's headers (unless isolated).
    #[serde(default)]
    pub subtitles: Vec<MediaSubtitle>,
    /// Optional transport pipeline hint (`"auto"` by default).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream_hint: Option<StreamHint>,
    /// Marks this stream as a live broadcast (disables seek/VOD controls and watch-progress history).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live: Option<bool>,
    /// Optional HTTP response header overrides applied by `LocalMediaProxy` (e.g., Stremio `proxyHeaders.response`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_headers: Option<BTreeMap<String, String>>,
}

/// One external subtitle.
#[derive(Debug, Clone, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaSubtitle {
    pub url: String,
    /// The display name; without one the player names it by language.
    #[serde(default)]
    pub name: Option<String>,
    /// The language (BCP 47 or ISO 639-2).
    #[serde(default)]
    pub language: Option<String>,
    /// Subtitle parser format (`"auto"` sniffs after optional gzip decompression).
    #[serde(default)]
    pub format: MediaSubtitleFormat,
    /// Optional subtitle-specific HTTP request headers (never merged with the video's headers).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headers: Option<BTreeMap<String, String>>,
    /// When true, never inherit the video's request headers (Cookie/Authorization/Referer/etc.).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isolate_headers: Option<bool>,
}

/// The subtitle format (superset of ntv-native's `SubtitleFormat`): the player picks its parser by it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaSubtitleFormat {
    #[default]
    Auto,
    Srt,
    Ass,
    Ssa,
    Vtt,
    Sup,
    Sub,
    Idx,
    Smi,
    Ttml,
    Lrc,
}

fn one() -> u32 {
    1
}

/// Schemes passed directly to `libmpv` rather than bridged through HTTP/Media3 `StreamBridge`.
const DIRECT_PROTOCOL_SCHEMES: &[&str] = &[
    "rtmp://", "rtmps://", "rtsp://", "rtsps://", "ftp://", "ftps://",
];

/// Whether `url` uses a non-HTTP direct streaming protocol handled natively by `libmpv` / FFmpeg.
pub(crate) fn is_direct_protocol_url(url: &str) -> bool {
    let trimmed = url.trim_start();
    DIRECT_PROTOCOL_SCHEMES.iter().any(|scheme| {
        trimmed.len() >= scheme.len() && trimmed[..scheme.len()].eq_ignore_ascii_case(scheme)
    })
}

/// Sniffs transport (`hls`, `dash`, `direct`, or `progressive`) from URL, HTTP `Content-Type`, and leading bytes (up to 512 bytes).
#[allow(dead_code)]
pub(crate) fn sniff_stream_transport(
    url: &str,
    content_type: Option<&str>,
    head: &[u8],
) -> StreamHint {
    if is_direct_protocol_url(url) {
        return StreamHint::Direct;
    }
    if let Some(ct) = content_type {
        let mime = ct
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if mime.contains("mpegurl") {
            return StreamHint::Hls;
        }
        if mime.contains("dash+xml") {
            return StreamHint::Dash;
        }
    }
    if contains_ascii_ignore_case(url, b".m3u8") {
        return StreamHint::Hls;
    }
    if contains_ascii_ignore_case(url, b".mpd") {
        return StreamHint::Dash;
    }
    let sample = &head[..head.len().min(512)];
    let sample = sample.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(sample);
    if let Ok(text) = std::str::from_utf8(sample) {
        let trimmed = text.trim_start();
        if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("#EXTM3U") {
            return StreamHint::Hls;
        }
        if contains_ascii_ignore_case(trimmed, b"<MPD") {
            return StreamHint::Dash;
        }
    }
    StreamHint::Progressive
}

impl PlayMedia {
    /// Whether this stream should bypass `StreamBridge` and pass directly to `libmpv`.
    pub fn is_direct_protocol(&self) -> bool {
        self.stream_hint == Some(StreamHint::Direct) || is_direct_protocol_url(&self.url)
    }

    /// Whether this stream is explicitly flagged as a live broadcast.
    pub fn is_live(&self) -> bool {
        self.live == Some(true)
    }

    /// An HLS playlist (honors `stream_hint`, falling back to URL matching like Java's `Media.isHls`).
    pub fn is_hls(&self) -> bool {
        match self.stream_hint {
            Some(StreamHint::Hls) => true,
            Some(StreamHint::Dash | StreamHint::Progressive | StreamHint::Direct) => false,
            None | Some(StreamHint::Auto) => contains_ascii_ignore_case(&self.url, b".m3u8"),
        }
    }

    /// A Blu-ray image (the URL or the file identity ending in .iso): the player parses the UDF inside itself and the TV cannot, so it cannot be cast.
    pub fn is_disc_image(&self) -> bool {
        ends_with_iso(&self.url) || ends_with_iso(&self.key)
    }

    /// A file in an SMB share (`smb://`): the player reads it itself and the TV cannot, so casting always relays it through the proxy.
    pub fn is_smb(&self) -> bool {
        ntv_smb::SmbAddress::is_smb(&self.url)
    }

    /// A DASH manifest (honors `stream_hint`, falling back to URL matching like Java's `Media.isDash`).
    pub fn is_dash(&self) -> bool {
        match self.stream_hint {
            Some(StreamHint::Dash) => true,
            Some(StreamHint::Hls | StreamHint::Progressive | StreamHint::Direct) => false,
            None | Some(StreamHint::Auto) => contains_ascii_ignore_case(&self.url, b".mpd"),
        }
    }

    /// It uses the concurrent range transfer: a single non-live file needing several connections or renewal (the same as Java's `Media.transfers`).
    pub fn transfers(&self) -> bool {
        !self.is_hls()
            && !self.is_dash()
            && !self.is_direct_protocol()
            && !self.is_live()
            && (self.connections > 1 || self.renewable)
    }
}

fn contains_ascii_ignore_case(haystack: &str, needle: &[u8]) -> bool {
    haystack
        .as_bytes()
        .windows(needle.len())
        .any(|w| w.eq_ignore_ascii_case(needle))
}

fn ends_with_iso(s: &str) -> bool {
    let path = s.split(['?', '#']).next().unwrap_or(s);
    path.len() >= 4 && path.as_bytes()[path.len() - 4..].eq_ignore_ascii_case(b".iso")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_to_one_connection_without_renewal() {
        let m: PlayMedia = serde_json::from_str(r#"{"url":"https://a.com/x.mkv"}"#).unwrap();
        assert_eq!((m.connections, m.renewable, m.key.as_str()), (1, false, ""));
        assert!(m.subtitles.is_empty());
        assert!(!m.transfers());
        let m: PlayMedia =
            serde_json::from_str(r#"{"url":"https://a.com/x","connections":4,"key":"fid"}"#)
                .unwrap();
        assert!(m.transfers());
        let m: PlayMedia =
            serde_json::from_str(r#"{"url":"https://a.com/x.m3u8?t=1","connections":4}"#).unwrap();
        assert!(m.is_hls() && !m.transfers());
        let m: PlayMedia =
            serde_json::from_str(r#"{"url":"https://a.com/v/manifest.mpd","renewable":true}"#)
                .unwrap();
        assert!(m.is_dash() && !m.transfers());
        let m: PlayMedia = serde_json::from_str(
            r#"{"url":"https://a.com/x?sign=1","key":"https://a.com/片.ISO"}"#,
        )
        .unwrap();
        assert!(m.is_disc_image());
        let m: PlayMedia = serde_json::from_str(r#"{"url":"SMB://nas/影视/a.mkv"}"#).unwrap();
        assert!(m.is_smb() && !m.is_hls());
    }

    #[test]
    fn subtitle_formats_round_trip() {
        for (raw, expected) in [
            ("auto", MediaSubtitleFormat::Auto),
            ("srt", MediaSubtitleFormat::Srt),
            ("ass", MediaSubtitleFormat::Ass),
            ("ssa", MediaSubtitleFormat::Ssa),
            ("vtt", MediaSubtitleFormat::Vtt),
            ("sup", MediaSubtitleFormat::Sup),
            ("sub", MediaSubtitleFormat::Sub),
            ("idx", MediaSubtitleFormat::Idx),
            ("smi", MediaSubtitleFormat::Smi),
            ("ttml", MediaSubtitleFormat::Ttml),
            ("lrc", MediaSubtitleFormat::Lrc),
        ] {
            let json = format!(r#"{{"url":"https://a.com/1.{raw}","format":"{raw}"}}"#);
            let sub: MediaSubtitle = serde_json::from_str(&json).unwrap();
            assert_eq!(sub.format, expected);
            assert_eq!(serde_json::to_value(sub.format).unwrap(), raw);
        }
        // Missing format defaults to Auto; isolated headers round-trip cleanly.
        let sub: MediaSubtitle = serde_json::from_str(
            r#"{"url":"https://subs.example/1","headers":{"X-Api":"k"},"isolateHeaders":true}"#,
        )
        .unwrap();
        assert_eq!(sub.format, MediaSubtitleFormat::Auto);
        assert_eq!(sub.isolate_headers, Some(true));
        assert_eq!(
            sub.headers
                .as_ref()
                .and_then(|h| h.get("X-Api"))
                .map(String::as_str),
            Some("k")
        );
    }

    #[test]
    fn stream_hints_direct_protocols_and_live_flags() {
        for url in [
            "rtmp://live.example/app/key",
            "rtmps://live.example/app/key",
            "rtsp://cam.example:554/stream",
            "rtsps://cam.example/stream",
            "ftp://files.example/movie.mkv",
            "ftps://files.example/movie.mkv",
        ] {
            let m: PlayMedia = serde_json::from_value(serde_json::json!({
                "url": url,
                "connections": 4,
            }))
            .unwrap();
            assert!(m.is_direct_protocol(), "expected direct protocol for {url}");
            assert!(!m.transfers());
        }

        let explicit_hls: PlayMedia = serde_json::from_str(
            r#"{"url":"https://tv.example/channel/1","streamHint":"hls","live":true,"connections":4}"#,
        )
        .unwrap();
        assert!(explicit_hls.is_hls());
        assert!(!explicit_hls.is_dash());
        assert!(explicit_hls.is_live());
        assert!(!explicit_hls.transfers());

        let explicit_prog: PlayMedia = serde_json::from_str(
            r#"{"url":"https://cdn.example/not-really.m3u8","streamHint":"progressive","connections":4}"#,
        )
        .unwrap();
        assert!(!explicit_prog.is_hls());
        assert!(explicit_prog.transfers());

        let explicit_dash: PlayMedia = serde_json::from_str(
            r#"{"url":"https://tv.example/dash","streamHint":"dash","responseHeaders":{"Content-Type":"application/dash+xml"}}"#,
        )
        .unwrap();
        assert!(explicit_dash.is_dash());
        assert!(!explicit_dash.is_hls());
        assert_eq!(
            explicit_dash
                .response_headers
                .as_ref()
                .and_then(|h| h.get("Content-Type"))
                .map(String::as_str),
            Some("application/dash+xml")
        );
    }

    #[test]
    fn sniffs_extensionless_http_transport_from_headers_and_body() {
        assert_eq!(
            sniff_stream_transport(
                "https://tv.example/ch1",
                Some("application/vnd.apple.mpegurl; charset=utf-8"),
                b"",
            ),
            StreamHint::Hls
        );
        assert_eq!(
            sniff_stream_transport("https://tv.example/ch1", Some("application/x-mpegURL"), b"",),
            StreamHint::Hls
        );
        assert_eq!(
            sniff_stream_transport("https://tv.example/ch2", Some("application/dash+xml"), b"",),
            StreamHint::Dash
        );
        assert_eq!(
            sniff_stream_transport(
                "https://tv.example/ch3",
                Some("text/plain"),
                b"\xEF\xBB\xBF#EXTM3U\n#EXT-X-VERSION:3\n",
            ),
            StreamHint::Hls
        );
        assert_eq!(
            sniff_stream_transport(
                "https://tv.example/ch4",
                Some("application/octet-stream"),
                b"<?xml version=\"1.0\"?>\n<MPD xmlns=\"urn:mpeg:dash:schema:mpd:2011\">",
            ),
            StreamHint::Dash
        );
        assert_eq!(
            sniff_stream_transport(
                "https://cdn.example/video/123",
                Some("video/mp4"),
                b"\x00\x00\x00\x20ftypisom",
            ),
            StreamHint::Progressive
        );
        assert_eq!(
            sniff_stream_transport("rtsp://live.example/stream", None, b""),
            StreamHint::Direct
        );
    }
}
