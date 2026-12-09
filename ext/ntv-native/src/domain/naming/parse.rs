//! One name (a file or folder name) → title, aliases, year, season, episode, part, version, and whether it is an extra.
//!
//! The steps:
//! 1. Clean up: drop zero-width characters, turn full-width letters, digits and spaces into half-width; strip the recognized extension (recording whether it is a video);
//! 2. Split brackets: a 《》 book title is the title itself; a bracket holding a year, an episode number, a release tag, a category word ("[国漫]") or a site advert ("【xx网 www…】")
//!    is read for its information and then dropped; the rest are title candidates ("【标.准.人】", "[凡人修仙传][Fan Ren Xiu Xian Zhuan]");
//! 3. Tokenize: dots, underscores, spaces and & separate; a hyphen is kept only when it has letters on both sides (WEB-DL, Spider-Man); glued-on tags are split apart
//!    ("庆余年4K", "沙丘2国语中字", "庆余年第二季");
//! 4. The title: words are taken from the front until a season or episode, a release tag, a Chinese tag or an extra word; of the standalone years the last one wins ("Blade Runner 2049 2017");
//! 5. Finishing: an alphabetical filing prefix such as a leading "H " is dropped, mixed Chinese and English is split into a title (Chinese) and an alias (English), and a lone small number is an episode number ("05.mp4").
//!
//! When no title can be recognized `title` is empty (as with "2026.2160p.WEB-DL.mkv") and directory classification fills it in from the folder's name.

use std::borrow::Cow;

use serde::Serialize;

use super::words::{
    ascii_lower, has_cjk, is_ad, is_bracket_label, is_cjk, is_cjk_tag, is_extra_word,
    is_other_extension, is_release_tag, is_video_extension, resolution_of,
};
use crate::i18n::tr;

/// The information recognized in a name.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedName {
    /// The title; an empty string when it cannot be recognized.
    pub title: String,
    /// An alias: the other language of mixed Chinese and English, or another translation inside brackets.
    pub aliases: Vec<String>,
    pub year: Option<String>,
    pub season: Option<u32>,
    pub episode: Option<u32>,
    /// The part (CD1, Part 2, 上 / 下).
    pub part: Option<u32>,
    /// The version: resolution and HDR, such as "4K 杜比视界" or "1080P"; "原盘" for an image without a resolution; an empty string when there is neither.
    pub version: String,
    /// An extra, trailer or sample.
    pub extra: bool,
    /// The extension is a video one (m2ts and iso included).
    pub video: bool,
    #[serde(skip)]
    pub(super) quality: Quality,
    /// The name carries release tags (resolution, source, Chinese tags and so on): it looks like a release folder.
    #[serde(skip)]
    pub(super) tagged: bool,
}

/// The quality of a version (it orders the lines).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(super) struct Quality {
    /// The pixel height, 0 when not written.
    pub resolution: u32,
    pub hdr: Hdr,
    /// The source (REMUX, BluRay, WEB-DL, HDTV): it tells several versions of the same quality apart.
    pub source: Option<&'static str>,
    pub iso: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(super) enum Hdr {
    #[default]
    Sdr,
    Hdr10,
    Hdr10Plus,
    DolbyVision,
}

impl Quality {
    /// The score that orders the lines: higher resolutions first; at the same resolution HDR10 comes first, then SDR, with Dolby Vision last
    /// (on devices without Dolby Vision support profile 5 gets the colors wrong).
    pub(super) fn rank(&self) -> (u32, u8) {
        let hdr = match self.hdr {
            Hdr::Hdr10 | Hdr::Hdr10Plus => 3,
            Hdr::Sdr => 2,
            Hdr::DolbyVision => 1,
        };
        (self.resolution, hdr)
    }

    fn label(&self) -> String {
        let res: Cow<'static, str> = match self.resolution {
            0 => Cow::Borrowed(""),
            r if r >= 4320 => Cow::Borrowed("8K"),
            r if r >= 2160 => Cow::Borrowed("4K"),
            r if r >= 1440 => Cow::Borrowed("2K"),
            r if r >= 1080 => Cow::Borrowed("1080P"),
            r if r >= 720 => Cow::Borrowed("720P"),
            _ => Cow::Owned(tr!("media.quality_sd")),
        };
        let hdr: Cow<'static, str> = match self.hdr {
            Hdr::Sdr => Cow::Borrowed(""),
            Hdr::Hdr10 => Cow::Borrowed("HDR"),
            Hdr::Hdr10Plus => Cow::Borrowed("HDR10+"),
            Hdr::DolbyVision => Cow::Owned(tr!("media.dolby_vision")),
        };

        match (res.is_empty(), hdr.is_empty()) {
            (true, true) => {
                if self.iso {
                    tr!("media.disc")
                } else {
                    String::new()
                }
            }
            (false, true) => res.into_owned(),
            (true, false) => hdr.into_owned(),
            (false, false) => {
                let mut out = String::with_capacity(res.len() + 1 + hdr.len());
                out.push_str(&res);
                out.push(' ');
                out.push_str(&hdr);
                out
            }
        }
    }
}

