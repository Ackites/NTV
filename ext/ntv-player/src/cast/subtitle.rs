//! DLNA external subtitle normalization and UTF-8 SRT transcoding.
//!
//! Most DLNA media renderers (Samsung, LG, Sony, Xiaomi, Hisense, Dangbei, LeBo, Kodi, VLC) only display
//! external subtitles when delivered as clean UTF-8 SubRip (`.srt`). This module reuses
//! [`crate::mpv::subtitle::prepare_subtitle_payload`] for bounded gzip decompression (16 MiB cap),
//! CJK/legacy charset detection (`GB18030`/`GBK`/`Big5`/`Shift-JIS`/`EUC-KR`/`UTF-16`/`Windows-1252`),
//! and extensionless format sniffing, then converts `SRT`, `ASS`, `SSA`, `VTT`, `LRC`, `SMI`, and `TTML`
//! into sequential, chronologically ordered UTF-8 `.srt` bytes while rejecting bitmap formats (`SUP`/`IDX`/`SUB`).

use std::fmt::Write as FmtWrite;

use roxmltree::{Document, Node};

use crate::{
    media::{MediaSubtitle, MediaSubtitleFormat},
    mpv::subtitle::{MAX_DECOMPRESSED_SUB_BYTES, is_text_format, prepare_subtitle_payload},
};

/// Default fallback cue duration (ms) when a format (LRC / SMI) provides no explicit end timestamp.
const DEFAULT_CUE_DURATION_MS: u64 = 4_000;

/// Maximum implicit cue duration (ms) when deriving end times from the next LRC / SMI event.
const MAX_IMPLICIT_DURATION_MS: u64 = 15_000;

/// A single normalized subtitle cue ready for SRT serialization.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Cue {
    start_ms: u64,
    end_ms: u64,
    text: String,
}

/// Whether `sub` is a castable external text subtitle (i.e. non-empty URL and not a bitmap format).
pub(crate) fn is_castable_text_subtitle(sub: &MediaSubtitle) -> bool {
    is_text_format(sub.format) && !sub.url.trim().is_empty()
}

/// Parses a lowercase/mixed-case format identifier from JNI/JSON into [`MediaSubtitleFormat`].
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn parse_format_name(raw: &str) -> MediaSubtitleFormat {
    match raw.trim().to_ascii_lowercase().as_str() {
        "srt" => MediaSubtitleFormat::Srt,
        "ass" => MediaSubtitleFormat::Ass,
        "ssa" => MediaSubtitleFormat::Ssa,
        "vtt" => MediaSubtitleFormat::Vtt,
        "sup" => MediaSubtitleFormat::Sup,
        "sub" => MediaSubtitleFormat::Sub,
        "idx" => MediaSubtitleFormat::Idx,
        "smi" | "sami" => MediaSubtitleFormat::Smi,
        "ttml" | "dfxp" => MediaSubtitleFormat::Ttml,
        "lrc" => MediaSubtitleFormat::Lrc,
        _ => MediaSubtitleFormat::Auto,
    }
}

/// Decompresses, normalizes to UTF-8, sniffs, and converts an external subtitle payload into clean UTF-8 `.srt`.
///
/// Returns `Err` for bitmap formats (`sup`, `idx`, `sub`), invalid/oversized payloads, or inputs with zero valid cues.
pub(crate) fn to_srt(
    requested: MediaSubtitleFormat,
    url: &str,
    content_type: Option<&str>,
    raw: &[u8],
) -> Result<Vec<u8>, String> {
    if !is_text_format(requested) {
        return Err("bitmap subtitle format cannot be converted to SRT".to_owned());
    }
    let prepared = prepare_subtitle_payload(requested, url, content_type, raw)?;
    if !is_text_format(prepared.format) {
        return Err("bitmap subtitle format cannot be converted to SRT".to_owned());
    }
    let decoded = String::from_utf8(prepared.bytes)
        .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
    let normalized = normalize_newlines(decoded.trim_start_matches('\u{FEFF}'));

    let cues = match prepared.format {
        MediaSubtitleFormat::Ass | MediaSubtitleFormat::Ssa => parse_ass(&normalized),
        MediaSubtitleFormat::Vtt => parse_vtt(&normalized),
        MediaSubtitleFormat::Lrc => parse_lrc(&normalized),
        MediaSubtitleFormat::Smi => parse_smi(&normalized),
        MediaSubtitleFormat::Ttml => parse_ttml(&normalized),
        MediaSubtitleFormat::Srt | MediaSubtitleFormat::Auto => parse_srt(&normalized),
        MediaSubtitleFormat::Sup | MediaSubtitleFormat::Sub | MediaSubtitleFormat::Idx => {
            return Err("bitmap subtitle format cannot be converted to SRT".to_owned());
        }
    };

    let srt = serialize_srt(&cues);
    if srt.is_empty() {
        return Err("subtitle contains no valid cues".to_owned());
    }
    if srt.len() > MAX_DECOMPRESSED_SUB_BYTES {
        return Err(format!(
            "converted SRT exceeds limit of {MAX_DECOMPRESSED_SUB_BYTES} bytes"
        ));
    }
    Ok(srt.into_bytes())
}

