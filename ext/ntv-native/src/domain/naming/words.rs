//! The word lists and character checks used to read names: release tags (resolution, source, codec, audio, HDR), Chinese tags, adverts, category words and extra words.
//! All comparisons are lowercase; Chinese tags are compared as "starts with" ("中英双字", "国语中字", "全16集").
//!
//! Uses stack-allocated ASCII lowercasing and compiled `match` tables instead of per-word heap
//! `to_ascii_lowercase()` allocations and linear array scans, with O(1) ASCII fast paths to skip
//! CJK checks on ASCII tokens.

/// Lowercases an ASCII slice into a fixed stack buffer without heap allocation.
/// Returns `None` if `s` is longer than `N` bytes or contains non-ASCII bytes.
#[inline]
pub(super) fn ascii_lower<'a, const N: usize>(s: &str, buf: &'a mut [u8; N]) -> Option<&'a str> {
    let bytes = s.as_bytes();
    if bytes.len() > N {
        return None;
    }
    for (dst, &b) in buf[..bytes.len()].iter_mut().zip(bytes) {
        if !b.is_ascii() {
            return None;
        }
        *dst = b.to_ascii_lowercase();
    }
    // SAFETY: All copied bytes are verified ASCII, hence valid UTF-8.
    Some(unsafe { std::str::from_utf8_unchecked(&buf[..bytes.len()]) })
}

/// Whether `ext` (case-insensitive ASCII) is a recognized video file extension (including m2ts and iso).
#[inline]
pub(super) fn is_video_extension(ext: &str) -> bool {
    let mut buf = [0u8; 8];
    let Some(lower) = ascii_lower(ext, &mut buf) else {
        return false;
    };
    matches!(
        lower,
        "mp4"
            | "mkv"
            | "avi"
            | "mov"
            | "wmv"
            | "flv"
            | "webm"
            | "m4v"
            | "ts"
            | "m2ts"
            | "mts"
            | "rmvb"
            | "rm"
            | "mpg"
            | "mpeg"
            | "vob"
            | "iso"
            | "3gp"
            | "f4v"
            | "divx"
            | "ogv"
    )
}

/// Whether `ext` (case-insensitive ASCII) is another recognized non-video extension to strip.
#[inline]
pub(super) fn is_other_extension(ext: &str) -> bool {
    let mut buf = [0u8; 12];
    let Some(lower) = ascii_lower(ext, &mut buf) else {
        return false;
    };
    matches!(
        lower,
        "srt"
            | "ass"
            | "ssa"
            | "vtt"
            | "sub"
            | "idx"
            | "sup"
            | "nfo"
            | "txt"
            | "jpg"
            | "jpeg"
            | "png"
            | "webp"
            | "torrent"
            | "url"
            | "md"
            | "zip"
            | "rar"
            | "7z"
            | "strm"
    )
}

