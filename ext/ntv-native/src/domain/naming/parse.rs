//! One name (file or folder) -> title, aliases, year, season, episode, part, version, and flags.
//!
//! Pipeline:
//! 1. Normalize: strip zero-width chars, fold full-width alphanumerics/spaces, strip known extensions.
//! 2. Split brackets: `《》` book titles become the title; brackets carrying only years, episode
//!    numbers, release tags, category words (`[国漫]`), or site adverts (`【xx网 www…】`) feed
//!    metadata and are dropped; remaining brackets are title candidates (`【标.准.人】`).
//! 3. Tokenize: split on `.`, `_`, spaces, `&`; keep hyphens only between letters (`WEB-DL`,
//!    `Spider-Man`); detach glued CJK/release tags (`庆余年4K`, `沙丘2国语中字`, `庆余年第二季`).
//! 4. Extract title: consume tokens up to the first season/episode, release tag, CJK tag, or extra
//!    word; among standalone years, the last one wins (`Blade Runner 2049 2017`).
//! 5. Finalize: strip filing prefixes (`H 好搭档`), split mixed CJK/English into title + alias, and
//!    treat a lone small number (`05.mp4`) as an episode number. Empty titles fall back to folder name.

use std::borrow::Cow;

use serde::Serialize;

use super::words::{
    ascii_lower, has_cjk, is_ad, is_bracket_label, is_cjk, is_cjk_tag, is_extra_word,
    is_other_extension, is_release_tag, is_video_extension, resolution_of,
};
use crate::i18n::tr;