fn normalize_newlines(input: &str) -> String {
    if !input.contains('\r') {
        return input.to_owned();
    }
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push('\n');
        } else {
            out.push(c);
        }
    }
    out
}

fn serialize_srt(cues: &[Cue]) -> String {
    let mut out = String::new();
    let mut index = 1usize;
    for cue in cues {
        let text = clean_multiline(&cue.text);
        if text.is_empty() || cue.end_ms <= cue.start_ms {
            continue;
        }
        if index > 1 {
            out.push('\n');
        }
        let _ = writeln!(out, "{index}");
        let _ = writeln!(
            out,
            "{} --> {}",
            format_srt_timestamp(cue.start_ms),
            format_srt_timestamp(cue.end_ms)
        );
        out.push_str(&text);
        out.push('\n');
        index += 1;
    }
    out
}

fn format_srt_timestamp(ms: u64) -> String {
    let hours = ms / 3_600_000;
    let minutes = (ms / 60_000) % 60;
    let seconds = (ms / 1_000) % 60;
    let millis = ms % 1_000;
    format!("{hours:02}:{minutes:02}:{seconds:02},{millis:03}")
}

fn clean_multiline(text: &str) -> String {
    let mut lines: Vec<&str> = text.lines().map(str::trim).collect();
    while lines.first().is_some_and(|l| l.is_empty()) {
        lines.remove(0);
    }
    while lines.last().is_some_and(|l| l.is_empty()) {
        lines.pop();
    }
    lines.join("\n")
}

// ---------------------------------------------------------------- SRT parser

fn parse_srt(input: &str) -> Vec<Cue> {
    let lines: Vec<&str> = input.lines().collect();
    let mut cues = Vec::new();
    let mut current: Option<(u64, u64, Vec<&str>)> = None;

    for line in lines {
        if let Some((start_ms, end_ms)) = parse_arrow_timing(line) {
            if let Some((s, e, mut body)) = current.take() {
                // Trim trailing blank lines and the numeric sequence index that precedes this new timing line.
                while body.last().is_some_and(|l| l.trim().is_empty()) {
                    body.pop();
                }
                if body.last().is_some_and(|l| is_cue_index(l)) {
                    body.pop();
                }
                push_cleaned_srt_cue(&mut cues, s, e, &body);
            }
            current = Some((start_ms, end_ms, Vec::new()));
        } else if let Some((_, _, ref mut body)) = current {
            body.push(line);
        }
    }
    if let Some((s, e, body)) = current {
        push_cleaned_srt_cue(&mut cues, s, e, &body);
    }
    cues
}

fn push_cleaned_srt_cue(cues: &mut Vec<Cue>, start_ms: u64, end_ms: u64, body: &[&str]) {
    let raw = body.join("\n");
    let stripped = decode_entities(&strip_html_tags(&clean_ass_inline(&raw)));
    let text = clean_multiline(&stripped);
    if !text.is_empty() && end_ms > start_ms {
        cues.push(Cue {
            start_ms,
            end_ms,
            text,
        });
    }
}

fn is_cue_index(line: &str) -> bool {
    let trimmed = line.trim();
    !trimmed.is_empty() && trimmed.bytes().all(|b| b.is_ascii_digit())
}

fn parse_arrow_timing(line: &str) -> Option<(u64, u64)> {
    let (lhs, rhs) = line.split_once("-->")?;
    let start_ms = parse_timestamp_ms(lhs.trim())?;
    let end_token = rhs.split_whitespace().next()?;
    let end_ms = parse_timestamp_ms(end_token)?;
    Some((start_ms, end_ms))
}

// ---------------------------------------------------------------- VTT parser

