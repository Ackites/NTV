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

pub const MAX_SUBTITLES: usize = 200;

/// Subtitle parser format (shared by external subtitles and filename-based subtitle pairing).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SubtitleFormat {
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

impl SubtitleFormat {
    /// Canonical lowercase format identifier matching the serialized JSON representation.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Srt => "srt",
            Self::Ass => "ass",
            Self::Ssa => "ssa",
            Self::Vtt => "vtt",
            Self::Sup => "sup",
            Self::Sub => "sub",
            Self::Idx => "idx",
            Self::Smi => "smi",
            Self::Ttml => "ttml",
            Self::Lrc => "lrc",
        }
    }

    /// Standard MIME type for this subtitle format.
    pub const fn mime_type(self) -> &'static str {
        match self {
            Self::Auto => "text/plain",
            Self::Srt => "application/x-subrip",
            Self::Ass | Self::Ssa => "text/x-ssa",
            Self::Vtt => "text/vtt",
            Self::Sup => "application/pgs",
            Self::Sub => "text/x-microdvd",
            Self::Idx => "application/vobsub",
            Self::Smi => "application/x-sami",
            Self::Ttml => "application/ttml+xml",
            Self::Lrc => "text/x-lrc",
        }
    }

    /// Parses a format name, alias, or file extension (`auto`, `srt`/`subrip`, `ass`, `ssa`,
    /// `vtt`/`webvtt`, `sup`/`pgs`, `sub`/`microdvd`, `idx`/`vobsub`, `smi`/`sami`,
    /// `ttml`/`dfxp`, `lrc`).
    pub fn parse(text: &str) -> Option<Self> {
        match text
            .trim()
            .trim_start_matches('.')
            .to_ascii_lowercase()
            .as_str()
        {
            "auto" => Some(Self::Auto),
            "srt" | "subrip" => Some(Self::Srt),
            "ass" => Some(Self::Ass),
            "ssa" => Some(Self::Ssa),
            "vtt" | "webvtt" => Some(Self::Vtt),
            "sup" | "pgs" | "hdmv_pgs_subtitle" => Some(Self::Sup),
            "sub" | "microdvd" => Some(Self::Sub),
            "idx" | "vobsub" => Some(Self::Idx),
            "smi" | "sami" => Some(Self::Smi),
            "ttml" | "dfxp" => Some(Self::Ttml),
            "lrc" => Some(Self::Lrc),
            _ => None,
        }
    }

    /// Parses a strict file extension (no format aliases like `subrip`/`webvtt`), used for
    /// directory filename matching and extension stripping.
    pub(crate) fn from_extension(ext: &str) -> Option<Self> {
        let bytes = ext.as_bytes();
        let mut buf = [0u8; 8];
        if bytes.len() > buf.len() || !bytes.is_ascii() {
            return None;
        }
        for (dst, &b) in buf[..bytes.len()].iter_mut().zip(bytes) {
            *dst = b.to_ascii_lowercase();
        }
        match std::str::from_utf8(&buf[..bytes.len()]).ok()? {
            "srt" => Some(Self::Srt),
            "ass" => Some(Self::Ass),
            "ssa" => Some(Self::Ssa),
            "vtt" => Some(Self::Vtt),
            "sup" => Some(Self::Sup),
            "sub" => Some(Self::Sub),
            "idx" => Some(Self::Idx),
            "smi" | "sami" => Some(Self::Smi),
            "ttml" | "dfxp" => Some(Self::Ttml),
            "lrc" => Some(Self::Lrc),
            _ => None,
        }
    }

    pub(crate) fn of_url(url: &str) -> Option<Self> {
        let path = url.split(['?', '#']).next().unwrap_or_default();
        let after_host = path
            .split_once("://")
            .and_then(|(_, rest)| rest.split_once('/'))
            .map(|(_, p)| p)?;
        let (before, ext) = after_host.rsplit_once('.')?;
        // Reject dots in earlier path segments (e.g. `https://a.com/dir.srt/sub`) and bare dotfiles.
        (!ext.contains('/') && !before.is_empty() && !before.ends_with('/'))
            .then(|| Self::from_extension(ext))
            .flatten()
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

/// Extracts the lowercased URL path without query/fragment and without its final `.ext`,
/// returning `Some` only when the path ends with `.{expected}` (case-insensitive).
fn url_stem_for_ext(url: &str, expected: &str) -> Option<String> {
    let path = url.split(['?', '#']).next().unwrap_or_default();
    let (stem, ext) = path.rsplit_once('.')?;
    (!ext.contains('/') && ext.eq_ignore_ascii_case(expected)).then(|| stem.to_ascii_lowercase())
}

/// Deduplicates subtitles by URL (first wins), drops companion `.sub` binary payloads when a
/// matching VobSub `.idx` index with the same URL stem is present, and caps at [`MAX_SUBTITLES`].
pub(super) fn clean_subtitles(subtitles: Vec<Subtitle>) -> Vec<Subtitle> {
    let idx_stems: HashSet<String> = subtitles
        .iter()
        .filter(|s| s.format == SubtitleFormat::Idx)
        .filter_map(|s| url_stem_for_ext(&s.url, "idx"))
        .collect();
    let mut seen = HashSet::new();
    subtitles
        .into_iter()
        .filter(|s| {
            !(s.format == SubtitleFormat::Sub
                && url_stem_for_ext(&s.url, "sub").is_some_and(|stem| idx_stems.contains(&stem)))
        })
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
            { "url": "https://a.com/ep1.sup" },
            { "url": "https://a.com/ep1.sub" },
            { "url": "https://a.com/ep2.idx" },
            { "url": "https://a.com/ep1.smi" },
            { "url": "https://a.com/ep1.sami" },
            { "url": "https://a.com/ep1.ttml" },
            { "url": "https://a.com/ep1.dfxp" },
            { "url": "https://a.com/ep1.lrc" },
            { "url": "https://a.com/sub?id=4", "format": "pgs" },
            { "url": "https://a.com/sub?id=5", "format": "vobsub" },
        ]));
        let formats: Vec<_> = s.iter().map(|s| s.format).collect();
        assert_eq!(
            formats,
            [
                SubtitleFormat::Ass,
                SubtitleFormat::Srt,
                SubtitleFormat::Vtt,
                SubtitleFormat::Srt,
                SubtitleFormat::Ssa,
                SubtitleFormat::Sup,
                SubtitleFormat::Sub,
                SubtitleFormat::Idx,
                SubtitleFormat::Smi,
                SubtitleFormat::Smi,
                SubtitleFormat::Ttml,
                SubtitleFormat::Ttml,
                SubtitleFormat::Lrc,
                SubtitleFormat::Sup,
                SubtitleFormat::Idx,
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
    fn format_strings_and_mime_types_match_serialization() {
        for fmt in [
            SubtitleFormat::Srt,
            SubtitleFormat::Ass,
            SubtitleFormat::Ssa,
            SubtitleFormat::Vtt,
            SubtitleFormat::Sup,
            SubtitleFormat::Sub,
            SubtitleFormat::Idx,
            SubtitleFormat::Smi,
            SubtitleFormat::Ttml,
            SubtitleFormat::Lrc,
        ] {
            assert_eq!(serde_json::to_value(fmt).unwrap(), fmt.as_str());
            assert!(fmt.mime_type().contains('/'));
            assert_eq!(SubtitleFormat::parse(fmt.as_str()), Some(fmt));
            assert_eq!(SubtitleFormat::from_extension(fmt.as_str()), Some(fmt));
        }
        assert_eq!(SubtitleFormat::Srt.mime_type(), "application/x-subrip");
        assert_eq!(SubtitleFormat::Ass.mime_type(), "text/x-ssa");
        assert_eq!(SubtitleFormat::Ssa.mime_type(), "text/x-ssa");
        assert_eq!(SubtitleFormat::Vtt.mime_type(), "text/vtt");
        assert_eq!(SubtitleFormat::Sup.mime_type(), "application/pgs");
        assert_eq!(SubtitleFormat::Idx.mime_type(), "application/vobsub");
        assert_eq!(SubtitleFormat::Ttml.mime_type(), "application/ttml+xml");
        assert_eq!(SubtitleFormat::from_extension("subrip"), None);
        assert_eq!(SubtitleFormat::from_extension("webvtt"), None);
        assert_eq!(serde_json::to_value(SubtitleFormat::Auto).unwrap(), "auto");
        assert_eq!(SubtitleFormat::Auto.as_str(), "auto");
        assert_eq!(SubtitleFormat::Auto.mime_type(), "text/plain");
        assert_eq!(SubtitleFormat::parse("auto"), Some(SubtitleFormat::Auto));
        assert_eq!(SubtitleFormat::from_extension("auto"), None);
    }

    #[test]
    fn explicit_auto_format_accepts_extensionless_urls() {
        let s = list(json!([
            { "url": "https://subs.example/download/42?token=abc", "format": "auto", "lang": "en" },
            { "url": "https://subs.example/download/43" },
        ]));
        assert_eq!(s.len(), 1);
        assert_eq!(s[0].format, SubtitleFormat::Auto);
        assert_eq!(s[0].language.as_deref(), Some("en"));
    }

    #[test]
    fn idx_sub_pair_deduplicates_to_idx_while_standalone_sub_stays() {
        let s = list(json!([
            { "url": "https://a.com/movie.chs.sub?token=1" },
            { "url": "https://a.com/movie.chs.IDX?token=2", "lang": "zh-Hans" },
            { "url": "https://a.com/movie.eng.sub", "lang": "en" },
            { "url": "smb://nas/movies/film.idx" },
            { "url": "smb://nas/movies/film.sub" },
        ]));
        let urls: Vec<_> = s.iter().map(|sub| (sub.url.as_str(), sub.format)).collect();
        assert_eq!(
            urls,
            [
                ("https://a.com/movie.chs.IDX?token=2", SubtitleFormat::Idx),
                ("https://a.com/movie.eng.sub", SubtitleFormat::Sub),
                ("smb://nas/movies/film.idx", SubtitleFormat::Idx),
            ]
        );
    }

    #[test]
    fn only_the_bad_entry_is_dropped() {
        let s = list(json!([
            { "url": "ftp://a.com/1.srt" },
            { "url": "https://a.com/1.txt" },
            { "url": "https://a.com/dir.srt/sub" },
            { "url": "https://a.com/.srt" },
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
        let many: Vec<_> = (0..(MAX_SUBTITLES + 10))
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