/// Structured metadata extracted from a media filename or folder name.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedName {
    pub title: String,
    pub aliases: Vec<String>,
    pub year: Option<String>,
    pub season: Option<u32>,
    pub episode: Option<u32>,
    pub part: Option<u32>,
    pub version: String,
    pub extra: bool,
    pub video: bool,
    #[serde(skip)]
    pub(super) quality: Quality,
    #[serde(skip)]
    pub(super) tagged: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(super) struct Quality {
    pub resolution: u32,
    pub hdr: Hdr,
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
    /// Ordering key for play lines: higher resolution first; within a resolution HDR10 > SDR >
    /// Dolby Vision (on devices without DV support, profile 5 renders wrong purple/green colors).
    pub(super) fn rank(&self) -> (u32, u8) {
        let hdr = match self.hdr {
            Hdr::Hdr10 | Hdr::Hdr10Plus => 3,
            Hdr::Sdr => 2,
            Hdr::DolbyVision => 1,
        };
        (self.resolution, hdr)
    }

    fn label(&self) -> String {
        let res = match self.resolution {
            0 => None,
            4320.. => Some(Cow::Borrowed("8K")),
            2160.. => Some(Cow::Borrowed("4K")),
            1440.. => Some(Cow::Borrowed("2K")),
            1080.. => Some(Cow::Borrowed("1080P")),
            720.. => Some(Cow::Borrowed("720P")),
            _ => Some(Cow::Owned(tr!("media.quality_sd"))),
        };
        let hdr = match self.hdr {
            Hdr::Sdr => None,
            Hdr::Hdr10 => Some(Cow::Borrowed("HDR")),
            Hdr::Hdr10Plus => Some(Cow::Borrowed("HDR10+")),
            Hdr::DolbyVision => Some(Cow::Owned(tr!("media.dolby_vision"))),
        };
        match (res, hdr) {
            (Some(r), Some(h)) => format!("{r} {h}"),
            (Some(v), None) | (None, Some(v)) => v.into_owned(),
            (None, None) if self.iso => tr!("media.disc"),
            (None, None) => String::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
enum Piece {
    Word(String),
    Fragment(String),
    Info(Vec<String>),
    Dash,
}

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

/// Parses one file or folder name into structured media metadata.
pub fn parse_name(raw: &str) -> ParsedName {
    let text = clean(raw);
    let (stem, video, iso) = split_extension(&text);
    let mut out = ParsedName {
        video,
        ..Default::default()
    };
    out.quality.iso = iso;

    let mut book: Option<String> = None;
    let mut bracket_year: Option<String> = None;
    let mut pieces = Vec::with_capacity(12);
    let stem_clean = remove_urls(stem);
    if !has_open_bracket(&stem_clean) {
        tokenize(&stem_clean, &mut pieces);
    } else {
        visit_brackets(&stem_clean, |open, chunk| match open {
            None => tokenize(chunk, &mut pieces),
            Some(ch) => {
                let content = chunk.trim();
                if content.is_empty() {
                    return;
                }
                if ch == '《' {
                    book.get_or_insert_with(|| content.to_string());
                } else if is_year(content) {
                    bracket_year.get_or_insert_with(|| content.to_string());
                } else if let Some(piece) = bracket_piece(content) {
                    pieces.push(piece);
                }
            }
        });
    }

    let (mut words, slots, alias, stop) = title_words(&pieces);
    let mut year = bracket_year;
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

    // A lone small number is an episode number ("05.mp4", "05 4K.mp4").
    if out.episode.is_none()
        && let [only] = words.as_slice()
        && only.len() <= 3
        && let Ok(n) = only.parse::<u32>()
    {
        out.episode = Some(n);
        words.clear();
    }
    // Leading alphabetical filing prefix ("H 好搭档").
    if words.len() >= 2
        && words[0].len() == 1
        && words[0].as_bytes()[0].is_ascii_alphabetic()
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

/// Parses an Arabic or Chinese numeral ("十二", "二十", "两").
pub(super) fn number(s: &str) -> Option<u32> {
    leading_number(s).and_then(|(n, rest)| rest.is_empty().then_some(n))
}

fn leading_number(s: &str) -> Option<(u32, &str)> {
    let n = s.bytes().take_while(u8::is_ascii_digit).count();
    if n > 0 {
        return s[..n].parse().ok().map(|v| (v, &s[n..]));
    }
    let (mut total, mut current, mut end) = (0u32, 0u32, 0);
    for (i, c) in s.char_indices() {
        match c {
            '零' | '〇' => current = 0,
            '一' => current = 1,
            '二' | '两' => current = 2,
            '三' => current = 3,
            '四' => current = 4,
            '五' => current = 5,
            '六' => current = 6,
            '七' => current = 7,
            '八' => current = 8,
            '九' => current = 9,
            '十' | '百' => {
                total += current.max(1) * if c == '十' { 10 } else { 100 };
                current = 0;
            }
            _ => break,
        }
        end = i + c.len_utf8();
    }
    (end > 0).then(|| (total + current, &s[end..]))
}

fn digits(s: &str, min: usize, max: usize) -> Option<(u32, &str)> {
    let n = s.bytes().take_while(u8::is_ascii_digit).count();
    (min..=max)
        .contains(&n)
        .then(|| s[..n].parse().ok().map(|v| (v, &s[n..])))
        .flatten()
}

fn is_year(s: &str) -> bool {
    s.len() == 4 && s.parse::<u32>().is_ok_and(|y| (1900..=2099).contains(&y))
}

fn is_zero_width(c: char) -> bool {
    matches!(
        c,
        '\u{200b}'..='\u{200f}' | '\u{2060}'..='\u{2064}' | '\u{feff}' | '\u{00ad}'
    )
}

/// Drops zero-width chars and converts full-width ASCII/spaces to half-width.
fn clean(raw: &str) -> Cow<'_, str> {
    let needs = !raw.is_ascii()
        && raw.chars().any(|c| {
            is_zero_width(c) || matches!(c, '\u{3000}' | '０'..='９' | 'Ａ'..='Ｚ' | 'ａ'..='ｚ')
        });
    if !needs {
        return Cow::Borrowed(raw.trim());
    }
    let cleaned: String = raw
        .chars()
        .filter(|&c| !is_zero_width(c))
        .map(|c| match c {
            '\u{3000}' => ' ',
            '０'..='９' | 'Ａ'..='Ｚ' | 'ａ'..='ｚ' => {
                char::from_u32(c as u32 - 0xfee0).unwrap_or(c)
            }
            _ => c,
        })
        .collect();
    Cow::Owned(cleaned.trim().to_owned())
}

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

fn find_url_start(s: &str) -> Option<usize> {
    s.as_bytes()
        .windows(4)
        .position(|w| w.eq_ignore_ascii_case(b"www.") || w.eq_ignore_ascii_case(b"http"))
}

fn remove_urls(text: &str) -> Cow<'_, str> {
    let Some(mut at) = find_url_start(text) else {
        return Cow::Borrowed(text);
    };
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    loop {
        out.push_str(&rest[..at]);
        let url = rest[at..]
            .find(|c: char| !(c.is_ascii_alphanumeric() || "./:-_%?=&".contains(c)))
            .unwrap_or(rest.len() - at);
        out.push(' ');
        rest = &rest[at + url..];
        match find_url_start(rest) {
            Some(next) => at = next,
            None => break,
        }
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

/// Visits non-nested plain and bracketed segments without allocating intermediate segment lists.
fn visit_brackets(text: &str, mut visit: impl FnMut(Option<char>, &str)) {
    let mut plain = String::new();
    let mut rest = text;
    while let Some((at, open)) = rest
        .char_indices()
        .find(|(_, c)| BRACKETS.iter().any(|(o, _)| o == c))
    {
        let close = BRACKETS.iter().find(|(o, _)| *o == open).unwrap().1;
        let after = &rest[at + open.len_utf8()..];
        if let Some(end) = after.find(close) {
            plain.push_str(&rest[..at]);
            plain.push(' ');
            if !plain.trim().is_empty() {
                visit(None, &plain);
            }
            plain.clear();
            visit(Some(open), &after[..end]);
            rest = &after[end + close.len_utf8()..];
        } else {
            plain.push_str(&rest[..at + open.len_utf8()]);
            rest = after;
        }
    }
    plain.push_str(rest);
    if !plain.trim().is_empty() {
        visit(None, &plain);
    }
}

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
    let mut raw = Vec::new();
    tokenize(content, &mut raw);
    let words: Vec<String> = raw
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

/// Rejoins single CJK characters separated by dots ("标.准.人").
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

fn tokenize(text: &str, out: &mut Vec<Piece>) {
    let mut current = String::new();
    let mut prev: Option<char> = None;
    let flush = |current: &mut String, out: &mut Vec<Piece>| {
        if current.is_empty() {
            return;
        }
        if current.is_ascii() {
            out.push(Piece::Word(std::mem::take(current)));
        } else {
            out.extend(split_glued(current).into_iter().map(Piece::Word));
            current.clear();
        }
    };
    for (i, c) in text.char_indices() {
        let is_sep = matches!(
            c,
            '.' | '_' | '&' | '+' | ',' | '，' | '、' | '|' | '~' | '!' | '！' | '?' | '？' | '#'
        ) || c.is_whitespace();
        if is_sep {
            if c == '+'
                && current.len() >= 5
                && current[current.len() - 5..].eq_ignore_ascii_case("hdr10")
            {
                current.push(c);
            } else {
                flush(&mut current, out);
            }
        } else if c == '-' {
            let next = text[i + 1..].chars().next();
            if prev.is_some_and(|p| p.is_ascii_alphabetic())
                && next.is_some_and(|n| n.is_ascii_alphabetic())
            {
                current.push(c);
            } else {
                flush(&mut current, out);
                if prev.is_none_or(char::is_whitespace) && next.is_none_or(char::is_whitespace) {
                    out.push(Piece::Dash);
                }
            }
        } else {
            current.push(c);
        }
        prev = Some(c);
    }
    flush(&mut current, out);
}

fn split_glued(word: &str) -> Vec<String> {
    let cut = word.char_indices().map(|(i, _)| i).find(|&i| {
        i > 0
            && (is_cjk_tag(&word[i..])
                || (word[i..].starts_with('第') && cjk_marker(&word[i..]).is_some()))
    });
    let (head, tail) = cut.map_or((word, None), |i| (&word[..i], Some(&word[i..])));
    let mut out = split_latin_tags(head);
    if let Some(tail) = tail {
        out.push(tail.to_string());
    }
    out
}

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
    let mut out = Vec::new();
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

#[derive(Debug, Clone, Copy, PartialEq)]
enum Marker {
    SeasonEpisode(u32, u32),
    Season(u32),
    Episode(u32),
    Part(u32),
    EpisodePrefix,
    SeasonPrefix,
    PartPrefix,
}

fn marker(word: &str) -> Option<Marker> {
    if !word.is_ascii() {
        if let Some(m) = cjk_marker(word) {
            return Some(m);
        }
        return match word {
            "上" | "上集" | "上部" | "上篇" => Some(Marker::Part(1)),
            "中" | "中集" | "中部" | "中篇" => Some(Marker::Part(2)),
            "下" | "下集" | "下部" | "下篇" => Some(Marker::Part(3)),
            _ => None,
        };
    }
    let mut buf = [0u8; 32];
    let owned;
    let lower = match ascii_lower(word, &mut buf) {
        Some(s) => s,
        None => {
            owned = word.to_ascii_lowercase();
            &owned
        }
    };
    match lower {
        "ep" | "episode" => return Some(Marker::EpisodePrefix),
        "season" | "series" => return Some(Marker::SeasonPrefix),
        "part" | "pt" | "cd" | "disc" | "disk" => return Some(Marker::PartPrefix),
        _ => {}
    }
    let multi = |tail: &str| tail.is_empty() || tail.starts_with(['e', '-']);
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
    if let Some((season, rest)) = digits(lower, 1, 2)
        && let Some(rest) = rest.strip_prefix('x')
        && let Some((episode, "")) = digits(rest, 2, 3)
    {
        return Some(Marker::SeasonEpisode(season, episode));
    }
    None
}

fn cjk_marker(word: &str) -> Option<Marker> {
    let (mut season, mut episode, mut part) = (None, None, None);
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

fn numeric(piece: Option<&Piece>) -> Option<u32> {
    match piece {
        Some(Piece::Word(w)) => number(w),
        _ => None,
    }
}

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

fn title_words(pieces: &[Piece]) -> (Vec<String>, Vec<usize>, Option<String>, usize) {
    let mut words = Vec::new();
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
                if matches!(pieces.get(i + 1), Some(Piece::Word(w)) if !is_year(w) && !is_stop(pieces, i + 1))
                {
                    continue;
                }
                if let Some(Piece::Fragment(next)) = pieces.get(i + 1)
                    && has_cjk(fragment) != has_cjk(next)
                {
                    alias = Some(next.clone());
                }
                words.push(fragment.clone());
                return (words, slots, alias, i + 1);
            }
            Piece::Info(_) | Piece::Dash if !words.is_empty() => return (words, slots, alias, i),
            Piece::Info(_) | Piece::Dash => {}
        }
    }
    (words, slots, alias, pieces.len())
}

fn collect_info(pieces: &[Piece], stop: usize, out: &mut ParsedName, year: &mut Option<String>) {
    // (word, after_title, from_bracket, after_dash)
    let mut flat: Vec<(&str, bool, bool, bool)> = Vec::new();
    let mut dash = false;
    for (i, piece) in pieces.iter().enumerate() {
        match piece {
            Piece::Word(w) => {
                flat.push((w, i >= stop, false, dash));
                dash = false;
            }
            Piece::Info(words) => {
                flat.extend(words.iter().map(|w| (w.as_str(), true, true, false)));
                dash = false;
            }
            Piece::Dash => dash = true,
            Piece::Fragment(_) => dash = false,
        }
    }
    let mut dolby = false;
    for (i, &(word, after_title, bracket, after_dash)) in flat.iter().enumerate() {
        let next = flat.get(i + 1).and_then(|n| number(n.0));
        match marker(word) {
            Some(Marker::SeasonEpisode(s, e)) => {
                out.season.get_or_insert(s);
                out.episode.get_or_insert(e);
            }
            Some(Marker::Season(s)) => _ = out.season.get_or_insert(s),
            Some(Marker::Episode(e)) => _ = out.episode.get_or_insert(e),
            Some(Marker::Part(p)) if after_title => _ = out.part.get_or_insert(p),
            Some(Marker::EpisodePrefix) => _ = next.map(|n| out.episode.get_or_insert(n)),
            Some(Marker::SeasonPrefix) => _ = next.map(|n| out.season.get_or_insert(n)),
            Some(Marker::PartPrefix) => _ = next.map(|n| out.part.get_or_insert(n)),
            _ => {}
        }
        if (bracket || after_dash)
            && word.len() <= 4
            && word.bytes().all(|b| b.is_ascii_digit())
            && !is_year(word)
        {
            out.episode.get_or_insert_with(|| word.parse().unwrap_or(0));
        }
        if after_title && is_year(word) && year.is_none() {
            *year = Some(word.to_string());
        }
        if is_extra_word(word) {
            out.extra = true;
        }
        quality(word, &mut out.quality, &mut dolby);
        if is_release_tag(word) || is_cjk_tag(word) {
            out.tagged = true;
        }
    }
}

fn quality(word: &str, q: &mut Quality, dolby: &mut bool) {
    let mut buf = [0u8; 24];
    if let Some(lower) = ascii_lower(word, &mut buf) {
        if let Some(r) = resolution_of(lower) {
            q.resolution = q.resolution.max(r);
        }
        let vision = *dolby && lower == "vision";
        *dolby = lower == "dolby";
        if vision || matches!(lower, "dv" | "dovi") {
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

/// Splits mixed CJK and Latin titles into `(cjk_title_words, Some(latin_alias))` when there is
/// exactly one CJK run and one Latin run with >= 3 ASCII letters.
fn split_languages(words: &[String]) -> (Vec<String>, Option<String>) {
    if !words.iter().any(|w| has_cjk(w)) {
        return (words.to_vec(), None);
    }
    let mut runs: Vec<(bool, Vec<String>)> = Vec::new();
    for w in words {
        let kind = if has_cjk(w) {
            Some(true)
        } else if w.bytes().any(|b| b.is_ascii_alphabetic()) {
            Some(false)
        } else {
            None
        };
        match (kind, runs.last_mut()) {
            (Some(k), Some((last, run))) if *last == k => run.push(w.clone()),
            (Some(k), _) => runs.push((k, vec![w.clone()])),
            (None, Some((_, run))) => run.push(w.clone()),
            (None, None) => runs.push((false, vec![w.clone()])),
        }
    }
    if let [(a, first), (b, second)] = runs.as_slice()
        && a != b
    {
        let (cjk, latin) = if *a { (first, second) } else { (second, first) };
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

fn join_words<S: AsRef<str>>(words: &[S]) -> String {
    let mut out = String::with_capacity(words.iter().map(|w| w.as_ref().len() + 1).sum());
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

fn tidy(title: &str) -> String {
    title
        .trim_matches(|c: char| c.is_whitespace() || "-_.:：,，·~/\\'\"“”".contains(c))
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}
