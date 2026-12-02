//! External subtitles: the subtitle files an episode ([`Episode`](super::Episode)) or a resolved URL ([`Resolved`](super::Resolved)) carries,
//! such as a fansub group's srt / ass or a subtitle file in a cloud drive named like the video. The player lists them among "Subtitles" together with the ones inside the source.
//!
//! A plugin writes `subtitles: [{ url, name?, language?, format? }]`: URLs may only be http(s) or smb (subtitles sitting next to a video in an SMB share); when the format is omitted it is inferred from the URL's extension,
//! and one whose format cannot be recognized is dropped (the player would not know how to parse it); a badly written entry only loses itself. Deduplicated by URL, at most [`MAX_SUBTITLES`].
//! The subtitle files are fetched with this episode's request headers (so on the same site as the video the Referer, Cookie and so on still apply).

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

use super::media::{clean, lenient};
use crate::i18n::tr;

/// At most this many external subtitles per episode.
pub const MAX_SUBTITLES: usize = 20;

/// The subtitle format: it decides which parser the player uses (ASS / SSA go to libass).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SubtitleFormat {
    /// SubRip (.srt).
    Srt,
    /// Advanced SubStation Alpha / SubStation Alpha (.ass, .ssa).
    Ass,
    /// WebVTT (.vtt).
    Vtt,
}

impl SubtitleFormat {
    /// The format name a plugin wrote: case insensitive, possibly with spaces and a leading dot.
    fn parse(text: &str) -> Option<Self> {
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

    /// Infers it from the extension of the URL's path (ignoring the query string and fragment).
    fn of_url(url: &str) -> Option<Self> {
        let path = url.split(['?', '#']).next().unwrap_or_default();
        let ext = path.rsplit_once('.')?.1;
        // An extension cannot contain a path separator (for a URL without an extension such as `https://a.com/sub`)
        if ext.contains('/') {
            return None;
        }
        Self::parse(ext)
    }
}

/// One external subtitle.
#[derive(Debug, Clone, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(try_from = "RawSubtitle")]
pub struct Subtitle {
    /// The subtitle file URL (http / https, or smb:// inside an SMB share).
    pub url: String,
    /// The display name, such as "简体中文（字幕组）"; when omitted the player names it by language.
    pub name: Option<String>,
    /// The language (BCP 47, such as `zh-Hans` or `en`): without a name it is what shows "中文" or "英语".
    pub language: Option<String>,
    pub format: SubtitleFormat,
}

/// One subtitle as a plugin writes it: `lang` is shorthand for `language`.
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
        // A written format wins (the URL may have no extension); an unrecognized one falls back to the extension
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

/// A list of subtitles: deduplicated by URL (the first one stays), at most [`MAX_SUBTITLES`]. Unreadable items were already skipped at deserialization.
pub(super) fn clean_subtitles(subtitles: Vec<Subtitle>) -> Vec<Subtitle> {
    let mut seen = std::collections::HashSet::new();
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
        let holder: Holder = serde_json::from_value(json!({ "subtitles": v })).unwrap();
        clean_subtitles(holder.subtitles)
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
                SubtitleFormat::Ass
            ]
        );
        assert_eq!(s[0].url, "https://a.com/ep1.chs.ASS?sign=1");
        assert_eq!(s[0].name.as_deref(), Some("简体"));
        assert_eq!(s[0].language.as_deref(), Some("zh-Hans"));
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
            // A subtitle sitting next to the video in an SMB share
            { "url": "smb://nas/影视/片.chs.srt" },
        ]));
        assert_eq!(s.len(), 2);
        assert_eq!(s[0].name.as_deref(), Some("3"));
        assert_eq!(
            (s[1].url.as_str(), s[1].format),
            ("smb://nas/影视/片.chs.srt", SubtitleFormat::Srt)
        );
        // Empty when it is not an array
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
