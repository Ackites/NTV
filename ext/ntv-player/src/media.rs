//! The episode handed to the player, downloads and casting ([`PlayMedia`]): the URL, the headers and the transfer settings.
//!
//! The transfer settings are described in docs_zh/transfer.md: a single file needing several connections or a renewable URL goes through the concurrent range transfer (`com.ntv.player.transfer`).

use std::collections::BTreeMap;

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

/// One episode's playback URL and transfer settings.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayMedia {
    pub url: String,
    /// The headers (Referer, User-Agent, Cookie and so on), sent with every request.
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    /// The file's stable identity: a signed direct link differs every time while the identity stays (the plugin's `key`, or the episode URL when not written).
    /// The download cache of a single file is keyed by it and renewal recognizes the same file by it.
    #[serde(default)]
    pub key: String,
    /// How many connections fetch ranges at once (single files only).
    #[serde(default = "one")]
    pub connections: u32,
    #[serde(default)]
    pub renewable: bool,
}

fn one() -> u32 {
    1
}

impl PlayMedia {
    /// An HLS playlist (decided by the URL, the same as Java's `Media.isHls`).
    pub fn is_hls(&self) -> bool {
        self.url.to_ascii_lowercase().contains(".m3u8")
    }

    pub fn transfers(&self) -> bool {
        !self.is_hls() && (self.connections > 1 || self.renewable)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 缺省为一条连接_不续期() {
        let m: PlayMedia = serde_json::from_str(r#"{"url":"https://a.com/x.mkv"}"#).unwrap();
        assert_eq!((m.connections, m.renewable, m.key.as_str()), (1, false, ""));
        assert!(!m.transfers());
        let m: PlayMedia =
            serde_json::from_str(r#"{"url":"https://a.com/x","connections":4,"key":"fid"}"#)
                .unwrap();
        assert!(m.transfers());
        let m: PlayMedia =
            serde_json::from_str(r#"{"url":"https://a.com/x.m3u8?t=1","connections":4}"#).unwrap();
        assert!(m.is_hls() && !m.transfers());
    }
}
