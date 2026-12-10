//! External subtitles attached to episodes ([`super::Episode`]) and resolved URLs ([`super::Resolved`]).
//!
//! A plugin writes `subtitles: [{ url, name?, language?, format? }]`: URLs may only be `http(s)`
//! or `smb` (sidecar subtitles in an SMB share). When `format` is omitted it is inferred from the
//! URL path extension; entries with an unrecognized format are dropped individually because the
//! player cannot parse them. Subtitles are fetched with the episode's request headers so site
//! `Referer`/`Cookie` headers still apply.

use std::collections::HashSet;

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

use super::media::{clean, lenient};
use crate::i18n::tr;

pub const MAX_SUBTITLES: usize = 20;

/// Subtitle parser format (shared by external subtitles and filename-based subtitle pairing).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SubtitleFormat {
    Srt,
    Ass,
    Vtt,
}

impl SubtitleFormat {
    /// Parses a format or file extension (`srt`, `subrip`, `ass`, `ssa`, `vtt`, `webvtt`).
    pub(super) fn parse(text: &str) -> Option<Self> {
        match text
            .trim()
            .trim_start_matches('.')
            .to_ascii_lowercase()
            .as_str()
        {
            "srt" | "subrip" => Some(Self::Srt),
            "ass" | "ssa" => Some(Self::Ass),
            "vtt" | "webvtt" => Some(Self::Vtt),
            _ => None,
        }
    }

    /// Parses a strict file extension (no `subrip`/`webvtt` aliases), used for filename matching.
    pub(super) fn from_extension(ext: &str) -> Option<Self> {
        if ext.eq_ignore_ascii_case("srt") {
            Some(Self::Srt)
        } else if ext.eq_ignore_ascii_case("ass") || ext.eq_ignore_ascii_case("ssa") {
            Some(Self::Ass)
        } else if ext.eq_ignore_ascii_case("vtt") {
            Some(Self::Vtt)
        } else {
            None
        }
    }

    fn of_url(url: &str) -> Option<Self> {
        let path = url.split(['?', '#']).next().unwrap_or_default();
        let ext = path.rsplit_once('.')?.1;
        // Reject dots in earlier path segments (e.g. `https://a.com/dir.srt/sub`).
        (!ext.contains('/')).then(|| Self::parse(ext)).flatten()
    }
}

/// One normalized external subtitle.
#[derive(Debug, Clone, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(try_from = "RawSubtitle")]
pub struct Subtitle {
    pub url: String,
    pub name: Option<String>,
    pub language: Option<String>,
    pub format: SubtitleFormat,
}

#[derive(Deserialize)]
struct RawSubtitle {
    #[serde(deserialize_with = "lenient::string")]
    url: String,
    #[serde(default, deserialize_with = "lenient::opt_string")]
    name: Option<String>,
    #[serde(default, alias = "lang", deserialize_with = "lenient::opt_string")]
    language: Option<String>,
    #[serde(default, deserialize_with = "lenient::opt_string")]
    format: Option<String>,
}

impl TryFrom<RawSubtitle> for Subtitle {
    type Error = String;

    fn try_from(raw: RawSubtitle) -> Result<Self, Self::Error> {
        let url = raw.url.trim().to_owned();
        let lower = url.to_ascii_lowercase();
        if !super::source::is_fetchable(&lower) {
            return Err(tr!("subtitles.url", url = url));
        }
        // Explicit format wins (signed URLs may lack an extension); unrecognized values fall back to extension.
        let format = raw
            .format
            .as_deref()
            .and_then(SubtitleFormat::parse)
            .or_else(|| SubtitleFormat::of_url(&lower))
            .ok_or_else(|| tr!("subtitles.format", url = url))?;
        Ok(Self {
            url,
            name: clean(raw.name),
            language: clean(raw.language),
            format,
        })
    }
}

/// Deduplicates subtitles by URL (first wins), capped at [`MAX_SUBTITLES`].
pub(super) fn clean_subtitles(subtitles: Vec<Subtitle>) -> Vec<Subtitle> {
    let mut seen = HashSet::new();
    subtitles
        .into_iter()
        .filter(|s| seen.insert(s.url.clone()))
        .take(MAX_SUBTITLES)
        .collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn list(v: serde_json::Value) -> Vec<Subtitle> {
        #[derive(Deserialize)]
        struct Holder {
            #[serde(deserialize_with = "lenient::list")]
            subtitles: Vec<Subtitle>,
        }
        clean_subtitles(
            serde_json::from_value::<Holder>(json!({ "subtitles": v }))
                .unwrap()
                .subtitles,
        )
    }

    #[test]
    fn format_from_extension_unless_given() {
        let s = list(json!([
            { "url": " https://a.com/ep1.chs.ASS?sign=1 ", "name": " 简体 ", "lang": "zh-Hans" },
            { "url": "https://a.com/ep1.srt" },
            { "url": "https://a.com/ep1.vtt#t" },
            { "url": "https://a.com/sub?id=3", "format": "SubRip" },
            { "url": "https://a.com/ep1.ssa", "format": "未知" },
        ]));
        let formats: Vec<_> = s.iter().map(|s| s.format).collect();
        assert_eq!(
            formats,
            [
                SubtitleFormat::Ass,
                SubtitleFormat::Srt,
                SubtitleFormat::Vtt,
                SubtitleFormat::Srt,
                SubtitleFormat::Ass,
            ]
        );
        assert_eq!(
            (
                s[0].url.as_str(),
                s[0].name.as_deref(),
                s[0].language.as_deref()
            ),
            (
                "https://a.com/ep1.chs.ASS?sign=1",
                Some("简体"),
                Some("zh-Hans")
            )
        );
        assert_eq!((s[1].name.as_ref(), s[1].language.as_ref()), (None, None));
    }

    #[test]
    fn only_the_bad_entry_is_dropped() {
        let s = list(json!([
            { "url": "ftp://a.com/1.srt" },
            { "url": "https://a.com/1.sub" },
            { "url": "https://a.com/dir.srt/sub" },
            { "name": "没有地址" },
            "https://a.com/2.srt",
            { "url": "https://a.com/3.srt", "name": 3 },
            { "url": "smb://nas/影视/片.chs.srt" },
        ]));
        assert_eq!(s.len(), 2);
        assert_eq!(s[0].name.as_deref(), Some("3"));
        assert_eq!(
            (s[1].url.as_str(), s[1].format),
            ("smb://nas/影视/片.chs.srt", SubtitleFormat::Srt)
        );
        assert!(list(json!("https://a.com/1.srt")).is_empty());
    }

    #[test]
    fn dedupes_by_url_and_caps() {
        let many: Vec<_> = (0..30)
            .map(|i| json!({ "url": format!("https://a.com/{i}.srt") }))
            .collect();
        assert_eq!(list(json!(many)).len(), MAX_SUBTITLES);
        let dup = list(json!([
            { "url": "https://a.com/1.srt", "name": "先" },
            { "url": "https://a.com/1.srt", "name": "后" },
        ]));
        assert_eq!(dup.len(), 1);
        assert_eq!(dup[0].name.as_deref(), Some("先"));
    }
}