/// One piece after splitting.
#[derive(Debug, Clone, PartialEq)]
enum Piece {
    /// A word outside brackets.
    Word(String),
    /// A title candidate inside brackets.
    Fragment(String),
    /// A bracket holding only information (tags, an episode number, a part): it feeds recognition but does not go into the title.
    Info(Vec<String>),
    /// A hyphen with spaces on both sides ("Show - 01").
    Dash,
}

/// A pair of brackets.
const BRACKETS: &[(char, char)] = &[
    ('[', ']'),
    ('【', '】'),
    ('(', ')'),
    ('（', '）'),
    ('{', '}'),
    ('「', '」'),
    ('《', '》'),
    ('〔', '〕'),
];

/// Recognizes one name.
pub fn parse_name(raw: &str) -> ParsedName {
    let text = clean(raw);
    let (stem, is_video, is_iso) = split_extension(&text);
    let mut out = ParsedName {
        video: is_video,
        ..Default::default()
    };
    out.quality.iso = is_iso;

    let mut book: Option<String> = None;
    let mut bracket_year: Option<String> = None;
    let mut pieces: Vec<Piece> = Vec::with_capacity(12);
    let stem_clean = remove_urls(stem);
    if !has_open_bracket(&stem_clean) {
        tokenize(&stem_clean, &mut pieces);
    } else {
        for segment in split_brackets(&stem_clean) {
            match segment {
                Segment::Plain(text) => tokenize(&text, &mut pieces),
                Segment::Bracket(open, content) => {
                    let content = content.trim();
                    if content.is_empty() {
                        continue;
                    }
                    if open == '《' {
                        book.get_or_insert_with(|| content.to_string());
                    } else if is_year(content) {
                        bracket_year.get_or_insert_with(|| content.to_string());
                    } else if let Some(piece) = bracket_piece(content) {
                        pieces.push(piece);
                    }
                }
            }
        }
    }

    // The title: words from the front up to the first stopping word
    let (mut words, slots, alias, stop) = title_words(&pieces);
    let mut year = bracket_year;
    // The year is written in brackets and repeated after the title ("Resident Evil 2026 (2026)"): the one in the title is dropped
    if let (Some(y), Some(&last)) = (&year, slots.last())
        && last > 0
        && last + 1 == words.len()
        && words[last] == *y
    {
        words.truncate(last);
    }
    if year.is_none()
        && let Some(&last) = slots.last()
    {
        if last == 0 && words.len() > 1 {
            // "2012 世界末日": a year at the front
            year = Some(words.remove(0));
        } else {
            year = Some(words[last].clone());
            words.truncate(last);
        }
    }
    if let Some(book) = book {
        words = vec![book];
    }

    collect_info(&pieces, stop, &mut out, &mut year);

    // Only one small number: it is the episode number ("05.mp4", "05 4K.mp4")
    if out.episode.is_none()
        && let [only] = words.as_slice()
        && only.len() <= 3
        && let Ok(n) = only.parse::<u32>()
    {
        out.episode = Some(n);
        words.clear();
    }
    // An alphabetical filing prefix: "H 好搭档"
    if words.len() >= 2
        && words[0].chars().count() == 1
        && words[0].chars().all(|c| c.is_ascii_alphabetic())
        && words[1].chars().next().is_some_and(is_cjk)
    {
        words.remove(0);
    }

    let (title, other) = split_languages(&words);
    out.title = tidy(&join_words(&title));
    for alias in other.into_iter().chain(alias) {
        let alias = tidy(&alias);
        if !alias.is_empty() && alias != out.title && !out.aliases.contains(&alias) {
            out.aliases.push(alias);
        }
    }
    out.year = year;
    out.version = out.quality.label();
    out
}