/// Exact-match release tags (lowercase ASCII). Words that hit titles by mistake (max, web, it, cam, ma) are excluded.
#[inline]
fn is_release_tag_lower(w: &str) -> bool {
    matches!(
        w,
        // Source
        "bluray"
            | "blu-ray"
            | "bdrip"
            | "brrip"
            | "bdremux"
            | "remux"
            | "web-dl"
            | "webdl"
            | "webrip"
            | "hdtv"
            | "dvdrip"
            | "dvd"
            | "hdrip"
            | "hdtc"
            | "tvrip"
            | "dvdscr"
            | "uhdtv"
            // Codec
            | "x264"
            | "x265"
            | "h264"
            | "h265"
            | "hevc"
            | "avc"
            | "av1"
            | "vp9"
            | "xvid"
            | "divx"
            | "10bit"
            | "8bit"
            | "12bit"
            | "hi10p"
            // Audio
            | "aac"
            | "ac3"
            | "eac3"
            | "dd"
            | "ddp"
            | "dd+"
            | "dts"
            | "dts-hd"
            | "dts-x"
            | "dtsx"
            | "truehd"
            | "atmos"
            | "flac"
            | "mp3"
            | "opus"
            | "lpcm"
            // HDR
            | "hdr"
            | "hdr10"
            | "hdr10+"
            | "hlg"
            | "dv"
            | "dovi"
            | "sdr"
            | "dolby"
            // Editions, platforms, subtitles
            | "imax"
            | "extended"
            | "unrated"
            | "uncut"
            | "remastered"
            | "proper"
            | "repack"
            | "internal"
            | "criterion"
            | "3d"
            | "hsbs"
            | "multi"
            | "subbed"
            | "dubbed"
            | "chs"
            | "cht"
            | "gb"
            | "big5"
            | "amzn"
            | "nf"
            | "netflix"
            | "dsnp"
            | "hmax"
            | "atvp"
            | "itunes"
            | "hq"
            | "hfr"
            | "60fps"
            | "120fps"
            // Resolution aliases
            | "uhd"
            | "fhd"
            | "hd"
            | "sd"
            | "4k"
            | "8k"
            | "2k"
    )
}

/// Audio tag prefixes that carry a number (DDP5, AAC2, DTS5 and so on, whose trailing .1 got split off).
const AUDIO_PREFIXES: &[&str] = &[
    "ddp", "dd+", "eac3", "ac3", "aac", "dts", "flac", "truehd", "lpcm", "opus",
];

/// Chinese tags (the language, subtitles, quality, edition and update notes after a title): a word starting with one of them is a tag.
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

/// Adverts and release group marks: a bracket containing one of these is a site or a fansub group, not a title.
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

/// Chinese extra words (a word containing one counts).
const CJK_EXTRA_WORDS: &[&str] = &["预告", "花絮", "片花", "特辑", "幕后"];

/// Han characters, kana and hangul (East Asian scripts: used to detect mixed Chinese and English and when joining words).
#[inline]
pub(super) fn is_cjk(c: char) -> bool {
    matches!(c,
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
    if s.is_ascii() {
        return false;
    }
    s.chars().any(is_cjk)
}

/// Release tags (whole words): the listed ones, resolutions (2160p, 1080i), bit depths and audio tags carrying a number (DDP5, AAC2).
#[inline]
pub(super) fn is_release_tag(word: &str) -> bool {
    let mut buf = [0u8; 24];
    let Some(w) = ascii_lower(word, &mut buf) else {
        return false;
    };
    if is_release_tag_lower(w) || resolution_of(w).is_some() {
        return true;
    }
    // Quick check: audio tags with numbers always end in an ASCII digit.
    if !w.as_bytes().last().is_some_and(u8::is_ascii_digit) {
        return false;
    }
    AUDIO_PREFIXES.iter().any(|p| {
        w.strip_prefix(p)
            .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()))
    })
}

/// Chinese tags (starting with a tag) and episode count notes such as "全16集" and "共16集".
#[inline]
pub(super) fn is_cjk_tag(word: &str) -> bool {
    // Fast path: every CJK tag starts with a non-ASCII UTF-8 lead byte.
    if word.as_bytes().first().is_none_or(u8::is_ascii) {
        return false;
    }
    if CJK_TAGS.iter().any(|t| word.starts_with(t)) {
        return true;
    }
    let counted = word
        .strip_prefix('全')
        .or_else(|| word.strip_prefix('共'))
        .and_then(|rest| rest.strip_suffix('集'));
    counted.is_some_and(|n| super::parse::number(n).is_some())
}

/// The resolution (pixel height): 2160p, 1080i, 4k, uhd and so on; None when it is not a resolution.
#[inline]
pub(super) fn resolution_of(lower: &str) -> Option<u32> {
    match lower {
        "4k" | "uhd" => return Some(2160),
        "8k" => return Some(4320),
        "2k" => return Some(1440),
        "fhd" => return Some(1080),
        _ => {}
    }
    let digits = lower
        .strip_suffix('p')
        .or_else(|| lower.strip_suffix('i'))?;
    if digits.len() < 3 || digits.len() > 4 {
        return None;
    }
    let n: u32 = digits.parse().ok()?;
    (240..=4320).contains(&n).then_some(n)
}

