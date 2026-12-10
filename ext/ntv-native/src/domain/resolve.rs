//! A resolved playback URL: those a playback source resolves itself (`source.resolve`) and
//! those a web resolver resolves (`resolver.resolve`) both normalize into this type for the player.

use std::collections::BTreeMap;

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

use super::{
    media::lenient,
    source::clean_headers,
    subtitle::{Subtitle, clean_subtitles},
};

/// A resolved playback URL ready for the player.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Resolved {
    /// Directly playable media URL (`http` / `https`).
    pub url: String,
    /// Request headers for playback (`Referer`, `User-Agent`, `Cookie`, etc.).
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    /// Concurrent range-fetch connections (1 to `MAX_CONNECTIONS`); inherits the episode's when omitted.
    #[serde(default, deserialize_with = "lenient::connections")]
    pub connections: Option<u32>,
    /// Expiry millisecond timestamp (e.g. signed URL `Expires * 1000`): the host re-resolves a
    /// minute early so playback does not stall; when omitted it re-resolves only on 401/403/410.
    #[serde(default, deserialize_with = "lenient::timestamp")]
    pub expires_at: Option<f64>,
    /// External subtitles: when present they replace the episode's (signed subtitle URLs usually
    /// rotate alongside the video); omitted keeps the episode's own subtitles.
    #[serde(default, deserialize_with = "lenient::list")]
    pub subtitles: Vec<Subtitle>,
}

impl Resolved {
    /// Normalizes the URL (must be http/https), headers, and subtitles.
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
        assert_eq!(
            r(json!({ "url": "https://a.com/1.mkv", "expiresAt": 1_800_000_000_000_i64 }))
                .unwrap()
                .expires_at,
            Some(1_800_000_000_000.0)
        );
        for bad in [json!("明天"), json!(-1)] {
            assert_eq!(
                r(json!({ "url": "https://a.com/1.mkv", "expiresAt": bad }))
                    .unwrap()
                    .expires_at,
                None
            );
        }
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