/// A number in a name: Arabic or Chinese numerals ("十二", "二十", "两"); None when it is not a number.
pub(super) fn number(s: &str) -> Option<u32> {
    match leading_number(s) {
        Some((n, "")) => Some(n),
        _ => None,
    }
}

/// A leading number and the rest.
fn leading_number(s: &str) -> Option<(u32, &str)> {
    let digits = s.bytes().take_while(u8::is_ascii_digit).count();
    if digits > 0 {
        return s[..digits].parse().ok().map(|n| (n, &s[digits..]));
    }
    let mut total = 0u32;
    let mut current = 0u32;
    let mut end = 0;
    for (i, c) in s.char_indices() {
        let digit = match c {
            '零' | '〇' => Some(0),
            '一' => Some(1),
            '二' | '两' => Some(2),
            '三' => Some(3),
            '四' => Some(4),
            '五' => Some(5),
            '六' => Some(6),
            '七' => Some(7),
            '八' => Some(8),
            '九' => Some(9),
            _ => None,
        };
        if let Some(d) = digit {
            current = d;
        } else if c == '十' || c == '百' {
            let unit = if c == '十' { 10 } else { 100 };
            total += current.max(1) * unit;
            current = 0;
        } else {
            break;
        }
        end = i + c.len_utf8();
    }
    (end > 0).then(|| (total + current, &s[end..]))
}

/// min to max leading Arabic digits and the rest.
fn digits(s: &str, min: usize, max: usize) -> Option<(u32, &str)> {
    let n = s.bytes().take_while(u8::is_ascii_digit).count();
    if n < min || n > max {
        return None;
    }
    s[..n].parse().ok().map(|v| (v, &s[n..]))
}

fn is_year(s: &str) -> bool {
    s.len() == 4 && s.parse::<u32>().is_ok_and(|y| (1900..=2099).contains(&y))
}

/// Drops zero-width characters; full-width letters, digits and spaces become half-width (brackets and Chinese punctuation are kept).
/// Pure-ASCII inputs borrow directly with zero allocation.
fn clean(raw: &str) -> Cow<'_, str> {
    if raw.is_ascii() {
        return Cow::Borrowed(raw.trim());
    }
    let needs_clean = raw.chars().any(|c| {
        matches!(
            c,
            '\u{200b}'..='\u{200f}'
                | '\u{2060}'..='\u{2064}'
                | '\u{feff}'
                | '\u{00ad}'
                | '\u{3000}'
                | '０'..='９'
                | 'Ａ'..='Ｚ'
                | 'ａ'..='ｚ'
        )
    });
    if !needs_clean {
        return Cow::Borrowed(raw.trim());
    }
    let cleaned: String = raw
        .chars()
        .filter(|c| {
            !matches!(
                c,
                '\u{200b}'..='\u{200f}' | '\u{2060}'..='\u{2064}' | '\u{feff}' | '\u{00ad}'
            )
        })
        .map(|c| match c {
            '\u{3000}' => ' ',
            '０'..='９' | 'Ａ'..='Ｚ' | 'ａ'..='ｚ' => {
                char::from_u32(c as u32 - 0xfee0).unwrap_or(c)
            }
            c => c,
        })
        .collect();
    Cow::Owned(cleaned.trim().to_owned())
}

/// Strips the recognized extension without heap allocation, returning `(stem, is_video, is_iso)`.
fn split_extension(text: &str) -> (&str, bool, bool) {
    if let Some(dot) = text.rfind('.')
        && dot > 0
    {
        let ext = &text[dot + 1..];
        if is_video_extension(ext) {
            return (&text[..dot], true, ext.eq_ignore_ascii_case("iso"));
        }
        if is_other_extension(ext) {
            return (&text[..dot], false, false);
        }
    }
    (text, false, false)
}

/// Finds the byte index of the first ASCII case-insensitive `"www."` or `"http"` in `s`.
fn find_url_start(s: &str) -> Option<usize> {
    let b = s.as_bytes();
    if b.len() < 4 {
        return None;
    }
    for i in 0..=b.len() - 4 {
        match b[i] {
            b'w' | b'W' if b[i..i + 4].eq_ignore_ascii_case(b"www.") => return Some(i),
            b'h' | b'H' if b[i..i + 4].eq_ignore_ascii_case(b"http") => return Some(i),
            _ => {}
        }
    }
    None
}

