//! Word lists and character checks used to parse media file and folder names.
//!
//! Lookup tables are kept in strict lexicographic order for `binary_search`, using stack-allocated
//! ASCII lowercasing to avoid per-token heap allocations.

use crate::domain::{source::VIDEO_EXTENSIONS, subtitle::SubtitleFormat};

/// Lowercases an ASCII slice into a fixed stack buffer without heap allocation.
/// Returns `None` if `s` exceeds `N` bytes or contains non-ASCII bytes.
#[inline]
pub(super) fn ascii_lower<'a, const N: usize>(s: &str, buf: &'a mut [u8; N]) -> Option<&'a str> {
    let bytes = s.as_bytes();
    if bytes.len() > N || !bytes.is_ascii() {
        return None;
    }
    for (dst, &b) in buf[..bytes.len()].iter_mut().zip(bytes) {
        *dst = b.to_ascii_lowercase();
    }
    std::str::from_utf8(&buf[..bytes.len()]).ok()
}

/// Non-video, non-subtitle file extensions stripped during filename parsing (strictly sorted).
/// Video extensions come from [`VIDEO_EXTENSIONS`] and subtitle extensions from [`SubtitleFormat`].
const OTHER_EXTS: &[&str] = &[
    "7z", "bup", "ifo", "jpeg", "jpg", "md", "nfo", "png", "rar", "strm", "torrent", "txt", "url",
    "webp", "zip",
];

/// Exact-match release tags (lowercase ASCII); title-colliding words (max, web, it, cam, ma) excluded.
const RELEASE_TAGS: &[&str] = &[
    "10bit",
    "120fps",
    "12bit",
    "2k",
    "3d",
    "4k",
    "60fps",
    "8bit",
    "8k",
    "aac",
    "ac3",
    "amzn",
    "atmos",
    "atvp",
    "av1",
    "avc",
    "bdremux",
    "bdrip",
    "big5",
    "blu-ray",
    "bluray",
    "brrip",
    "chs",
    "cht",
    "criterion",
    "dd",
    "dd+",
    "ddp",
    "divx",
    "dolby",
    "dovi",
    "dsnp",
    "dts",
    "dts-hd",
    "dts-x",
    "dtsx",
    "dubbed",
    "dv",
    "dvd",
    "dvdrip",
    "dvdscr",
    "eac3",
    "extended",
    "fhd",
    "flac",
    "gb",
    "h264",
    "h265",
    "hd",
    "hdr",
    "hdr10",
    "hdr10+",
    "hdrip",
    "hdtc",
    "hdtv",
    "hevc",
    "hfr",
    "hi10p",
    "hlg",
    "hmax",
    "hq",
    "hsbs",
    "imax",
    "internal",
    "itunes",
    "lpcm",
    "mp3",
    "multi",
    "netflix",
    "nf",
    "opus",
    "proper",
    "remastered",
    "remux",
    "repack",
    "sd",
    "sdr",
    "subbed",
    "truehd",
    "tvrip",
    "uhd",
    "uhdtv",
    "uncut",
    "unrated",
    "vp9",
    "web-dl",
    "webdl",
    "webrip",
    "x264",
    "x265",
    "xvid",
];

/// Audio tag prefixes carrying a channel number (DDP5, AAC2, DTS5, etc.).
const AUDIO_PREFIXES: &[&str] = &[
    "ddp", "dd+", "eac3", "ac3", "aac", "dts", "flac", "truehd", "lpcm", "opus",
];

/// Chinese release/edition/update tags matched by prefix ("中英双字", "国语中字").
const CJK_TAGS: &[&str] = &[
    "中英双字",
    "中英字幕",
    "中英双语",
    "国英双语",
    "国粤双语",
    "双语",
    "双字",
    "中字",
    "中文字幕",
    "简繁",
    "简体",
    "繁体",
    "简中",
    "繁中",
    "国语",
    "粤语",
    "国配",
    "内封",
    "内嵌",
    "外挂",
    "特效字幕",
    "字幕",
    "高清",
    "超清",
    "标清",
    "蓝光",
    "原盘",
    "杜比视界",
    "杜比全景声",
    "杜比",
    "全景声",
    "高码率",
    "高码",
    "无水印",
    "完整版",
    "未删减",
    "删减版",
    "导演剪辑版",
    "剪辑版",
    "加长版",
    "修复版",
    "重制版",
    "收藏版",
    "典藏版",
    "珍藏版",
    "纪念版",
    "完结",
    "更新",
    "全集",
    "合集",
    "连载",
    "每周",
];

