//! A resolved playback URL: those a playback source resolves itself (`source.resolve`) and those a web resolver resolves (`resolver.resolve`) are both this, ready for the player.

use std::collections::BTreeMap;

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

use super::source::clean_headers;
use super::subtitle::{Subtitle, clean_subtitles};

/// A resolved playback URL.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Resolved {
    /// The media URL (http / https).
    pub url: String,
    /// The request headers to play with (Referer, User-Agent, Cookie and so on).
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    /// How many connections to fetch ranges over at once (1 to 8, see an episode's `connections`); the episode's own when omitted.
    #[serde(default, deserialize_with = "super::media::lenient::connections")]
    pub connections: Option<u32>,
    /// When the URL expires (a millisecond timestamp, such as a signed direct link's `Expires` × 1000): the host resolves a new one a minute before that so playback does not stall;
    /// when omitted a new one is only resolved after it really expired (401 / 403 / 410).
    #[serde(default, deserialize_with = "super::media::lenient::timestamp")]
    pub expires_at: Option<f64>,
    /// External subtitles (see [`Subtitle`]): when given they replace the episode's (a signed URL usually rotates together with the video); the episode's own when omitted.
    #[serde(default, deserialize_with = "super::media::lenient::list")]
    pub subtitles: Vec<Subtitle>,
}

impl Resolved {
    /// Normalizes the result a plugin returned; `None` when the URL is not http(s).
    pub fn normalize(mut self) -> Option<Self> {
        self.url = self.url.trim().to_owned();
        let lower = self.url.to_ascii_lowercase();
        if !(lower.starts_with("http://") || lower.starts_with("https://")) {
            return None;
        }
        self.headers = clean_headers(self.headers);
        self.subtitles = clean_subtitles(self.subtitles);
        Some(self)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn normalizes_resolved_result() {
        let r = |v| {
            serde_json::from_value::<Resolved>(v)
                .ok()
                .and_then(Resolved::normalize)
        };
        let ok = r(
            json!({ "url": " https://a.com/1.m3u8 ", "headers": { "Referer": "https://a.com/" } }),
        )
        .unwrap();
        assert_eq!(ok.url, "https://a.com/1.m3u8");
        assert_eq!(ok.headers["Referer"], "https://a.com/");
        assert_eq!((ok.connections, ok.expires_at), (None, None));
        assert!(ok.subtitles.is_empty());
        let s = r(json!({ "url": "https://a.com/1.mkv", "subtitles": [{ "url": "https://a.com/1.ass" }, { "url": "x" }] }))
            .unwrap();
        assert_eq!(s.subtitles.len(), 1);
        let e =
            r(json!({ "url": "https://a.com/1.mkv", "expiresAt": 1_800_000_000_000_i64 })).unwrap();
        assert_eq!(e.expires_at, Some(1_800_000_000_000.0));
        // A badly written one counts as not written
        assert_eq!(
            r(json!({ "url": "https://a.com/1.mkv", "expiresAt": "明天" }))
                .unwrap()
                .expires_at,
            None
        );
        assert_eq!(
            r(json!({ "url": "https://a.com/1.mkv", "expiresAt": -1 }))
                .unwrap()
                .expires_at,
            None
        );
        assert_eq!(
            r(json!({ "url": "https://a.com/1.mkv", "connections": 4 }))
                .unwrap()
                .connections,
            Some(4)
        );
        assert!(r(json!({ "url": "javascript:alert(1)" })).is_none());
        assert!(r(json!({ "headers": {} })).is_none());
    }
}