/// Drops URLs (a run of letters, digits and . - / : starting with www. or http), replacing them with a space.
/// Borrows with zero allocation when no URL marker is present (the common case).
fn remove_urls(text: &str) -> Cow<'_, str> {
    let Some(first) = find_url_start(text) else {
        return Cow::Borrowed(text);
    };
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    let mut next = Some(first);
    while let Some(at) = next {
        out.push_str(&rest[..at]);
        let url = rest[at..]
            .find(|c: char| !(c.is_ascii_alphanumeric() || "./:-_%?=&".contains(c)))
            .unwrap_or(rest.len() - at);
        out.push(' ');
        rest = &rest[at + url..];
        next = find_url_start(rest);
    }
    out.push_str(rest);
    Cow::Owned(out)
}

#[inline]
fn has_open_bracket(text: &str) -> bool {
    if text.is_ascii() {
        return text.bytes().any(|b| matches!(b, b'[' | b'(' | b'{'));
    }
    text.chars().any(|c| BRACKETS.iter().any(|(o, _)| *o == c))
}

enum Segment {
    Plain(String),
    Bracket(char, String),
}

/// Splits by brackets (no nesting; an unpaired bracket is an ordinary character).
fn split_brackets(text: &str) -> Vec<Segment> {
    let mut out = Vec::new();
    let mut plain = String::new();
    let mut rest = text;
    while let Some((at, open)) = rest
        .char_indices()
        .find(|(_, c)| BRACKETS.iter().any(|(o, _)| o == c))
    {
        let close = BRACKETS
            .iter()
            .find(|(o, _)| *o == open)
            .map(|(_, c)| *c)
            .unwrap_or(open);
        let after = &rest[at + open.len_utf8()..];
        match after.find(close) {
            Some(end) => {
                plain.push_str(&rest[..at]);
                plain.push(' ');
                if !plain.trim().is_empty() {
                    out.push(Segment::Plain(std::mem::take(&mut plain)));
                } else {
                    plain.clear();
                }
                out.push(Segment::Bracket(open, after[..end].to_string()));
                rest = &after[end + close.len_utf8()..];
            }
            None => {
                plain.push_str(&rest[..at + open.len_utf8()]);
                rest = after;
            }
        }
    }
    plain.push_str(rest);
    if !plain.trim().is_empty() {
        out.push(Segment::Plain(plain));
    }
    out
}

/// The contents of a bracket: adverts and category words are dropped (None); all-information ones give Info; the rest are title candidates.
fn bracket_piece(content: &str) -> Option<Piece> {
    if is_ad(content) || is_bracket_label(content) {
        return None;
    }
    let lower = content.to_ascii_lowercase();
    if ["tmdb", "imdb", "tvdb"]
        .iter()
        .any(|p| lower.starts_with(p))
    {
        return None;
    }
    let mut words = Vec::new();
    tokenize(content, &mut words);
    let words: Vec<String> = words
        .into_iter()
        .filter_map(|p| match p {
            Piece::Word(w) => Some(w),
            _ => None,
        })
        .collect();
    let informative = |w: &String| {
        is_release_tag(w)
            || is_cjk_tag(w)
            || marker(w).is_some()
            || is_extra_word(w)
            || w.bytes().all(|b| b.is_ascii_digit())
    };
    if !words.is_empty() && words.iter().all(informative) {
        return Some(Piece::Info(words));
    }
    Some(Piece::Fragment(join_dotted(content)))
}

/// Joins back single characters separated by dots ("标.准.人", an anti-censorship spelling).
fn join_dotted(content: &str) -> String {
    let parts: Vec<&str> = content
        .split(['.', '·', ' ', '_'])
        .filter(|p| !p.is_empty())
        .collect();
    if parts.len() >= 2
        && parts
            .iter()
            .all(|p| p.chars().count() == 1 && p.chars().all(is_cjk))
    {
        parts.concat()
    } else {
        content.trim().to_string()
    }
}