/// Adverts and release group markers inside brackets.
const AD_MARKS: &[&str] = &[
    "www.",
    "http",
    ".com",
    ".net",
    ".org",
    ".cc",
    ".me",
    ".tv",
    ".cn",
    ".xyz",
    ".top",
    ".vip",
    ".la",
    "@",
    "字幕组",
    "字幕社",
    "论坛",
    "电影天堂",
    "首发",
    "发布",
    "压制",
    "公众号",
    "微信",
    "qq群",
    "team",
    "raws",
    "fansub",
];

const CJK_EXTRA_WORDS: &[&str] = &["预告", "花絮", "片花", "特辑", "幕后"];

const BRACKET_LABELS: &[&str] = &[
    "中字",
    "内封",
    "剧集",
    "动漫",
    "动画",
    "台剧",
    "合集",
    "国产剧",
    "国漫",
    "国语",
    "外挂",
    "完结",
    "新番",
    "日剧",
    "日漫",
    "泰剧",
    "港剧",
    "电影",
    "番剧",
    "简中",
    "简体",
    "简日",
    "粤语",
    "繁中",
    "繁体",
    "繁日",
    "纪录片",
    "综艺",
    "美剧",
    "美漫",
    "英剧",
    "韩剧",
];

const GENERIC_FOLDERS: &[&str] = &[
    "4k",
    "4k电影",
    "anime",
    "download",
    "downloads",
    "film",
    "films",
    "media",
    "movie",
    "movies",
    "series",
    "shows",
    "tv",
    "tvshows",
    "video",
    "videos",
    "下载",
    "分享",
    "剧集",
    "动漫",
    "动画",
    "台剧",
    "国产剧",
    "影片",
    "影视",
    "我的资源",
    "新建文件夹",
    "日剧",
    "泰剧",
    "港剧",
    "电影",
    "电视剧",
    "纪录片",
    "综艺",
    "美剧",
    "英剧",
    "视频",
    "韩剧",
    "高清电影",
];

const SKIPPED_ASCII: &[&str] = &[
    "#recycle",
    "$recycle.bin",
    "@eadir",
    "audio_ts",
    "behind the scenes",
    "certificate",
    "extra",
    "extras",
    "featurettes",
    "sample",
    "samples",
    "trailers",
];

#[inline]
fn has_ascii(table: &[&str], word: &str) -> bool {
    let mut buf = [0u8; 24];
    ascii_lower(word, &mut buf).is_some_and(|w| table.binary_search(&w).is_ok())
}

#[inline]
pub(super) fn is_video_extension(ext: &str) -> bool {
    has_ascii(VIDEO_EXTENSIONS, ext)
}

#[inline]
pub(super) fn is_other_extension(ext: &str) -> bool {
    has_ascii(OTHER_EXTS, ext) || SubtitleFormat::from_extension(ext).is_some()
}

/// Han characters, kana and hangul (used for mixed CJK/Latin detection and word joining).
#[inline]
pub(super) fn is_cjk(c: char) -> bool {
    matches!(
        c,
        '\u{4e00}'..='\u{9fff}'
            | '\u{3400}'..='\u{4dbf}'
            | '\u{f900}'..='\u{faff}'
            | '\u{20000}'..='\u{2ebef}'
            | '\u{3040}'..='\u{30ff}'
            | '\u{ac00}'..='\u{d7af}'
    )
}

#[inline]
pub(super) fn has_cjk(s: &str) -> bool {
    !s.is_ascii() && s.chars().any(is_cjk)
}

