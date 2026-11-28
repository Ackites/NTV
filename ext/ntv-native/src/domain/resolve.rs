
use std::collections::BTreeMap;

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

use super::source::clean_headers;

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
        Some(self)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn 整理解析结果() {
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
        assert_eq!(ok.connections, None);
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