/// Tokenizes directly via `char_indices` without allocating a `Vec<char>`.
fn tokenize(text: &str, out: &mut Vec<Piece>) {
    let mut current = String::new();
    let mut prev: Option<char> = None;
    let flush = |current: &mut String, out: &mut Vec<Piece>| {
        if !current.is_empty() {
            if current.is_ascii() {
                out.push(Piece::Word(std::mem::take(current)));
            } else {
                for word in split_glued(current) {
                    out.push(Piece::Word(word));
                }
                current.clear();
            }
        }
    };
    for (i, c) in text.char_indices() {
        if matches!(
            c,
            '.' | '_' | '&' | '+' | ',' | '，' | '、' | '|' | '~' | '!' | '！' | '?' | '？' | '#'
        ) || c.is_whitespace()
        {
            // The plus of "HDR10+" belongs to the tag
            if c == '+'
                && current.len() >= 5
                && current[current.len() - 5..].eq_ignore_ascii_case("hdr10")
            {
                current.push(c);
                prev = Some(c);
                continue;
            }
            flush(&mut current, out);
            prev = Some(c);
            continue;
        }
        if c == '-' {
            let next = text[i + 1..].chars().next();
            if prev.is_some_and(|p| p.is_ascii_alphabetic())
                && next.is_some_and(|n| n.is_ascii_alphabetic())
            {
                current.push(c);
                prev = Some(c);
                continue;
            }
            flush(&mut current, out);
            if prev.is_none_or(char::is_whitespace) && next.is_none_or(char::is_whitespace) {
                out.push(Piece::Dash);
            }
            prev = Some(c);
            continue;
        }
        current.push(c);
        prev = Some(c);
    }
    flush(&mut current, out);
}

/// Splits words that are stuck together: Chinese tags and "第N季" break off from the middle ("沙丘2国语中字", "庆余年第二季"),
/// and an alphanumeric release tag separates from the characters ("庆余年4K", "UHD蓝光原盘").
fn split_glued(word: &str) -> Vec<String> {
    let cut = word
        .char_indices()
        .map(|(i, _)| i)
        .filter(|&i| i > 0)
        .find(|&i| {
            is_cjk_tag(&word[i..])
                || (word[i..].starts_with('第') && cjk_marker(&word[i..]).is_some())
        });
    let (head, tail) = match cut {
        Some(i) => (&word[..i], Some(&word[i..])),
        None => (word, None),
    };
    let mut out = split_latin_tags(head);
    if let Some(tail) = tail {
        out.push(tail.to_string());
    }
    out
}

/// At a boundary between characters and letters or digits, they are split when the alphanumeric run is a release tag and left as they are otherwise ("沙丘2", "X战警").
fn split_latin_tags(word: &str) -> Vec<String> {
    if !has_cjk(word) {
        return vec![word.to_string()];
    }
    let mut runs: Vec<(bool, String)> = Vec::new();
    for c in word.chars() {
        let latin = c.is_ascii_alphanumeric();
        match runs.last_mut() {
            Some((kind, run)) if *kind == latin => run.push(c),
            _ => runs.push((latin, c.to_string())),
        }
    }
    let mut out: Vec<String> = Vec::new();
    let mut pending = String::new();
    for (latin, run) in runs {
        if latin && is_release_tag(&run) {
            if !pending.is_empty() {
                out.push(std::mem::take(&mut pending));
            }
            out.push(run);
        } else {
            pending.push_str(&run);
        }
    }
    if !pending.is_empty() {
        out.push(pending);
    }
    out
}

/// The notations for seasons, episodes and parts.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Marker {
    SeasonEpisode(u32, u32),
    Season(u32),
    Episode(u32),
    Part(u32),
    /// "EP" / "Episode": the number after it is the episode number.
    EpisodePrefix,
    /// "Season": the number after it is the season number.
    SeasonPrefix,
    /// "Part" / "CD": the number after it is the part.
    PartPrefix,
}