pub(super) fn is_bracket_label(content: &str) -> bool {
    let trimmed = content.trim();
    if trimmed.is_ascii() {
        return false;
    }
    matches!(
        trimmed,
        "国漫"
            | "日漫"
            | "美漫"
            | "动漫"
            | "动画"
            | "番剧"
            | "新番"
            | "美剧"
            | "韩剧"
            | "日剧"
            | "英剧"
            | "国产剧"
            | "港剧"
            | "台剧"
            | "泰剧"
            | "电影"
            | "剧集"
            | "综艺"
            | "纪录片"
            | "国语"
            | "粤语"
            | "中字"
            | "简体"
            | "繁体"
            | "简中"
            | "繁中"
            | "简日"
            | "繁日"
            | "内封"
            | "外挂"
            | "完结"
            | "合集"
    )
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
    if word.is_ascii() {
        return false;
    }
    CJK_EXTRA_WORDS.iter().any(|w| word.contains(w))
}

pub(super) fn is_generic_folder(normalized: &str) -> bool {
    matches!(
        normalized,
        "电影"
            | "影视"
            | "影片"
            | "视频"
            | "剧集"
            | "电视剧"
            | "动漫"
            | "动画"
            | "综艺"
            | "纪录片"
            | "下载"
            | "新建文件夹"
            | "我的资源"
            | "分享"
            | "美剧"
            | "韩剧"
            | "日剧"
            | "英剧"
            | "国产剧"
            | "港剧"
            | "台剧"
            | "泰剧"
            | "4k电影"
            | "高清电影"
            | "movies"
            | "movie"
            | "films"
            | "film"
            | "videos"
            | "video"
            | "tv"
            | "tvshows"
            | "shows"
            | "series"
            | "anime"
            | "downloads"
            | "download"
            | "media"
            | "4k"
    ) || normalized.starts_with("来自")
}

/// Subfolders not descended into: extras, system folders and subtitle folders.
pub(super) fn is_skipped_folder(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.starts_with('.') {
        return true;
    }
    let mut buf = [0u8; 24];
    if let Some(lower) = ascii_lower(trimmed, &mut buf) {
        return matches!(
            lower,
            "extras"
                | "extra"
                | "featurettes"
                | "sample"
                | "samples"
                | "trailers"
                | "behind the scenes"
                | "@eadir"
                | "#recycle"
                | "$recycle.bin"
                | "video_ts"
                | "audio_ts"
                | "certificate"
                | "subs"
                | "sub"
                | "subtitles"
                | "subtitle"
        );
    }
    matches!(trimmed, "花絮" | "特典" | "预告" | "字幕")
}

pub(super) fn is_subtitle_folder(name: &str) -> bool {
    let trimmed = name.trim();
    let mut buf = [0u8; 16];
    if let Some(lower) = ascii_lower(trimmed, &mut buf) {
        return matches!(lower, "subs" | "sub" | "subtitles" | "subtitle");
    }
    trimmed == "字幕"
}

/// Normalization (for grouping and comparison): lowercase, keeping only letters, digits and characters.
pub fn normalize(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    if s.is_ascii() {
        for b in s.bytes() {
            if b.is_ascii_alphanumeric() {
                out.push(b.to_ascii_lowercase() as char);
            }
        }
        return out;
    }
    for c in s.chars() {
        if c.is_alphanumeric() {
            if c.is_ascii() {
                out.push(c.to_ascii_lowercase());
            } else {
                for lc in c.to_lowercase() {
                    out.push(lc);
                }
            }
        }
    }
    out
}
