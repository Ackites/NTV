//! The tag at the end of a subtitle file name (".chs", ".简体&英文", "_SDH", "2_English", ".zh-CN") → a language code (BCP 47) and a display name.
//!
//! - Recognized languages: Simplified and Traditional Chinese, Chinese (without saying which), English, Japanese and Korean, plus bilingual spellings such as "简英" and "中英双语";
//! - Display name: the languages' Chinese names (separated by " / ") followed by any note words that are not recognized ("英语 SDH", "简体中文 特效");
//!   a leading index (the 2 of "2_English") is dropped; with nothing written there is no name (the player calls it "字幕 N");
//! - Language code: the first Chinese one when there is Chinese (a bilingual subtitle is usually "Chinese + a foreign language", recognized by the Chinese), otherwise the first language.

use crate::i18n::tr;

/// The recognized languages.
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
    /// The BCP 47 language code.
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

/// Note words (lowercase): the kind of subtitle, placed after the language and not taken as part of the title.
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

/// Which language (or languages) one tag word (lowercase) is.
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

/// The separator between tags (also the separator between a title and its tags in a file name).
pub(super) fn is_separator(c: char) -> bool {
    matches!(
        c,
        '.' | '_' | '-' | ' ' | '&' | '+' | ',' | '[' | ']' | '(' | ')' | '【' | '】' | '（' | '）'
    )
}

/// Whether it is a tag word (a language or a note): these words at the end of a file name belong to the subtitle's name, not to the title.
pub(super) fn is_label_word(word: &str) -> bool {
    let lower = word.to_lowercase();
    languages_of(&lower).is_some() || DESCRIPTORS.contains(&lower.as_str())
}

/// A tag → (display name, language code).
pub(super) fn describe(label: &str) -> (Option<String>, Option<&'static str>) {
    let words: Vec<&str> = label
        .split(is_separator)
        .filter(|w| !w.is_empty())
        .collect();
    let mut languages: Vec<Language> = Vec::new();
    let mut others: Vec<&str> = Vec::new();
    let mut i = 0;
    while i < words.len() {
        let lower = words[i].to_lowercase();
        i += 1;
        // The index ("2_English", "3_English")
        if lower.chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        // "zh-CN" and "zh_TW": the region decides Simplified or Traditional, so the two words count as one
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
                for l in list {
                    if !languages.contains(l) {
                        languages.push(*l);
                    }
                }
            }
            None => others.push(words[i - 1]),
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