/// Whether a word is a season, episode or part notation.
fn marker(word: &str) -> Option<Marker> {
    if !word.is_ascii() {
        if let Some(m) = cjk_marker(word) {
            return Some(m);
        }
        match word {
            "上" | "上集" | "上部" | "上篇" => return Some(Marker::Part(1)),
            "中" | "中集" | "中部" | "中篇" => return Some(Marker::Part(2)),
            "下" | "下集" | "下部" | "下篇" => return Some(Marker::Part(3)),
            _ => {}
        }
    }
    let mut buf = [0u8; 32];
    let lower_cow: Cow<'_, str> = match ascii_lower(word, &mut buf) {
        Some(s) => Cow::Borrowed(s),
        None if word.is_ascii() => Cow::Owned(word.to_ascii_lowercase()),
        None => return None,
    };
    let lower = lower_cow.as_ref();
    match lower {
        "ep" | "episode" => return Some(Marker::EpisodePrefix),
        "season" | "series" => return Some(Marker::SeasonPrefix),
        "part" | "pt" | "cd" | "disc" | "disk" => return Some(Marker::PartPrefix),
        _ => {}
    }
    let multi = |tail: &str| tail.is_empty() || tail.starts_with('e') || tail.starts_with('-');
    // S01E02, S01E02E03, S01
    if let Some(rest) = lower.strip_prefix('s')
        && let Some((season, rest)) = digits(rest, 1, 2)
    {
        if rest.is_empty() {
            return Some(Marker::Season(season));
        }
        if let Some(rest) = rest.strip_prefix("ep").or_else(|| rest.strip_prefix('e'))
            && let Some((episode, tail)) = digits(rest, 1, 4)
            && multi(tail)
        {
            return Some(Marker::SeasonEpisode(season, episode));
        }
    }
    // E02, EP02
    if let Some(rest) = lower.strip_prefix("ep").or_else(|| lower.strip_prefix('e'))
        && let Some((episode, tail)) = digits(rest, 1, 4)
        && multi(tail)
    {
        return Some(Marker::Episode(episode));
    }
    if let Some(rest) = lower.strip_prefix("season")
        && let Some((season, "")) = digits(rest, 1, 2)
    {
        return Some(Marker::Season(season));
    }
    for prefix in ["part", "pt", "cd", "disc", "disk"] {
        if let Some(rest) = lower.strip_prefix(prefix)
            && let Some((n, "")) = digits(rest, 1, 2)
        {
            return Some(Marker::Part(n));
        }
    }
    // 1x02
    if let Some((season, rest)) = digits(lower, 1, 2)
        && let Some(rest) = rest.strip_prefix('x')
        && let Some((episode, "")) = digits(rest, 2, 3)
    {
        return Some(Marker::SeasonEpisode(season, episode));
    }
    None
}

/// Chinese seasons and episodes: 第N季 / 第N部 (a season), 第N集 / 话 / 期 / 回, 第N部分, possibly written together ("第二季第3集"); also "05集".
fn cjk_marker(word: &str) -> Option<Marker> {
    let mut season = None;
    let mut episode = None;
    let mut part = None;
    let mut rest = word;
    while let Some(after) = rest.strip_prefix('第') {
        let (n, tail) = leading_number(after.trim_start())?;
        let tail = tail.trim_start();
        rest = if let Some(t) = tail.strip_prefix("部分") {
            part = Some(n);
            t
        } else if let Some(t) = tail.strip_prefix(['季', '部']) {
            season = Some(n);
            t
        } else {
            let t = tail.strip_prefix(['集', '话', '話', '期', '回'])?;
            episode = Some(n);
            t
        };
    }
    if rest == word {
        // "05集"
        return match leading_number(word) {
            Some((n, "集" | "话" | "話")) => Some(Marker::Episode(n)),
            _ => None,
        };
    }
    if !rest.is_empty() {
        return None;
    }
    match (season, episode, part) {
        (Some(s), Some(e), _) => Some(Marker::SeasonEpisode(s, e)),
        (Some(s), None, _) => Some(Marker::Season(s)),
        (None, Some(e), _) => Some(Marker::Episode(e)),
        (None, None, Some(p)) => Some(Marker::Part(p)),
        _ => None,
    }
}

/// Whether a word is followed by a number ("EP 05", "Season 2", "Part 1").
fn numeric(piece: Option<&Piece>) -> Option<u32> {
    match piece {
        Some(Piece::Word(w)) => number(w),
        _ => None,
    }
}

/// Whether the i-th piece ends the title.
fn is_stop(pieces: &[Piece], i: usize) -> bool {
    let Piece::Word(word) = &pieces[i] else {
        return true;
    };
    match marker(word) {
        Some(Marker::EpisodePrefix | Marker::SeasonPrefix | Marker::PartPrefix) => {
            return numeric(pieces.get(i + 1)).is_some();
        }
        Some(_) => return true,
        None => {}
    }
    is_release_tag(word) || is_cjk_tag(word) || is_extra_word(word)
}

