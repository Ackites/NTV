//! The episode handed to the player, downloads and casting ([`PlayMedia`]): the URL, the headers and the transfer settings.
//!
//! TSX's `playUrlOf` computes it from the episode (and the URL the playback source resolved itself or a web resolver produced) and hands it to Java as it is (Java's `com.ntv.player.Media` reads the same JSON).
//! The transfer settings are described in docs/transfer.md: a single file needing several connections or a renewable URL goes through the concurrent range transfer (`com.ntv.player.transfer`).

use std::collections::BTreeMap;

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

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
    /// External subtitles fetched with this episode's headers.
    #[serde(default)]
    pub subtitles: Vec<MediaSubtitle>,
}

/// One external subtitle.
#[derive(Debug, Clone, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaSubtitle {
    pub url: String,
    /// The display name; without one the player names it by language.
    #[serde(default)]
    pub name: Option<String>,
    /// The language (BCP 47).
    #[serde(default)]
    pub language: Option<String>,
    pub format: MediaSubtitleFormat,
}

/// The subtitle format (the same as ntv-native's `SubtitleFormat`): the player picks its parser by it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaSubtitleFormat {
    Srt,
    Ass,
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

impl PlayMedia {
    /// An HLS playlist (decided by the URL, the same as Java's `Media.isHls`).
    pub fn is_hls(&self) -> bool {
        contains_ascii_ignore_case(&self.url, b".m3u8")
    }

    /// A Blu-ray image (the URL or the file identity ending in .iso): the player parses the UDF inside itself and the TV cannot, so it cannot be cast.
    pub fn is_disc_image(&self) -> bool {
        ends_with_iso(&self.url) || ends_with_iso(&self.key)
    }

    /// A file in an SMB share (`smb://`): the player reads it itself and the TV cannot, so casting always relays it through the proxy.
    pub fn is_smb(&self) -> bool {
        ntv_smb::SmbAddress::is_smb(&self.url)
    }

    /// A DASH manifest (decided by the URL, the same as Java's `Media.isDash`).
    pub fn is_dash(&self) -> bool {
        contains_ascii_ignore_case(&self.url, b".mpd")
    }

    /// It uses the concurrent range transfer: a single file needing several connections or renewal (the same as Java's `Media.transfers`).
    pub fn transfers(&self) -> bool {
        !self.is_hls() && !self.is_dash() && (self.connections > 1 || self.renewable)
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
            ("srt", MediaSubtitleFormat::Srt),
            ("ass", MediaSubtitleFormat::Ass),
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
    }
}
