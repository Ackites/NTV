//! The word lists and character checks used to read names: release tags (resolution, source, codec, audio, HDR), Chinese tags, adverts, category words and extra words.
//! All comparisons are lowercase; Chinese tags are compared as "starts with" ("中英双字", "国语中字", "全16集").

/// Video file extensions (including Blu-ray's m2ts and the ISO image).
pub(super) const VIDEO_EXTENSIONS: &[&str] = &[
    "mp4", "mkv", "avi", "mov", "wmv", "flv", "webm", "m4v", "ts", "m2ts", "mts", "rmvb", "rm",
    "mpg", "mpeg", "vob", "iso", "3gp", "f4v", "divx", "ogv",
];

/// The other extensions recognized and stripped (subtitles, images, notes): those files are not videos.
pub(super) const OTHER_EXTENSIONS: &[&str] = &[
    "srt", "ass", "ssa", "vtt", "sub", "idx", "sup", "nfo", "txt", "jpg", "jpeg", "png", "webp",
    "torrent", "url", "md", "zip", "rar", "7z", "strm",
];

/// Release tags (whole words): their presence means the title ends there. Words that would hit titles by mistake (max, web, it, cam, ma) are left out.
const RELEASE_TAGS: &[&str] = &[
    // Source
    "bluray",
    "blu-ray",
    "bdrip",
    "brrip",
    "bdremux",
    "remux",
    "web-dl",
    "webdl",
    "webrip",
    "hdtv",
    "dvdrip",
    "dvd",
    "hdrip",
    "hdtc",
    "tvrip",
    "dvdscr",
    "uhdtv",
    // Codec
    "x264",
    "x265",
    "h264",
    "h265",
    "hevc",
    "avc",
    "av1",
    "vp9",
    "xvid",
    "divx",
    "10bit",
    "8bit",
    "12bit",
    "hi10p",
    // Audio
    "aac",
    "ac3",
    "eac3",
    "dd",
    "ddp",
    "dd+",
    "dts",
    "dts-hd",
    "dts-x",
    "dtsx",
    "truehd",
    "atmos",
    "flac",
    "mp3",
    "opus",
    "lpcm",
    // HDR
    "hdr",
    "hdr10",
    "hdr10+",
    "hlg",
    "dv",
    "dovi",
    "sdr",
    "dolby",
    // Editions, platforms, subtitles
    "imax",
    "extended",
    "unrated",
    "uncut",
    "remastered",
    "proper",
    "repack",
    "internal",
    "criterion",
    "3d",
    "hsbs",
    "multi",
    "subbed",
    "dubbed",
    "chs",
    "cht",
    "gb",
    "big5",
    "amzn",
    "nf",
    "netflix",
    "dsnp",
    "hmax",
    "atvp",
    "itunes",
    "hq",
    "hfr",
    "60fps",
    "120fps",
    // Resolution aliases
    "uhd",
    "fhd",
    "hd",
    "sd",
    "4k",
    "8k",
    "2k",
];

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