/// The title's words: returns (the words, the position of the year among them, the alias from brackets, the position of the first piece after the title).
fn title_words(pieces: &[Piece]) -> (Vec<String>, Vec<usize>, Option<String>, usize) {
    let mut words: Vec<String> = Vec::new();
    let mut slots = Vec::new();
    let mut alias = None;
    for (i, piece) in pieces.iter().enumerate() {
        match piece {
            Piece::Word(word) => {
                if is_year(word) {
                    slots.push(words.len());
                    words.push(word.clone());
                } else if is_stop(pieces, i) {
                    return (words, slots, alias, i);
                } else {
                    words.push(word.clone());
                }
            }
            Piece::Fragment(fragment) => {
                if !words.is_empty() {
                    return (words, slots, alias, i);
                }
                // A leading bracket followed straight by the title is a release group ("[Hall_of_C] Hunter x Hunter") and is skipped
                let followed = matches!(pieces.get(i + 1), Some(Piece::Word(w)) if !is_year(w) && !is_stop(pieces, i + 1));
                if followed {
                    continue;
                }
                // A title in brackets followed by a bracket in another language gives the alias ("[凡人修仙传][Fan Ren Xiu Xian Zhuan]")
                if let Some(Piece::Fragment(next)) = pieces.get(i + 1)
                    && has_cjk(fragment) != has_cjk(next)
                {
                    alias = Some(next.clone());
                }
                words.push(fragment.clone());
                return (words, slots, alias, i + 1);
            }
            Piece::Info(_) | Piece::Dash => {
                if !words.is_empty() {
                    return (words, slots, alias, i);
                }
            }
        }
    }
    let end = pieces.len();
    (words, slots, alias, end)
}

/// Reads the season, episode, part, year (after the title), quality and extra from all the words. The first occurrence wins.
fn collect_info(pieces: &[Piece], stop: usize, out: &mut ParsedName, year: &mut Option<String>) {
    // Flatten into words, recording whether each is after the title, inside brackets, or preceded by a spaced hyphen
    struct Flat<'a> {
        word: &'a str,
        after_title: bool,
        bracket: bool,
        after_dash: bool,
    }
    let mut flat: Vec<Flat> = Vec::new();
    let mut dash = false;
    for (i, piece) in pieces.iter().enumerate() {
        match piece {
            Piece::Word(w) => {
                flat.push(Flat {
                    word: w,
                    after_title: i >= stop,
                    bracket: false,
                    after_dash: dash,
                });
                dash = false;
            }
            Piece::Info(words) => {
                for w in words {
                    flat.push(Flat {
                        word: w,
                        after_title: true,
                        bracket: true,
                        after_dash: false,
                    });
                }
                dash = false;
            }
            Piece::Dash => dash = true,
            Piece::Fragment(_) => dash = false,
        }
    }
    let mut dolby = false;
    for (i, f) in flat.iter().enumerate() {
        let next = flat.get(i + 1).and_then(|n| number(n.word));
        match marker(f.word) {
            Some(Marker::SeasonEpisode(s, e)) => {
                out.season.get_or_insert(s);
                out.episode.get_or_insert(e);
            }
            Some(Marker::Season(s)) => {
                out.season.get_or_insert(s);
            }
            Some(Marker::Episode(e)) => {
                out.episode.get_or_insert(e);
            }
            Some(Marker::Part(p)) if f.after_title => {
                out.part.get_or_insert(p);
            }
            Some(Marker::EpisodePrefix) => {
                if let Some(n) = next {
                    out.episode.get_or_insert(n);
                }
            }
            Some(Marker::SeasonPrefix) => {
                if let Some(n) = next {
                    out.season.get_or_insert(n);
                }
            }
            Some(Marker::PartPrefix) => {
                if let Some(n) = next {
                    out.part.get_or_insert(n);
                }
            }
            _ => {}
        }
        // A number in brackets or in "Show - 01": an episode number
        let bare = f.word.len() <= 4 && f.word.bytes().all(|b| b.is_ascii_digit());
        if bare && !is_year(f.word) && (f.bracket || f.after_dash) {
            out.episode
                .get_or_insert_with(|| f.word.parse().unwrap_or(0));
        }
        if f.after_title && is_year(f.word) && year.is_none() {
            *year = Some(f.word.to_string());
        }
        if is_extra_word(f.word) {
            out.extra = true;
        }
        quality(f.word, &mut out.quality, &mut dolby);
        if is_release_tag(f.word) || is_cjk_tag(f.word) {
            out.tagged = true;
        }
    }
}