fn parse_vtt(input: &str) -> Vec<Cue> {
    let mut cues = Vec::new();
    for block in input.split("\n\n") {
        let lines: Vec<&str> = block.lines().collect();
        let Some(first) = lines
            .iter()
            .copied()
            .find(|l| !l.trim().is_empty())
            .map(str::trim)
        else {
            continue;
        };
        if starts_with_ignore_case(first, "WEBVTT")
            || starts_with_ignore_case(first, "NOTE")
            || starts_with_ignore_case(first, "STYLE")
            || starts_with_ignore_case(first, "REGION")
        {
            continue;
        }
        let Some(timing_idx) = lines.iter().position(|l| l.contains("-->")) else {
            continue;
        };
        let Some((start_ms, end_ms)) = parse_arrow_timing(lines[timing_idx]) else {
            continue;
        };
        let raw = lines[timing_idx + 1..].join("\n");
        let cleaned = decode_entities(&strip_html_tags(&raw));
        let text = clean_multiline(&cleaned);
        if !text.is_empty() && end_ms > start_ms {
            cues.push(Cue {
                start_ms,
                end_ms,
                text,
            });
        }
    }
    cues
}

// ---------------------------------------------------------------- ASS / SSA parser

fn parse_ass(input: &str) -> Vec<Cue> {
    let mut in_events = false;
    let mut start_col = 1usize;
    let mut end_col = 2usize;
    let mut text_col = 9usize;
    let mut field_count = 10usize;
    let mut cues = Vec::new();

    for line in input.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with(';') {
            continue;
        }
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            in_events = trimmed.eq_ignore_ascii_case("[Events]");
            continue;
        }
        if in_events && let Some(rest) = strip_prefix_ignore_case(trimmed, "Format:") {
            let cols: Vec<String> = rest
                .split(',')
                .map(|c| c.trim().to_ascii_lowercase())
                .collect();
            if let (Some(s), Some(e), Some(t)) = (
                cols.iter().position(|c| c == "start"),
                cols.iter().position(|c| c == "end"),
                cols.iter().position(|c| c == "text"),
            ) {
                start_col = s;
                end_col = e;
                text_col = t;
                field_count = cols.len();
            }
            continue;
        }
        if let Some(rest) = strip_prefix_ignore_case(trimmed, "Dialogue:") {
            let parts: Vec<&str> = rest.trim_start().splitn(field_count, ',').collect();
            if parts.len() <= start_col.max(end_col).max(text_col) {
                continue;
            }
            let Some(start_ms) = parse_timestamp_ms(parts[start_col].trim()) else {
                continue;
            };
            let Some(end_ms) = parse_timestamp_ms(parts[end_col].trim()) else {
                continue;
            };
            if end_ms <= start_ms {
                continue;
            }
            let text = clean_multiline(&clean_ass_text(parts[text_col]));
            if !text.is_empty() {
                cues.push(Cue {
                    start_ms,
                    end_ms,
                    text,
                });
            }
        }
    }

    // ASS scripts frequently group signs or styles out of chronological order; DLNA renderers expect sorted SRT.
    cues.sort_by_key(|c| (c.start_ms, c.end_ms));
    cues
}

/// Strips `{...}` override tag blocks (skipping vector drawing sections `{\p1}...{\p0}`) and converts
/// `\N`/`\n` to newlines and `\h` to spaces.
fn clean_ass_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    let mut drawing = false;

    while let Some(c) = chars.next() {
        if c == '{' {
            let mut tag_block = String::new();
            for tc in chars.by_ref() {
                if tc == '}' {
                    break;
                }
                tag_block.push(tc);
            }
            if let Some(scale) = ass_drawing_scale(&tag_block) {
                drawing = scale > 0;
            }
            continue;
        }
        if drawing {
            continue;
        }
        if c == '\\' {
            match chars.peek().copied() {
                Some('N' | 'n') => {
                    chars.next();
                    out.push('\n');
                    continue;
                }
                Some('h') => {
                    chars.next();
                    out.push(' ');
                    continue;
                }
                _ => {}
            }
        }
        out.push(c);
    }
    out
}

/// Strips ASS-style `{...}` override blocks sometimes embedded in SRT files without altering normal text.
fn clean_ass_inline(raw: &str) -> String {
    if !raw.contains("{\\") {
        return raw.to_owned();
    }
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '{' && chars.peek() == Some(&'\\') {
            for tc in chars.by_ref() {
                if tc == '}' {
                    break;
                }
            }
            continue;
        }
        out.push(c);
    }
    out
}