/// Category words and subtitle notes inside brackets: the whole bracket is dropped ("[国漫]", "[GB]", "[内封]").
const BRACKET_LABELS: &[&str] = &[
    "国漫",
    "日漫",
    "美漫",
    "动漫",
    "动画",
    "番剧",
    "新番",
    "美剧",
    "韩剧",
    "日剧",
    "英剧",
    "国产剧",
    "港剧",
    "台剧",
    "泰剧",
    "电影",
    "剧集",
    "综艺",
    "纪录片",
    "国语",
    "粤语",
    "中字",
    "简体",
    "繁体",
    "简中",
    "繁中",
    "简日",
    "繁日",
    "内封",
    "外挂",
    "完结",
    "合集",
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

/// Extras, trailers and samples (whole words, lowercase).
const EXTRA_WORDS: &[&str] = &[
    "sample",
    "trailer",
    "teaser",
    "featurette",
    "featurettes",
    "ncop",
    "nced",
];

/// Chinese extra words (a word containing one counts).
const CJK_EXTRA_WORDS: &[&str] = &["预告", "花絮", "片花", "特辑", "幕后"];

/// Folder names that are not taken as titles (compared after normalization): filing folders such as categories, downloads and shares.
const GENERIC_FOLDERS: &[&str] = &[
    "电影",
    "影视",
    "影片",
    "视频",
    "剧集",
    "电视剧",
    "动漫",
    "动画",
    "综艺",
    "纪录片",
    "下载",
    "新建文件夹",
    "我的资源",
    "分享",
    "美剧",
    "韩剧",
    "日剧",
    "英剧",
    "国产剧",
    "港剧",
    "台剧",
    "泰剧",
    "4k电影",
    "高清电影",
    "movies",
    "movie",
    "films",
    "film",
    "videos",
    "video",
    "tv",
    "tvshows",
    "shows",
    "series",
    "anime",
    "downloads",
    "download",
    "media",
    "4k",
];

/// Subfolders that are neither descended into nor counted as a work (lowercase).
const SKIPPED_FOLDERS: &[&str] = &[
    "extras",
    "extra",
    "featurettes",
    "sample",
    "samples",
    "trailers",
    "behind the scenes",
    "花絮",
    "特典",
    "预告",
    "@eadir",
    "#recycle",
    "$recycle.bin",
    "video_ts",
    "audio_ts",
    "certificate",
];

/// Han characters, kana and hangul (East Asian scripts: used to detect mixed Chinese and English and when joining words).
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

pub(super) fn has_cjk(s: &str) -> bool {
    s.chars().any(is_cjk)
}

/// Release tags (whole words): the listed ones, resolutions (2160p, 1080i), bit depths and audio tags carrying a number (DDP5, AAC2).
pub(super) fn is_release_tag(word: &str) -> bool {
    let w = word.to_ascii_lowercase();
    if RELEASE_TAGS.contains(&w.as_str()) || resolution_of(&w).is_some() {
        return true;
    }
    AUDIO_PREFIXES.iter().any(|p| {
        w.strip_prefix(p)
            .is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()))
    })
}

/// Chinese tags (starting with a tag) and episode count notes such as "全16集" and "共16集".
pub(super) fn is_cjk_tag(word: &str) -> bool {
    if CJK_TAGS.iter().any(|t| word.starts_with(t)) {
        return true;
    }
    let counted = word
        .strip_prefix('全')
        .or_else(|| word.strip_prefix('共'))
        .and_then(|rest| rest.strip_suffix('集'));
    counted.is_some_and(|n| super::parse::number(n).is_some())
}

pub(super) fn cjk_tag_start(word: &str) -> Option<usize> {
    word.char_indices()
        .map(|(i, _)| i)
        .find(|&i| is_cjk_tag(&word[i..]))
}

/// The resolution (pixel height): 2160p, 1080i, 4k, uhd and so on; None when it is not a resolution.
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
    let n: u32 = digits.parse().ok()?;
    (240..=4320).contains(&n).then_some(n)
}

pub(super) fn is_bracket_label(content: &str) -> bool {
    let lower = content.trim().to_lowercase();
    BRACKET_LABELS.contains(&lower.as_str())
}

pub(super) fn is_ad(content: &str) -> bool {
    let lower = content.to_lowercase();
    AD_MARKS.iter().any(|m| lower.contains(m)) || lower.trim_end().ends_with('网')
}

pub(super) fn is_extra_word(word: &str) -> bool {
    let lower = word.to_ascii_lowercase();
    EXTRA_WORDS.contains(&lower.as_str()) || CJK_EXTRA_WORDS.iter().any(|w| word.contains(w))
}

pub(super) fn is_generic_folder(normalized: &str) -> bool {
    GENERIC_FOLDERS.contains(&normalized) || normalized.starts_with("来自")
}

/// Subtitle folders (lowercase): not descended into; the plugin lists them in `detail` and their subtitles are handed to classify to pair with the videos.
const SUBTITLE_FOLDERS: &[&str] = &["subs", "sub", "subtitles", "subtitle", "字幕"];

/// Subfolders not descended into: extras, system folders and subtitle folders.
pub(super) fn is_skipped_folder(name: &str) -> bool {
    let lower = name.trim().to_lowercase();
    lower.starts_with('.')
        || SKIPPED_FOLDERS.contains(&lower.as_str())
        || SUBTITLE_FOLDERS.contains(&lower.as_str())
}

pub(super) fn is_subtitle_folder(name: &str) -> bool {
    SUBTITLE_FOLDERS.contains(&name.trim().to_lowercase().as_str())
}

/// Normalization (for grouping and comparison): lowercase, keeping only letters, digits and characters.
pub fn normalize(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}