/// Release tags (whole words): known tags, resolutions (2160p, 1080i), and numbered audio tags (DDP5, AAC2).
#[inline]
pub(super) fn is_release_tag(word: &str) -> bool {
    let mut buf = [0u8; 24];
    let Some(w) = ascii_lower(word, &mut buf) else {
        return false;
    };
    if RELEASE_TAGS.binary_search(&w).is_ok() || resolution_of(w).is_some() {
        return true;
    }
    w.as_bytes().last().is_some_and(u8::is_ascii_digit)
        && AUDIO_PREFIXES.iter().any(|p| {
            w.strip_prefix(p)
                .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()))
        })
}

/// Chinese tags (by prefix) and episode count notes such as "全16集" and "共16集".
#[inline]
pub(super) fn is_cjk_tag(word: &str) -> bool {
    if word.as_bytes().first().is_none_or(u8::is_ascii) {
        return false;
    }
    CJK_TAGS.iter().any(|t| word.starts_with(t))
        || word
            .strip_prefix(['全', '共'])
            .and_then(|rest| rest.strip_suffix('集'))
            .is_some_and(|n| super::parse::number(n).is_some())
}

/// Pixel height for resolution tags (2160p, 1080i, 4k, uhd, etc.).
#[inline]
pub(super) fn resolution_of(lower: &str) -> Option<u32> {
    match lower {
        "4k" | "uhd" => return Some(2160),
        "8k" => return Some(4320),
        "2k" => return Some(1440),
        "fhd" => return Some(1080),
        _ => {}
    }
    let digits = lower.strip_suffix(['p', 'i'])?;
    if !(3..=4).contains(&digits.len()) {
        return None;
    }
    let n: u32 = digits.parse().ok()?;
    (240..=4320).contains(&n).then_some(n)
}

pub(super) fn is_bracket_label(content: &str) -> bool {
    let trimmed = content.trim();
    !trimmed.is_ascii() && BRACKET_LABELS.binary_search(&trimmed).is_ok()
}

pub(super) fn is_ad(content: &str) -> bool {
    let lower = content.to_lowercase();
    AD_MARKS.iter().any(|m| lower.contains(m)) || lower.trim_end().ends_with('网')
}

#[inline]
pub(super) fn is_extra_word(word: &str) -> bool {
    let mut buf = [0u8; 16];
    if let Some(lower) = ascii_lower(word, &mut buf) {
        return matches!(
            lower,
            "sample" | "trailer" | "teaser" | "featurette" | "featurettes" | "ncop" | "nced"
        );
    }
    !word.is_ascii() && CJK_EXTRA_WORDS.iter().any(|w| word.contains(w))
}

pub(super) fn is_generic_folder(normalized: &str) -> bool {
    GENERIC_FOLDERS.binary_search(&normalized).is_ok() || normalized.starts_with("来自")
}

/// Subfolders not descended into: extras, system folders and subtitle folders.
pub(super) fn is_skipped_folder(name: &str) -> bool {
    let trimmed = name.trim();
    trimmed.starts_with('.')
        || is_subtitle_folder(trimmed)
        || has_ascii(SKIPPED_ASCII, trimmed)
        || matches!(trimmed, "花絮" | "特典" | "预告")
}

pub(super) fn is_subtitle_folder(name: &str) -> bool {
    let trimmed = name.trim();
    let mut buf = [0u8; 16];
    ascii_lower(trimmed, &mut buf).map_or(trimmed == "字幕", |w| {
        matches!(w, "subs" | "sub" | "subtitles" | "subtitle")
    })
}

/// Normalization for grouping and comparison: lowercase alphanumeric characters only.
pub fn normalize(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars().filter(|c| c.is_alphanumeric()) {
        out.extend(c.to_lowercase());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binary_search_tables_are_strictly_sorted() {
        for table in [
            VIDEO_EXTENSIONS,
            OTHER_EXTS,
            RELEASE_TAGS,
            BRACKET_LABELS,
            GENERIC_FOLDERS,
            SKIPPED_ASCII,
        ] {
            assert!(
                table.windows(2).all(|w| w[0] < w[1]),
                "table not strictly sorted: {table:?}"
            );
        }
    }
}
