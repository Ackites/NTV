//! Subtitle filename tag parser (".chs", ".简体&英文", "_SDH", "2_English", ".zh-CN")
//! yielding a BCP 47 language code and localized display label.

use crate::i18n::tr;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Language {
    Simplified,
    Traditional,
    Chinese,
    English,
    Japanese,
    Korean,
}

impl Language {
    pub(super) fn code(self) -> &'static str {
        match self {
            Self::Simplified => "zh-Hans",
            Self::Traditional => "zh-Hant",
            Self::Chinese => "zh",
            Self::English => "en",
            Self::Japanese => "ja",
            Self::Korean => "ko",
        }
    }

    fn display(self) -> String {
        match self {
            Self::Simplified => tr!("subtitles.simplified"),
            Self::Traditional => tr!("subtitles.traditional"),
            Self::Chinese => tr!("subtitles.chinese"),
            Self::English => tr!("subtitles.english"),
            Self::Japanese => tr!("subtitles.japanese"),
            Self::Korean => tr!("subtitles.korean"),
        }
    }

    fn is_chinese(self) -> bool {
        matches!(self, Self::Simplified | Self::Traditional | Self::Chinese)
    }
}

const DESCRIPTORS: &[&str] = &[
    "forced",
    "sdh",
    "cc",
    "hi",
    "default",
    "full",
    "signs",
    "songs",
    "特效",
    "特效字幕",
    "字幕",
];

fn languages_of(lower: &str) -> Option<&'static [Language]> {
    use Language::*;
    Some(match lower {
        "chs" | "sc" | "gb" | "gbk" | "zhs" | "hans" | "cn" | "简" | "简体" | "简中"
        | "简体中文" | "中文简体" | "简体字幕" => &[Simplified],
        "cht" | "tc" | "big5" | "zht" | "hant" | "tw" | "hk" | "繁" | "繁体" | "繁體" | "繁中"
        | "繁体中文" | "繁體中文" | "中文繁体" | "繁体字幕" => &[Traditional],
        "chi" | "zho" | "zh" | "chinese" | "中" | "中文" | "中字" | "汉语" | "中文字幕" => {
            &[Chinese]
        }
        "en" | "eng" | "english" | "英" | "英文" | "英语" | "英語" => &[English],
        "ja" | "jp" | "jpn" | "japanese" | "日" | "日文" | "日语" | "日語" => &[Japanese],
        "ko" | "kor" | "korean" | "韩" | "韩文" | "韩语" | "韓語" => &[Korean],
        "简英" | "中英" | "双语" | "雙語" | "简英双语" | "中英双语" | "简英字幕" | "中英字幕" => {
            &[Simplified, English]
        }
        "繁英" | "繁英双语" | "繁英雙語" => &[Traditional, English],
        "简日" | "中日" | "简日双语" | "中日双语" => &[Simplified, Japanese],
        _ => return None,
    })
}

pub(super) fn is_separator(c: char) -> bool {
    matches!(
        c,
        '.' | '_' | '-' | ' ' | '&' | '+' | ',' | '[' | ']' | '(' | ')' | '【' | '】' | '（' | '）'
    )
}

pub(super) fn is_label_word(word: &str) -> bool {
    let lower = word.to_lowercase();
    languages_of(&lower).is_some() || DESCRIPTORS.contains(&lower.as_str())
}

/// Parses a trailing subtitle tag into `(display_name, language_code)`.
pub(super) fn describe(label: &str) -> (Option<String>, Option<&'static str>) {
    let words: Vec<&str> = label
        .split(is_separator)
        .filter(|w| !w.is_empty())
        .collect();
    let mut languages: Vec<Language> = Vec::new();
    let mut others: Vec<&str> = Vec::new();
    let mut i = 0;
    while i < words.len() {
        let word = words[i];
        let lower = word.to_lowercase();
        i += 1;
        if lower.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        // "zh-CN" / "zh_TW": let the region choose Simplified or Traditional.
        let found = if lower == "zh"
            && let Some(region) = words.get(i).and_then(|w| languages_of(&w.to_lowercase()))
            && matches!(region, [Language::Simplified] | [Language::Traditional])
        {
            i += 1;
            Some(region)
        } else {
            languages_of(&lower)
        };
        match found {
            Some(list) => {
                for &l in list {
                    if !languages.contains(&l) {
                        languages.push(l);
                    }
                }
            }
            None => others.push(word),
        }
    }
    let language = languages
        .iter()
        .find(|l| l.is_chinese())
        .or(languages.first())
        .map(|l| l.code());
    let names = languages
        .iter()
        .map(|l| l.display())
        .collect::<Vec<_>>()
        .join(" / ");
    let name = [names, others.join(" ")]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    ((!name.is_empty()).then_some(name), language)
}