/// Reads the quality from a tag word. `dolby`: the previous word was "Dolby" (the next "Vision" is what makes it Dolby Vision).
fn quality(word: &str, q: &mut Quality, dolby: &mut bool) {
    let mut buf = [0u8; 24];
    if let Some(lower) = ascii_lower(word, &mut buf) {
        if let Some(r) = resolution_of(lower) {
            q.resolution = q.resolution.max(r);
        }
        let vision = *dolby && lower == "vision";
        *dolby = lower == "dolby";
        if vision || lower == "dv" || lower == "dovi" {
            q.hdr = Hdr::DolbyVision;
        } else if q.hdr != Hdr::DolbyVision {
            match lower {
                "hdr10+" => q.hdr = Hdr::Hdr10Plus,
                "hdr" | "hdr10" | "hlg" if q.hdr == Hdr::Sdr => q.hdr = Hdr::Hdr10,
                _ => {}
            }
        }
        let source = match lower {
            "remux" | "bdremux" => Some("REMUX"),
            "bluray" | "blu-ray" | "bdrip" | "brrip" => Some("BluRay"),
            "web-dl" | "webdl" | "webrip" => Some("WEB-DL"),
            "hdtv" | "uhdtv" => Some("HDTV"),
            _ => None,
        };
        // REMUX is more specific than BluRay
        if let Some(s) = source
            && (q.source.is_none() || s == "REMUX")
        {
            q.source = Some(s);
        }
        return;
    }
    *dolby = false;
    if !word.is_ascii() {
        if word.contains("杜比视界") {
            q.hdr = Hdr::DolbyVision;
        }
        if word.contains("原盘") {
            q.iso = true;
        }
    }
}

/// Splits mixed Chinese and English: with one run of East Asian characters and one run of Latin letters (at least 3), the East Asian run is the title and the other is the alias; otherwise it is left as it is.
fn split_languages(words: &[String]) -> (Vec<String>, Option<String>) {
    // Fast path: if no word contains CJK (pure Latin/digits), there is nothing to split.
    if !words.iter().any(|w| has_cjk(w)) {
        return (words.to_vec(), None);
    }
    #[derive(PartialEq, Clone, Copy)]
    enum Script {
        Cjk,
        Latin,
    }
    let script = |w: &str| {
        if has_cjk(w) {
            Some(Script::Cjk)
        } else if w.bytes().any(|b| b.is_ascii_alphabetic()) {
            Some(Script::Latin)
        } else {
            None
        }
    };
    let mut runs: Vec<(Script, Vec<String>)> = Vec::new();
    for w in words {
        match (script(w), runs.last_mut()) {
            (Some(s), Some((last, run))) if *last == s => run.push(w.clone()),
            (Some(s), _) => runs.push((s, vec![w.clone()])),
            // A number follows the previous run ("流浪地球 2")
            (None, Some((_, run))) => run.push(w.clone()),
            (None, None) => runs.push((Script::Latin, vec![w.clone()])),
        }
    }
    if let [(a, first), (b, second)] = runs.as_slice()
        && a != b
    {
        let (cjk, latin) = if *a == Script::Cjk {
            (first, second)
        } else {
            (second, first)
        };
        let letters: usize = latin
            .iter()
            .map(|w| w.bytes().filter(u8::is_ascii_alphabetic).count())
            .sum();
        if letters >= 3 {
            return (cjk.clone(), Some(join_words(latin)));
        }
    }
    (words.to_vec(), None)
}

/// Joins the title back: no space between characters, or between a character and a digit ("流浪地球2"), and one space otherwise.
fn join_words<S: AsRef<str>>(words: &[S]) -> String {
    let total: usize = words.iter().map(|w| w.as_ref().len() + 1).sum();
    let mut out = String::with_capacity(total);
    for w in words {
        let w = w.as_ref();
        if let (Some(a), Some(b)) = (out.chars().last(), w.chars().next()) {
            let tight = (is_cjk(a) && (is_cjk(b) || b.is_ascii_digit()))
                || (a.is_ascii_digit() && is_cjk(b));
            if !tight {
                out.push(' ');
            }
        }
        out.push_str(w);
    }
    out
}

/// Drops punctuation and spaces around the title and collapses internal whitespace in one pass.
fn tidy(title: &str) -> String {
    let trimmed =
        title.trim_matches(|c: char| c.is_whitespace() || "-_.:：,，·~/\\'\"“”".contains(c));
    let mut out = String::with_capacity(trimmed.len());
    let mut pending_space = false;
    for c in trimmed.chars() {
        if c.is_whitespace() {
            pending_space = true;
        } else {
            if pending_space {
                out.push(' ');
                pending_space = false;
            }
            out.push(c);
        }
    }
    out
}