/// Returns the last `\p<digits>` drawing-mode scale inside an ASS override block, if any.
fn ass_drawing_scale(block: &str) -> Option<u32> {
    let bytes = block.as_bytes();
    let mut i = 0;
    let mut found = None;
    while i + 2 < bytes.len() {
        if bytes[i] == b'\\' && (bytes[i + 1] == b'p' || bytes[i + 1] == b'P') {
            let start = i + 2;
            if bytes[start].is_ascii_digit() {
                let mut end = start;
                while end < bytes.len() && bytes[end].is_ascii_digit() {
                    end += 1;
                }
                if let Ok(val) = block[start..end].parse::<u32>() {
                    found = Some(val);
                }
                i = end;
                continue;
            }
        }
        i += 1;
    }
    found
}

// ---------------------------------------------------------------- LRC parser

fn parse_lrc(input: &str) -> Vec<Cue> {
    let mut offset_ms: i64 = 0;
    let mut events: Vec<(u64, String)> = Vec::new();

    for line in input.lines() {
        let mut rest = line.trim();
        if rest.is_empty() {
            continue;
        }
        if let Some(inner) = rest.strip_prefix('[').and_then(|s| s.strip_suffix(']'))
            && let Some(off) = strip_prefix_ignore_case(inner.trim(), "offset:")
            && let Ok(parsed) = off.trim().parse::<i64>()
        {
            offset_ms = parsed;
            continue;
        }

        let mut stamps = Vec::new();
        while let Some(after_open) = rest.strip_prefix('[') {
            let Some(close) = after_open.find(']') else {
                break;
            };
            let token = &after_open[..close];
            if let Some(ms) = parse_lrc_timestamp(token) {
                stamps.push(ms);
                rest = &after_open[close + 1..];
            } else {
                break;
            }
        }
        if stamps.is_empty() {
            continue;
        }
        let text = rest.trim().to_owned();
        for ms in stamps {
            let shifted = (ms as i64).saturating_add(offset_ms).max(0) as u64;
            events.push((shifted, text.clone()));
        }
    }

    events.sort_by_key(|(ms, _)| *ms);
    let mut cues = Vec::new();
    for (i, (start_ms, text)) in events.iter().enumerate() {
        if text.is_empty() {
            continue;
        }
        let next_ms = events[i + 1..]
            .iter()
            .find(|(ms, _)| *ms > *start_ms)
            .map(|(ms, _)| *ms);
        let end_ms = match next_ms {
            Some(next) => next.min(start_ms.saturating_add(MAX_IMPLICIT_DURATION_MS)),
            None => start_ms.saturating_add(DEFAULT_CUE_DURATION_MS),
        };
        if end_ms > *start_ms {
            cues.push(Cue {
                start_ms: *start_ms,
                end_ms,
                text: text.clone(),
            });
        }
    }
    cues
}

fn parse_lrc_timestamp(token: &str) -> Option<u64> {
    let (mins_str, sec_part) = token.trim().split_once(':')?;
    if mins_str.is_empty() || !mins_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let mins: u64 = mins_str.parse().ok()?;
    let (secs, millis) = parse_seconds_fraction(sec_part)?;
    Some(mins * 60_000 + secs * 1_000 + millis)
}

// ---------------------------------------------------------------- SMI (SAMI) parser

fn parse_smi(input: &str) -> Vec<Cue> {
    let lower = input.to_ascii_lowercase();
    let mut sync_starts: Vec<(usize, usize, u64)> = Vec::new();
    let mut search_from = 0;

    while let Some(rel) = lower[search_from..].find("<sync") {
        let tag_start = search_from + rel;
        let Some(rel_end) = lower[tag_start..].find('>') else {
            break;
        };
        let tag_end = tag_start + rel_end + 1;
        let tag = &input[tag_start..tag_end];
        if let Some(ms) = parse_smi_start_attr(tag) {
            sync_starts.push((tag_start, tag_end, ms));
        }
        search_from = tag_end;
    }

    let body_end = lower.find("</body").unwrap_or(input.len());
    let mut events: Vec<(u64, String)> = Vec::with_capacity(sync_starts.len());
    for (idx, &(_, content_start, start_ms)) in sync_starts.iter().enumerate() {
        let content_end = sync_starts
            .get(idx + 1)
            .map_or(body_end, |&(next_tag, _, _)| next_tag)
            .min(body_end);
        if content_end < content_start {
            continue;
        }
        let chunk = &input[content_start..content_end];
        let with_breaks = replace_br_tags(chunk);
        let text = clean_multiline(&decode_entities(&strip_html_tags(&with_breaks)));
        events.push((start_ms, text));
    }

    events.sort_by_key(|(ms, _)| *ms);
    let mut cues = Vec::new();
    for (i, (start_ms, text)) in events.iter().enumerate() {
        if text.is_empty() {
            continue;
        }
        let next_ms = events[i + 1..]
            .iter()
            .find(|(ms, _)| *ms > *start_ms)
            .map(|(ms, _)| *ms);
        let end_ms = match next_ms {
            Some(next) => next.min(start_ms.saturating_add(MAX_IMPLICIT_DURATION_MS)),
            None => start_ms.saturating_add(DEFAULT_CUE_DURATION_MS),
        };
        if end_ms > *start_ms {
            cues.push(Cue {
                start_ms: *start_ms,
                end_ms,
                text: text.clone(),
            });
        }
    }
    cues
}

fn parse_smi_start_attr(tag: &str) -> Option<u64> {
    let lower = tag.to_ascii_lowercase();
    let idx = lower.find("start")?;
    let after = tag[idx + 5..].trim_start();
    let after = after.strip_prefix('=')?.trim_start();
    let unquoted = after.strip_prefix(['"', '\'']).unwrap_or(after);
    let digits: String = unquoted
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse().ok()
}

fn replace_br_tags(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'<'
            && let Some(rel_end) = input[i..].find('>')
        {
            let inner = input[i + 1..i + rel_end].trim();
            if inner.eq_ignore_ascii_case("br")
                || inner.eq_ignore_ascii_case("br/")
                || inner.eq_ignore_ascii_case("br /")
            {
                out.push('\n');
                i += rel_end + 1;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap_or('\0');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

// ---------------------------------------------------------------- TTML parser

fn parse_ttml(input: &str) -> Vec<Cue> {
    let Ok(doc) = Document::parse(input) else {
        return Vec::new();
    };
    let tick_rate = doc
        .root_element()
        .attributes()
        .find(|a| a.name() == "tickRate")
        .and_then(|a| a.value().trim().parse::<f64>().ok())
        .filter(|r| r.is_finite() && *r > 0.0)
        .unwrap_or(10_000_000.0);

    let mut cues = Vec::new();
    for node in doc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name().eq_ignore_ascii_case("p"))
    {
        let Some(begin_raw) = node.attribute("begin") else {
            continue;
        };
        let Some(start_ms) = parse_ttml_time(begin_raw, tick_rate) else {
            continue;
        };
        let end_ms = node
            .attribute("end")
            .and_then(|v| parse_ttml_time(v, tick_rate))
            .or_else(|| {
                node.attribute("dur")
                    .and_then(|v| parse_ttml_time(v, tick_rate))
                    .map(|dur| start_ms.saturating_add(dur))
            });
        let Some(end_ms) = end_ms else {
            continue;
        };
        if end_ms <= start_ms {
            continue;
        }
        let mut raw = String::new();
        collect_ttml_text(node, &mut raw);
        let text = clean_multiline(&raw);
        if !text.is_empty() {
            cues.push(Cue {
                start_ms,
                end_ms,
                text,
            });
        }
    }
    cues.sort_by_key(|c| (c.start_ms, c.end_ms));
    cues
}

fn collect_ttml_text(node: Node<'_, '_>, out: &mut String) {
    for child in node.children() {
        if child.is_text() {
            if let Some(t) = child.text() {
                out.push_str(t);
            }
        } else if child.is_element() {
            if child.tag_name().name().eq_ignore_ascii_case("br") {
                out.push('\n');
            } else {
                collect_ttml_text(child, out);
            }
        }
    }
}

fn parse_ttml_time(raw: &str, tick_rate: f64) -> Option<u64> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    if let Some(ms) = parse_timestamp_ms(s) {
        return Some(ms);
    }
    // Clock with frame suffix: HH:MM:SS:FF (default 30 fps)
    let colons: Vec<&str> = s.split(':').collect();
    if colons.len() == 4
        && let (Ok(h), Ok(m), Ok(sec), Ok(frames)) = (
            colons[0].parse::<u64>(),
            colons[1].parse::<u64>(),
            colons[2].parse::<u64>(),
            colons[3].parse::<u64>(),
        )
    {
        let frame_ms = (frames * 1_000) / 30;
        return Some(h * 3_600_000 + m * 60_000 + sec * 1_000 + frame_ms);
    }
    // Offset-time expressions: `12.5s`, `500ms`, `2m`, `1h`, `10000000t`
    if let Some(num) = s.strip_suffix("ms") {
        let v = num.trim().parse::<f64>().ok()?;
        return (v.is_finite() && v >= 0.0).then_some(v.round() as u64);
    }
    if let Some(num) = s.strip_suffix('s') {
        let v = num.trim().parse::<f64>().ok()?;
        return (v.is_finite() && v >= 0.0).then_some((v * 1_000.0).round() as u64);
    }
    if let Some(num) = s.strip_suffix('m') {
        let v = num.trim().parse::<f64>().ok()?;
        return (v.is_finite() && v >= 0.0).then_some((v * 60_000.0).round() as u64);
    }
    if let Some(num) = s.strip_suffix('h') {
        let v = num.trim().parse::<f64>().ok()?;
        return (v.is_finite() && v >= 0.0).then_some((v * 3_600_000.0).round() as u64);
    }
    if let Some(num) = s.strip_suffix('t') {
        let v = num.trim().parse::<f64>().ok()?;
        return (v.is_finite() && v >= 0.0).then_some(((v / tick_rate) * 1_000.0).round() as u64);
    }
    None
}

// ---------------------------------------------------------------- Shared timestamp & text helpers

/// Parses `HH:MM:SS,mmm`, `H:MM:SS.cc`, `MM:SS.mmm`, or `HH:MM:SS` into milliseconds.
fn parse_timestamp_ms(raw: &str) -> Option<u64> {
    let parts: Vec<&str> = raw.trim().split(':').collect();
    match parts.as_slice() {
        [h_s, m_s, sec_part] => {
            let h: u64 = h_s.parse().ok()?;
            let m: u64 = m_s.parse().ok()?;
            let (s, ms) = parse_seconds_fraction(sec_part)?;
            Some(h * 3_600_000 + m * 60_000 + s * 1_000 + ms)
        }
        [m_s, sec_part] => {
            let m: u64 = m_s.parse().ok()?;
            let (s, ms) = parse_seconds_fraction(sec_part)?;
            Some(m * 60_000 + s * 1_000 + ms)
        }
        _ => None,
    }
}

/// Parses `SS`, `SS.c`, `SS.cc`, `SS.mmm`, or `SS,mmm` into `(seconds, millis)`.
fn parse_seconds_fraction(part: &str) -> Option<(u64, u64)> {
    let trimmed = part.trim();
    if let Some((sec_s, frac_s)) = trimmed.split_once(['.', ',']) {
        let secs: u64 = sec_s.parse().ok()?;
        if frac_s.is_empty() || !frac_s.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let ms = match frac_s.len() {
            1 => frac_s.parse::<u64>().ok()? * 100,
            2 => frac_s.parse::<u64>().ok()? * 10,
            _ => frac_s[..3].parse::<u64>().ok()?,
        };
        Some((secs, ms))
    } else {
        let secs: u64 = trimmed.parse().ok()?;
        Some((secs, 0))
    }
}

/// Strips HTML/VTT tags (`<tag ...>`, `</tag>`, `<00:01:02.000>`) while leaving plain `<` math comparisons intact.
fn strip_html_tags(input: &str) -> String {
    if !input.contains('<') {
        return input.to_owned();
    }
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '<'
            && chars
                .peek()
                .is_some_and(|n| n.is_ascii_alphabetic() || *n == '/' || n.is_ascii_digit())
        {
            let mut closed = false;
            let mut skipped = String::new();
            for tc in chars.by_ref() {
                if tc == '>' {
                    closed = true;
                    break;
                }
                skipped.push(tc);
            }
            if !closed {
                out.push('<');
                out.push_str(&skipped);
            }
            continue;
        }
        out.push(c);
    }
    out
}

fn decode_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_owned();
    }
    input
        .replace("&nbsp;", " ")
        .replace("&NBSP;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

fn starts_with_ignore_case(s: &str, prefix: &str) -> bool {
    s.get(..prefix.len())
        .is_some_and(|head| head.eq_ignore_ascii_case(prefix))
}

fn strip_prefix_ignore_case<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    starts_with_ignore_case(s, prefix).then(|| &s[prefix.len()..])
}

#[cfg(test)]
mod tests {
    use super::*;
    use encoding_rs::GB18030;
    use flate2::{Compression, write::GzEncoder};
    use std::io::Write;

    fn gzip_bytes(input: &[u8]) -> Vec<u8> {
        let mut enc = GzEncoder::new(Vec::new(), Compression::fast());
        enc.write_all(input).unwrap();
        enc.finish().unwrap()
    }

    #[test]
    fn converts_ass_stripping_tags_drawings_and_sorting_chronologically() {
        let ass = "\u{FEFF}[Script Info]\r\nScriptType: v4.00+\r\n\r\n[V4+ Styles]\r\nFormat: Name, Fontname\r\n\r\n[Events]\r\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\r\nDialogue: 0,0:00:05.50,0:00:08.25,Default,,0,0,0,,{\\an8\\pos(320,50)}Second line\\Nwith break, and comma\r\nDialogue: 0,0:00:01.00,0:00:03.50,Default,,0,0,0,,{\\b1}First\\hline\\nnext\r\nDialogue: 0,0:00:02.00,0:00:04.00,Signs,,0,0,0,,{\\p1}m 0 0 l 100 0 100 100{\\p0}\r\nDialogue: 0,0:00:09.00,0:00:11.00,Signs,,0,0,0,,Keep{\\p1}m 0 0 l 10 10{\\p0} text\r\n";
        let srt = String::from_utf8(
            to_srt(
                MediaSubtitleFormat::Ass,
                "https://drive.example/sub",
                None,
                ass.as_bytes(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            srt,
            "1\n00:00:01,000 --> 00:00:03,500\nFirst line\nnext\n\n\
             2\n00:00:05,500 --> 00:00:08,250\nSecond line\nwith break, and comma\n\n\
             3\n00:00:09,000 --> 00:00:11,000\nKeep text\n"
        );
    }

    #[test]
    fn converts_ssa_v4_with_custom_format_columns() {
        let ssa = "[Script Info]\nScriptType: v4.00\n\n[V4 Styles]\n\n[Events]\nFormat: Marked, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: Marked=0,0:01:02.30,0:01:05.00,Default,,0,0,0,,{\\i1}Classic SSA\\N字幕\n";
        let srt = String::from_utf8(
            to_srt(
                MediaSubtitleFormat::Auto,
                "https://drive.example/dl?id=1",
                None,
                ssa.as_bytes(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(srt, "1\n00:01:02,300 --> 00:01:05,000\nClassic SSA\n字幕\n");
    }

    #[test]
    fn converts_webvtt_with_short_timestamps_notes_and_cue_tags() {
        let vtt = "WEBVTT - Demo\n\nSTYLE\n::cue { color: white; }\n\nNOTE this is ignored\n\nintro\n00:01.250 --> 00:04.500 align:middle line:90%\n<v Alice><c.yellow>Hello &amp; welcome!</c></v>\n\n01:02:03.050 --> 01:02:06.100\nLine 1\n<01:02:04.000>Line 2 &lt;3\n";
        let srt = String::from_utf8(
            to_srt(
                MediaSubtitleFormat::Auto,
                "https://subs.example/1",
                None,
                vtt.as_bytes(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            srt,
            "1\n00:00:01,250 --> 00:00:04,500\nHello & welcome!\n\n\
             2\n01:02:03,050 --> 01:02:06,100\nLine 1\nLine 2 <3\n"
        );
    }

    #[test]
    fn converts_lrc_with_multi_stamps_and_clear_lines() {
        let lrc = "[ti:Theme]\n[00:01.50][00:10.00]Chorus line\n[00:04.00]\n[00:05.25]Verse line\n";
        let srt = String::from_utf8(
            to_srt(
                MediaSubtitleFormat::Auto,
                "https://subs.example/2",
                None,
                lrc.as_bytes(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            srt,
            "1\n00:00:01,500 --> 00:00:04,000\nChorus line\n\n\
             2\n00:00:05,250 --> 00:00:10,000\nVerse line\n\n\
             3\n00:00:10,000 --> 00:00:14,000\nChorus line\n"
        );
    }

    #[test]
    fn converts_smi_and_ttml_into_clean_srt() {
        let smi = "<SAMI><BODY><SYNC Start=1000><P Class=ZH>第一行<br/>第二行</P><SYNC Start=3500><P>&nbsp;</P><SYNC Start=5000><P>结束</P></BODY></SAMI>";
        let smi_srt = String::from_utf8(
            to_srt(
                MediaSubtitleFormat::Auto,
                "https://subs.example/3",
                None,
                smi.as_bytes(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            smi_srt,
            "1\n00:00:01,000 --> 00:00:03,500\n第一行\n第二行\n\n\
             2\n00:00:05,000 --> 00:00:09,000\n结束\n"
        );

        let ttml = r#"<?xml version="1.0" encoding="utf-8"?><tt xmlns="http://www.w3.org/ns/ttml"><body><div><p begin="00:00:01.500" end="00:00:04.000">Hello<br/>World</p><p begin="5s" dur="2.5s">Timed</p></div></body></tt>"#;
        let ttml_srt = String::from_utf8(
            to_srt(
                MediaSubtitleFormat::Auto,
                "https://subs.example/4",
                None,
                ttml.as_bytes(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            ttml_srt,
            "1\n00:00:01,500 --> 00:00:04,000\nHello\nWorld\n\n\
             2\n00:00:05,000 --> 00:00:07,500\nTimed\n"
        );
    }

    #[test]
    fn normalizes_gbk_utf16_and_gzipped_subtitles_to_utf8_srt() {
        let zh_ass = "[Script Info]\nScriptType: v4.00+\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:05.00,Default,,0,0,0,,我们今天去电影院看一部非常经典的电影，这真的是太好了！\n";
        let (gbk, _, had_err) = GB18030.encode(zh_ass);
        assert!(!had_err);
        let gz_gbk = gzip_bytes(&gbk);
        let out = String::from_utf8(
            to_srt(
                MediaSubtitleFormat::Auto,
                "https://pan.quark.cn/download?id=1",
                Some("application/octet-stream"),
                &gz_gbk,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            out,
            "1\n00:00:01,000 --> 00:00:05,000\n我们今天去电影院看一部非常经典的电影，这真的是太好了！\n"
        );

        // UTF-16 LE SRT with dot separator and HTML font tags -> clean UTF-8 SRT.
        let utf16_srt =
            "9\r\n00:00:02.500 --> 00:00:06.000\r\n<font color=\"#ffff00\">中文字幕</font>\r\n";
        let mut le = vec![0xFF, 0xFE];
        for unit in utf16_srt.encode_utf16() {
            le.extend_from_slice(&unit.to_le_bytes());
        }
        let out16 = String::from_utf8(
            to_srt(
                MediaSubtitleFormat::Auto,
                "https://nas.local/movie.srt",
                None,
                &le,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(out16, "1\n00:00:02,500 --> 00:00:06,000\n中文字幕\n");
    }

    #[test]
    fn rejects_bitmap_subtitles_and_empty_inputs() {
        let pgs = b"PG\x00\x00\x00\x00\x00\x00\x00\x00\x16\x00\x00";
        assert!(to_srt(MediaSubtitleFormat::Sup, "https://a/b.sup", None, pgs).is_err());
        assert!(to_srt(MediaSubtitleFormat::Auto, "https://a/dl", None, pgs).is_err());
        let vobsub = b"# VobSub index file, v7 (do not modify this line!)\nsize: 1920x1080\n";
        assert!(to_srt(MediaSubtitleFormat::Idx, "https://a/b.idx", None, vobsub).is_err());
        assert!(to_srt(MediaSubtitleFormat::Auto, "https://a/dl", None, vobsub).is_err());
        assert!(to_srt(MediaSubtitleFormat::Sub, "https://a/b.sub", None, b"raw").is_err());
        assert!(
            to_srt(
                MediaSubtitleFormat::Srt,
                "https://a/empty.srt",
                None,
                b"   \n"
            )
            .is_err()
        );
    }

    #[test]
    fn handles_multibyte_cjk_lines_without_utf8_boundary_panics() {
        // VTT cue with a 6-byte CJK identifier ("你好") checked against 4-byte "NOTE" / 6-byte "WEBVTT".
        let vtt = "WEBVTT\n\n你好\n00:00:01.000 --> 00:00:03.000\n中文字幕\n";
        let vtt_out = String::from_utf8(
            to_srt(
                MediaSubtitleFormat::Auto,
                "https://nas.local/电影.s",
                None,
                vtt.as_bytes(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(vtt_out, "1\n00:00:01,000 --> 00:00:03,000\n中文字幕\n");

        // ASS script containing CJK comment/metadata lines whose byte offsets cross 7-byte "Format:" / 9-byte "Dialogue:".
        let ass = "[Script Info]\nScriptType: v4.00+\n[Events]\n字幕组说明\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,正常对白\n";
        let ass_out = String::from_utf8(
            to_srt(
                MediaSubtitleFormat::Auto,
                "https://nas.local/电影",
                None,
                ass.as_bytes(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(ass_out, "1\n00:00:01,000 --> 00:00:03,000\n正常对白\n");

        // LRC with CJK metadata tag "[作者:测试]" (7-byte "offset:" lands mid-char) and CJK lyric crossing byte 19 ("# vobsub index file").
        let lrc = "[00:00.50]这是一首很好听的中文歌\n[作者:测试]\n[00:03.00]第二句\n";
        let lrc_out = String::from_utf8(
            to_srt(
                MediaSubtitleFormat::Auto,
                "https://nas.local/歌曲",
                None,
                lrc.as_bytes(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            lrc_out,
            "1\n00:00:00,500 --> 00:00:03,000\n这是一首很好听的中文歌\n\n\
             2\n00:00:03,000 --> 00:00:07,000\n第二句\n"
        );
    }
}
