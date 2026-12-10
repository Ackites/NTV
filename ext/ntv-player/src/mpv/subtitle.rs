//! External subtitle classification, gzip decompression, format sniffing, VobSub companion URL
//! resolution, and character-set normalization to UTF-8.
//!
//! Prebuilt `libmpv` AARs compiled without `libiconv` / `uchardet` expect UTF-8 text subtitles. Normalizing
//! external text subtitles (`.srt`, `.ass`, `.ssa`, `.vtt`, `.smi`, `.ttml`, `.lrc`) to UTF-8 in Rust guarantees
//! reliable CJK rendering (GB18030/GBK, Big5, Shift-JIS, EUC-KR, UTF-16 LE/BE) across both prebuilt and CI AARs,
//! while bitmap subtitles (`.sup`, `.sub`, `.idx`) are passed through untouched.

use std::io::Read;

use encoding_rs::{BIG5, EUC_KR, Encoding, GB18030, SHIFT_JIS, UTF_16BE, UTF_16LE, WINDOWS_1252};
use flate2::read::GzDecoder;

use crate::media::MediaSubtitleFormat;

/// Maximum bytes to inspect when scoring candidate legacy character encodings.
const DETECT_SAMPLE_BYTES: usize = 16 * 1024;

/// Strict upper bound (16 MiB) on decompressed subtitle payloads to reject zip-bombs.
pub(crate) const MAX_DECOMPRESSED_SUB_BYTES: usize = 16 * 1024 * 1024;

/// Maximum UTF-8 bytes inspected when sniffing subtitle format from text content.
const SNIFF_SAMPLE_BYTES: usize = 4 * 1024;

/// Decompressed, normalized, and format-resolved external subtitle payload ready for `libmpv` `sub-add`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PreparedSubtitle {
    pub(crate) format: MediaSubtitleFormat,
    pub(crate) bytes: Vec<u8>,
}

/// High-frequency Simplified Chinese characters (distinctive of GBK / GB18030).
const COMMON_SIMPLIFIED: &str = "的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十三之进着等部度家电力里如水化高自二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此变条只没结解问意建月公无系军很情者最立代想已通并提直题党程展五果料象员革位入常文总次品式活设及管特件长求老头基资边流路级少图山统接知较将组见计别她手角期根论运农指几九区强放决西被干做必战先回则任取据处队南给色光门即保治北造百规热领七海口东导器压志世金增争济阶油思术极交受联什认六共权收证改清己美再采转更单风切打白教速花带安场身车例真务具万每目至达走积示议声报斗完类八离华名确才科张信马节话米整空元况今集温传土许步群广石记需段研界拉林律叫且究观越织装影算低持音众书布复容儿须际商非验连断深难近矿千周委素技备半办青省列习响约支般史感劳便团往酸历市克何除消构府称太准精值号率族维划选标写存候毛亲快效斯院查江型眼王按格养易置派层片始却专状育厂京识适属圆包火住调满县局照参红细引听该铁价严";

/// High-frequency Traditional Chinese characters (distinctive of Big5).
const COMMON_TRADITIONAL: &str = "的是不在了有和人這中大為上個國我以要他時來用們生到作地於出就分對成會可主發年動同工也能下過子說產種面而方後多定行學法所民得經十三之進著等部度家電力里如水化高自二理起小物現實加量都兩體制機當使點從業本去把性好應開它合還因由其些然前外天政四日那社義事平形相全表間樣與關各重新線內數正心反你明看原又麼利比或但質氣第向道命此變條只沒結解問意建月公無系軍很情者最立代想已通並提直題黨程展五果料象員革位入常文總次品式活設及管特件長求老頭基資邊流路級少圖山統接知較將組見計別她手角期根論運農指幾九區強放決西被幹做必戰先回則任取據處隊南給色光門即保治北造百規熱領七海口東導器壓志世金增爭濟階油思術極交受聯什認六共權收證改清己美再采轉更單風切打白教速花帶安場身車例真務具萬每目至達走積示議聲報斗完類八離華名確才科張信馬節話米整空元況今集溫傳土許步群廣石記需段研界拉林律叫且究觀越織裝影算低持音眾書布復容兒須際商非驗連斷深難近礦千周委素技備半辦青省列習響約支般史感勞便團往酸歷市克何除消構府稱太準精值號率族維劃選標寫存候毛親快效斯院查江型眼王按格養易置派層片始卻專狀育廠京識適屬圓包火住調滿縣局照參紅細引聽該鐵價嚴";

/// High-frequency modern Korean Hangul syllables (KS X 1001) to distinguish genuine EUC-KR from Shift-JIS lead bytes
/// (`0x81..0xA0`) which WHATWG EUC-KR/CP949 decodes into rare archaic Hangul syllables.
const COMMON_KOREAN: &str = "이가는을를에의도다한하서로고어지자사기리시니아여보들그우것수주일오대정인제나해말있없안되네오늘영화요합니습안녕하세정말재미있이야기입보러갈까같때문그리사람생각마음시간세상사랑우리당신";

/// Standard full-width CJK punctuation shared across Chinese and Japanese subtitles.
const CJK_PUNCTUATION: &str = "，。！？、“”‘’：；（）【】《》—…·「」『』";

/// Whether `format` is a text (or auto-sniffed) subtitle format whose encoding should be normalized to UTF-8.
pub(crate) fn is_text_format(format: MediaSubtitleFormat) -> bool {
    matches!(
        format,
        MediaSubtitleFormat::Auto
            | MediaSubtitleFormat::Srt
            | MediaSubtitleFormat::Ass
            | MediaSubtitleFormat::Ssa
            | MediaSubtitleFormat::Vtt
            | MediaSubtitleFormat::Smi
            | MediaSubtitleFormat::Ttml
            | MediaSubtitleFormat::Lrc
    )
}

/// Canonical lowercase filename extension for `format` when writing cached subtitle files for libmpv.
pub(crate) fn file_extension(format: MediaSubtitleFormat) -> &'static str {
    match format {
        MediaSubtitleFormat::Auto | MediaSubtitleFormat::Srt => "srt",
        MediaSubtitleFormat::Ass => "ass",
        MediaSubtitleFormat::Ssa => "ssa",
        MediaSubtitleFormat::Vtt => "vtt",
        MediaSubtitleFormat::Sup => "sup",
        MediaSubtitleFormat::Sub => "sub",
        MediaSubtitleFormat::Idx => "idx",
        MediaSubtitleFormat::Smi => "smi",
        MediaSubtitleFormat::Ttml => "ttml",
        MediaSubtitleFormat::Lrc => "lrc",
    }
}

/// Transparently decompresses gzip payloads (`\x1f\x8b`) via [`GzDecoder`] with a strict `max_bytes` cap.
///
/// Non-gzip inputs pass through unchanged provided they do not exceed `max_bytes`.
pub(crate) fn decompress_if_gzip(bytes: &[u8], max_bytes: usize) -> Result<Vec<u8>, String> {
    if bytes.len() >= 2 && bytes[0] == 0x1F && bytes[1] == 0x8B {
        let limit = (max_bytes as u64).saturating_add(1);
        let mut decoder = GzDecoder::new(bytes).take(limit);
        let mut out = Vec::new();
        decoder
            .read_to_end(&mut out)
            .map_err(|e| format!("invalid gzip subtitle payload: {e}"))?;
        if out.len() > max_bytes {
            return Err(format!(
                "decompressed subtitle exceeds limit of {max_bytes} bytes"
            ));
        }
        return Ok(out);
    }
    if bytes.len() > max_bytes {
        return Err(format!("subtitle exceeds limit of {max_bytes} bytes"));
    }
    Ok(bytes.to_vec())
}

/// Sniffs subtitle format when `requested == MediaSubtitleFormat::Auto` using HTTP `Content-Type`,
/// decoded subtitle text signatures (`WEBVTT`, `[Script Info]`, `<tt`, `<SAMI`, `-->`, `[00:`),
/// and URL path extension (stripping trailing `.gz`).
pub(crate) fn sniff_format(
    requested: MediaSubtitleFormat,
    url: &str,
    content_type: Option<&str>,
    decoded_text: &str,
) -> MediaSubtitleFormat {
    if requested != MediaSubtitleFormat::Auto {
        return requested;
    }
    if let Some(fmt) = format_from_content_type(content_type, decoded_text) {
        return fmt;
    }
    if let Some(fmt) = format_from_text(decoded_text) {
        return fmt;
    }
    if let Some(fmt) = format_from_url(url) {
        return fmt;
    }
    MediaSubtitleFormat::Srt
}

/// Decompresses gzip (capped at 16 MiB), normalizes text encodings to UTF-8, and resolves `"auto"` format.
pub(crate) fn prepare_subtitle_payload(
    requested: MediaSubtitleFormat,
    url: &str,
    content_type: Option<&str>,
    raw: &[u8],
) -> Result<PreparedSubtitle, String> {
    if !is_text_format(requested) {
        return Ok(PreparedSubtitle {
            format: requested,
            bytes: raw.to_vec(),
        });
    }
    let decompressed = decompress_if_gzip(raw, MAX_DECOMPRESSED_SUB_BYTES)?;
    if requested == MediaSubtitleFormat::Auto && is_pgs_binary(&decompressed) {
        return Ok(PreparedSubtitle {
            format: MediaSubtitleFormat::Sup,
            bytes: decompressed,
        });
    }
    let utf8 = normalize_to_utf8(&decompressed);
    let text = std::str::from_utf8(&utf8).unwrap_or("");
    let format = sniff_format(requested, url, content_type, text);
    Ok(PreparedSubtitle {
        format,
        bytes: utf8,
    })
}

fn is_pgs_binary(bytes: &[u8]) -> bool {
    // Blu-ray PGS (.sup) packets always begin with magic "PG" (`0x50 0x47`) followed by binary PTS/DTS/type fields.
    bytes.len() >= 13
        && bytes[0] == b'P'
        && bytes[1] == b'G'
        && matches!(bytes[10], 0x14 | 0x15 | 0x16 | 0x17 | 0x80)
}

fn format_from_content_type(
    content_type: Option<&str>,
    decoded_text: &str,
) -> Option<MediaSubtitleFormat> {
    let mime = content_type?.split(';').next()?.trim().to_ascii_lowercase();
    match mime.as_str() {
        "text/vtt" => Some(MediaSubtitleFormat::Vtt),
        "application/x-subrip" | "text/srt" | "application/x-srt" => Some(MediaSubtitleFormat::Srt),
        "text/x-ass" | "application/x-ass" => Some(MediaSubtitleFormat::Ass),
        "text/x-ssa" | "application/x-ssa" => {
            if contains_ignore_case(decoded_text, "[v4+ styles]") {
                Some(MediaSubtitleFormat::Ass)
            } else {
                Some(MediaSubtitleFormat::Ssa)
            }
        }
        "application/ttml+xml" | "application/xml+ttml" | "text/ttml" => {
            Some(MediaSubtitleFormat::Ttml)
        }
        "application/x-sami" | "application/smil" | "text/sami" => Some(MediaSubtitleFormat::Smi),
        "text/x-lrc" | "application/lrc" => Some(MediaSubtitleFormat::Lrc),
        "application/pgs" => Some(MediaSubtitleFormat::Sup),
        "application/vobsub" => Some(MediaSubtitleFormat::Idx),
        _ => None,
    }
}

fn format_from_text(decoded_text: &str) -> Option<MediaSubtitleFormat> {
    let end = floor_char_boundary(decoded_text, SNIFF_SAMPLE_BYTES);
    let sample = decoded_text[..end]
        .trim_start_matches('\u{FEFF}')
        .trim_start();
    if sample.is_empty() {
        return None;
    }
    if sample
        .get(..6)
        .is_some_and(|head| head.eq_ignore_ascii_case("WEBVTT"))
        && sample[6..]
            .chars()
            .next()
            .is_none_or(|c| c.is_ascii_whitespace() || c == '-')
    {
        return Some(MediaSubtitleFormat::Vtt);
    }
    if contains_ignore_case(sample, "[script info]")
        || contains_ignore_case(sample, "[v4+ styles]")
        || contains_ignore_case(sample, "[v4 styles]")
    {
        if contains_ignore_case(sample, "[v4 styles]")
            && !contains_ignore_case(sample, "[v4+ styles]")
        {
            return Some(MediaSubtitleFormat::Ssa);
        }
        return Some(MediaSubtitleFormat::Ass);
    }
    if has_ttml_tag(sample) || contains_ignore_case(sample, "http://www.w3.org/ns/ttml") {
        return Some(MediaSubtitleFormat::Ttml);
    }
    if contains_ignore_case(sample, "<sami") {
        return Some(MediaSubtitleFormat::Smi);
    }
    if sample
        .get(..19)
        .is_some_and(|head| head.eq_ignore_ascii_case("# vobsub index file"))
    {
        return Some(MediaSubtitleFormat::Idx);
    }
    if sample.contains("-->") {
        return Some(MediaSubtitleFormat::Srt);
    }
    if has_lrc_timestamp(sample) {
        return Some(MediaSubtitleFormat::Lrc);
    }
    None
}

fn has_ttml_tag(sample: &str) -> bool {
    let lower = sample.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    for (idx, _) in lower.match_indices("<tt") {
        let after = bytes.get(idx + 3).copied();
        if matches!(
            after,
            Some(b' ' | b'\t' | b'\r' | b'\n' | b'>' | b':') | None
        ) {
            return true;
        }
    }
    false
}

fn has_lrc_timestamp(sample: &str) -> bool {
    sample.lines().take(32).any(|line| {
        let b = line.trim_start().as_bytes();
        b.len() >= 6
            && b[0] == b'['
            && b[1].is_ascii_digit()
            && b[2].is_ascii_digit()
            && b[3] == b':'
            && b[4].is_ascii_digit()
            && b[5].is_ascii_digit()
    })
}

fn format_from_url(url: &str) -> Option<MediaSubtitleFormat> {
    let path = url.split(['?', '#']).next().unwrap_or("");
    let file = path.rsplit('/').next().unwrap_or("");
    let stripped = if file.len() > 3
        && file
            .get(file.len() - 3..)
            .is_some_and(|tail| tail.eq_ignore_ascii_case(".gz"))
    {
        &file[..file.len() - 3]
    } else {
        file
    };
    let (stem, ext) = stripped.rsplit_once('.')?;
    if stem.is_empty() {
        return None;
    }
    match ext.to_ascii_lowercase().as_str() {
        "srt" => Some(MediaSubtitleFormat::Srt),
        "vtt" => Some(MediaSubtitleFormat::Vtt),
        "ass" => Some(MediaSubtitleFormat::Ass),
        "ssa" => Some(MediaSubtitleFormat::Ssa),
        "ttml" | "dfxp" => Some(MediaSubtitleFormat::Ttml),
        "smi" | "sami" => Some(MediaSubtitleFormat::Smi),
        "lrc" => Some(MediaSubtitleFormat::Lrc),
        "sup" => Some(MediaSubtitleFormat::Sup),
        "idx" => Some(MediaSubtitleFormat::Idx),
        "sub" => Some(MediaSubtitleFormat::Sub),
        _ => None,
    }
}

fn contains_ignore_case(haystack: &str, needle_lower: &str) -> bool {
    let needle = needle_lower.as_bytes();
    haystack
        .as_bytes()
        .windows(needle.len())
        .any(|w| w.eq_ignore_ascii_case(needle))
}

fn floor_char_boundary(s: &str, max_bytes: usize) -> usize {
    if max_bytes >= s.len() {
        return s.len();
    }
    let mut i = max_bytes;
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

/// Derives the sibling `.sub` URL for a VobSub `.idx` index URL, preserving any query or fragment.
/// Returns `None` if `idx_url` does not end with `.idx` (case-insensitive) in its path component.
pub(crate) fn vobsub_companion_url(idx_url: &str) -> Option<String> {
    let split = idx_url.find(['?', '#']).unwrap_or(idx_url.len());
    let (path, suffix) = idx_url.split_at(split);
    if path.len() < 4
        || !path
            .get(path.len() - 4..)
            .is_some_and(|tail| tail.eq_ignore_ascii_case(".idx"))
    {
        return None;
    }
    let ext = if path[path.len() - 3..]
        .chars()
        .all(|c| c.is_ascii_uppercase())
    {
        ".SUB"
    } else {
        ".sub"
    };
    Some(format!("{}{}{}", &path[..path.len() - 4], ext, suffix))
}

/// Converts raw external text subtitle bytes into clean UTF-8 (without a leading BOM).
///
/// Detection order:
/// 1. Explicit UTF-8 / UTF-16 LE / UTF-16 BE BOM.
/// 2. Valid BOM-less UTF-8 (zero-copy check; returned as UTF-8 bytes directly).
/// 3. BOM-less UTF-16 LE / BE heuristic (NUL-byte periodicity in ASCII subtitle structure).
/// 4. Scored decoding across GB18030 (superset of GBK/GB2312), Big5, Shift-JIS, EUC-KR, and Windows-1252.
pub(crate) fn normalize_to_utf8(bytes: &[u8]) -> Vec<u8> {
    if bytes.is_empty() {
        return Vec::new();
    }
    // 1. Explicit BOMs
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        if std::str::from_utf8(rest).is_ok() {
            return rest.to_vec();
        }
    } else if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        let (decoded, _) = UTF_16LE.decode_without_bom_handling(rest);
        return decoded.into_owned().into_bytes();
    } else if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        let (decoded, _) = UTF_16BE.decode_without_bom_handling(rest);
        return decoded.into_owned().into_bytes();
    }

    // 2. BOM-less UTF-16 check BEFORE UTF-8 (ASCII with interleaved NUL bytes is technically valid UTF-8!)
    if let Some(utf16) = detect_bomless_utf16(bytes) {
        let (decoded, _) = utf16.decode_without_bom_handling(bytes);
        return decoded.into_owned().into_bytes();
    }

    // 3. Valid UTF-8 fast path
    if std::str::from_utf8(bytes).is_ok() {
        return bytes.to_vec();
    }

    // 4. Score legacy encodings on a representative sample, then decode the full buffer once
    let encoding = detect_legacy_encoding(bytes);
    let (decoded, _) = encoding.decode_without_bom_handling(bytes);
    decoded.into_owned().into_bytes()
}

/// Detects BOM-less UTF-16 LE or BE by inspecting NUL byte periodicity in the leading 512 bytes.
fn detect_bomless_utf16(bytes: &[u8]) -> Option<&'static Encoding> {
    let sample_len = (bytes.len().min(512)) & !1;
    if sample_len < 8 {
        return None;
    }
    let mut even_nuls = 0usize;
    let mut odd_nuls = 0usize;
    let (pairs_slice, _) = bytes[..sample_len].as_chunks::<2>();
    for chunk in pairs_slice {
        if chunk[0] == 0 && chunk[1] != 0 {
            even_nuls += 1;
        } else if chunk[1] == 0 && chunk[0] != 0 {
            odd_nuls += 1;
        }
    }
    let pairs = sample_len / 2;
    if odd_nuls * 4 >= pairs && odd_nuls >= even_nuls * 3 {
        Some(UTF_16LE)
    } else if even_nuls * 4 >= pairs && even_nuls >= odd_nuls * 3 {
        Some(UTF_16BE)
    } else {
        None
    }
}

/// Picks the most likely legacy encoding among GB18030, Big5, Shift-JIS, EUC-KR, and Windows-1252.
pub(crate) fn detect_legacy_encoding(bytes: &[u8]) -> &'static Encoding {
    let sample = &bytes[..bytes.len().min(DETECT_SAMPLE_BYTES)];
    let candidates: [(&'static Encoding, CandidateKind); 5] = [
        (GB18030, CandidateKind::Gb18030),
        (BIG5, CandidateKind::Big5),
        (SHIFT_JIS, CandidateKind::ShiftJis),
        (EUC_KR, CandidateKind::EucKr),
        (WINDOWS_1252, CandidateKind::Windows1252),
    ];

    let mut best_enc = GB18030;
    let mut best_score = i64::MIN;
    for (enc, kind) in candidates {
        let score = score_candidate(sample, enc, kind);
        if score > best_score {
            best_score = score;
            best_enc = enc;
        }
    }
    best_enc
}

#[derive(Clone, Copy)]
enum CandidateKind {
    Gb18030,
    Big5,
    ShiftJis,
    EucKr,
    Windows1252,
}

fn score_candidate(sample: &[u8], enc: &'static Encoding, kind: CandidateKind) -> i64 {
    let (decoded, had_errors) = enc.decode_without_bom_handling(sample);
    let mut score: i64 = if had_errors { -500 } else { 0 };
    let mut non_ascii = 0i64;
    let mut kana_count = 0i64;
    let mut halfwidth_kana = 0i64;

    for ch in decoded.chars() {
        if ch.is_ascii() {
            continue;
        }
        non_ascii += 1;
        if ch == '\u{FFFD}' {
            score -= 200;
            continue;
        }
        // Control characters in C1 range or Private Use Area strongly indicate a wrong decode.
        if ('\u{0080}'..='\u{009F}').contains(&ch) || ('\u{E000}'..='\u{F8FF}').contains(&ch) {
            score -= 40;
            continue;
        }
        match kind {
            CandidateKind::Gb18030 => {
                if COMMON_SIMPLIFIED.contains(ch) {
                    score += 12;
                } else if CJK_PUNCTUATION.contains(ch) {
                    score += 10;
                } else if is_cjk_ideograph(ch) {
                    score += 2;
                } else if ('\u{F900}'..='\u{FAFF}').contains(&ch) {
                    score -= 10;
                } else {
                    score -= 2;
                }
            }
            CandidateKind::Big5 => {
                if COMMON_TRADITIONAL.contains(ch) {
                    score += 12;
                } else if CJK_PUNCTUATION.contains(ch) {
                    score += 10;
                } else if is_cjk_ideograph(ch) {
                    score += 2;
                } else if ('\u{F900}'..='\u{FAFF}').contains(&ch) {
                    score -= 10;
                } else {
                    score -= 2;
                }
            }
            CandidateKind::ShiftJis => {
                if ('\u{3040}'..='\u{30FF}').contains(&ch) {
                    kana_count += 1;
                    score += 18;
                } else if CJK_PUNCTUATION.contains(ch) {
                    score += 8;
                } else if is_cjk_ideograph(ch) {
                    score += 2;
                } else if ('\u{FF61}'..='\u{FF9F}').contains(&ch) {
                    // GBK/Big5 bytes often mis-decode into halfwidth katakana under Shift-JIS.
                    halfwidth_kana += 1;
                    score -= 12;
                } else {
                    score -= 4;
                }
            }
            CandidateKind::EucKr => {
                if COMMON_KOREAN.contains(ch) {
                    score += 16;
                } else if ('\u{AC00}'..='\u{D7AF}').contains(&ch) {
                    score += 1;
                } else if CJK_PUNCTUATION.contains(ch) {
                    score += 6;
                } else if is_cjk_ideograph(ch) {
                    score += 1;
                } else {
                    score -= 6;
                }
            }
            CandidateKind::Windows1252 => {
                // Legitimate Western Latin letters & punctuation (é, ü, ñ, ¿, ¡, «, », —, …).
                if ('\u{00C0}'..='\u{00FF}').contains(&ch) && ch != '×' && ch != '÷' {
                    score += 3;
                } else if matches!(
                    ch,
                    '¡' | '¿' | '«' | '»' | '—' | '–' | '…' | '€' | '‘' | '’' | '“' | '”'
                ) {
                    score += 4;
                } else {
                    score -= 4;
                }
            }
        }
    }

    if matches!(kind, CandidateKind::ShiftJis) && halfwidth_kana > kana_count * 2 {
        score -= halfwidth_kana * 10;
    }
    if matches!(kind, CandidateKind::Windows1252) && non_ascii > 0 {
        // Penalize long runs of consecutive high bytes that look like CJK double-byte pairs rather than Latin accents.
        let mut consecutive_high = 0usize;
        for &b in sample {
            if b >= 0x80 {
                consecutive_high += 1;
                if consecutive_high >= 2 {
                    score -= 6;
                }
            } else {
                consecutive_high = 0;
            }
        }
    }
    score
}

fn is_cjk_ideograph(ch: char) -> bool {
    ('\u{4E00}'..='\u{9FFF}').contains(&ch) || ('\u{3400}'..='\u{4DBF}').contains(&ch)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf8_and_bom_preserved() {
        let srt = "1\n00:00:01,000 --> 00:00:03,000\n你好世界，测试字幕！\n";
        assert_eq!(normalize_to_utf8(srt.as_bytes()), srt.as_bytes());
        let mut with_bom = vec![0xEF, 0xBB, 0xBF];
        with_bom.extend_from_slice(srt.as_bytes());
        assert_eq!(normalize_to_utf8(&with_bom), srt.as_bytes());
    }

    #[test]
    fn utf16_le_and_be_with_and_without_bom() {
        let text = "1\r\n00:00:01,000 --> 00:00:04,000\r\n中文字幕测试\r\n";
        let mut le_bom = vec![0xFF, 0xFE];
        let mut le_raw = Vec::new();
        let mut be_bom = vec![0xFE, 0xFF];
        let mut be_raw = Vec::new();
        for unit in text.encode_utf16() {
            le_bom.extend_from_slice(&unit.to_le_bytes());
            le_raw.extend_from_slice(&unit.to_le_bytes());
            be_bom.extend_from_slice(&unit.to_be_bytes());
            be_raw.extend_from_slice(&unit.to_be_bytes());
        }
        assert_eq!(String::from_utf8(normalize_to_utf8(&le_bom)).unwrap(), text);
        assert_eq!(String::from_utf8(normalize_to_utf8(&le_raw)).unwrap(), text);
        assert_eq!(String::from_utf8(normalize_to_utf8(&be_bom)).unwrap(), text);
        assert_eq!(String::from_utf8(normalize_to_utf8(&be_raw)).unwrap(), text);
    }

    #[test]
    fn detects_gb18030_simplified_chinese() {
        let text = "1\n00:00:01,000 --> 00:00:05,000\n我们今天去电影院看一部非常经典的电影，这真的是太好了！\n\n2\n00:00:06,000 --> 00:00:10,000\n时间已经不早了，大家都准备出发吧。\n";
        let (encoded, _, had_errors) = GB18030.encode(text);
        assert!(!had_errors);
        assert_eq!(detect_legacy_encoding(&encoded), GB18030);
        assert_eq!(
            String::from_utf8(normalize_to_utf8(&encoded)).unwrap(),
            text
        );
    }

    #[test]
    fn detects_big5_traditional_chinese() {
        let text = "1\n00:00:01,000 --> 00:00:05,000\n我們今天去電影院看一部非常經典的電影，這真的是太好了！\n\n2\n00:00:06,000 --> 00:00:10,000\n時間已經不早了，大家都準備出發吧，這個選擇對他們來說很重要。\n";
        let (encoded, _, had_errors) = BIG5.encode(text);
        assert!(!had_errors);
        assert_eq!(detect_legacy_encoding(&encoded), BIG5);
        assert_eq!(
            String::from_utf8(normalize_to_utf8(&encoded)).unwrap(),
            text
        );
    }

    #[test]
    fn detects_shift_jis_japanese() {
        let text = "1\n00:00:01,000 --> 00:00:05,000\nおはようございます。今日はとてもいい天気ですね。\n\n2\n00:00:06,000 --> 00:00:10,000\n映画館へ行きましょう！\n";
        let (encoded, _, had_errors) = SHIFT_JIS.encode(text);
        assert!(!had_errors);
        assert_eq!(detect_legacy_encoding(&encoded), SHIFT_JIS);
        assert_eq!(
            String::from_utf8(normalize_to_utf8(&encoded)).unwrap(),
            text
        );
    }

    #[test]
    fn detects_euc_kr_korean() {
        let text = "1\n00:00:01,000 --> 00:00:05,000\n안녕하세요. 오늘 영화를 보러 갈까요?\n\n2\n00:00:06,000 --> 00:00:10,000\n정말 재미있는 이야기입니다.\n";
        let (encoded, _, had_errors) = EUC_KR.encode(text);
        assert!(!had_errors);
        assert_eq!(detect_legacy_encoding(&encoded), EUC_KR);
        assert_eq!(
            String::from_utf8(normalize_to_utf8(&encoded)).unwrap(),
            text
        );
    }

    #[test]
    fn detects_windows_1252_western() {
        let text = "1\n00:00:01,000 --> 00:00:05,000\nCafé, résumé, naïve — ¡Hola señor! Ça va très bien.\n";
        let (encoded, _, had_errors) = WINDOWS_1252.encode(text);
        assert!(!had_errors);
        assert_eq!(detect_legacy_encoding(&encoded), WINDOWS_1252);
        assert_eq!(
            String::from_utf8(normalize_to_utf8(&encoded)).unwrap(),
            text
        );
    }

    #[test]
    fn vobsub_companion_url_preserves_query_and_case() {
        assert_eq!(
            vobsub_companion_url("https://nas.local/movie.idx?token=1#a").as_deref(),
            Some("https://nas.local/movie.sub?token=1#a")
        );
        assert_eq!(
            vobsub_companion_url("smb://nas/share/MOVIE.IDX").as_deref(),
            Some("smb://nas/share/MOVIE.SUB")
        );
        assert_eq!(vobsub_companion_url("https://nas.local/movie.srt"), None);
    }

    #[test]
    fn format_classification() {
        for f in [
            MediaSubtitleFormat::Auto,
            MediaSubtitleFormat::Srt,
            MediaSubtitleFormat::Ass,
            MediaSubtitleFormat::Ssa,
            MediaSubtitleFormat::Vtt,
            MediaSubtitleFormat::Smi,
            MediaSubtitleFormat::Ttml,
            MediaSubtitleFormat::Lrc,
        ] {
            assert!(is_text_format(f));
        }
        for f in [
            MediaSubtitleFormat::Sup,
            MediaSubtitleFormat::Sub,
            MediaSubtitleFormat::Idx,
        ] {
            assert!(!is_text_format(f));
        }
    }

    fn gzip_bytes(input: &[u8]) -> Vec<u8> {
        use flate2::{Compression, write::GzEncoder};
        use std::io::Write;
        let mut enc = GzEncoder::new(Vec::new(), Compression::fast());
        enc.write_all(input).unwrap();
        enc.finish().unwrap()
    }

    #[test]
    fn decompresses_valid_gzip_and_rejects_oversized_zip_bomb() {
        let srt = "1\n00:00:01,000 --> 00:00:03,000\nGzip subtitle line\n";
        let gz = gzip_bytes(srt.as_bytes());
        assert_eq!(&gz[..2], &[0x1F, 0x8B]);

        let prepared = prepare_subtitle_payload(
            MediaSubtitleFormat::Auto,
            "https://subs.example/download/42",
            Some("application/x-gzip"),
            &gz,
        )
        .unwrap();
        assert_eq!(prepared.format, MediaSubtitleFormat::Srt);
        assert_eq!(String::from_utf8(prepared.bytes).unwrap(), srt);

        // A 16 MiB + 64 KiB payload of zeros compresses to ~16 KiB but must be rejected by the 16 MiB cap.
        let bomb_plain = vec![b'A'; MAX_DECOMPRESSED_SUB_BYTES + 65_536];
        let bomb_gz = gzip_bytes(&bomb_plain);
        assert!(bomb_gz.len() < 128 * 1024);
        let err = decompress_if_gzip(&bomb_gz, MAX_DECOMPRESSED_SUB_BYTES).unwrap_err();
        assert!(err.contains("exceeds limit"));

        // Corrupt gzip payload fails cleanly without panicking.
        let corrupt = [0x1F, 0x8B, 0x08, 0x00, 0xFF, 0xFF];
        assert!(decompress_if_gzip(&corrupt, MAX_DECOMPRESSED_SUB_BYTES).is_err());
    }

    #[test]
    fn sniffs_extensionless_subtitle_formats_from_content_and_headers() {
        let cases = [
            (
                "https://subs.example/1",
                None,
                "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n",
                MediaSubtitleFormat::Vtt,
            ),
            (
                "https://subs.example/2",
                Some("text/plain"),
                "[Script Info]\nScriptType: v4.00+\n[V4+ Styles]\n",
                MediaSubtitleFormat::Ass,
            ),
            (
                "https://subs.example/3",
                None,
                "[Script Info]\nScriptType: v4.00\n[V4 Styles]\n",
                MediaSubtitleFormat::Ssa,
            ),
            (
                "https://subs.example/4",
                None,
                "<?xml version=\"1.0\"?><tt xmlns=\"http://www.w3.org/ns/ttml\"><body></body></tt>",
                MediaSubtitleFormat::Ttml,
            ),
            (
                "https://subs.example/5",
                None,
                "<SAMI><HEAD></HEAD><BODY><SYNC Start=1000></BODY></SAMI>",
                MediaSubtitleFormat::Smi,
            ),
            (
                "https://subs.example/6",
                Some("application/octet-stream"),
                "1\n00:00:01,000 --> 00:00:04,000\nHello world\n",
                MediaSubtitleFormat::Srt,
            ),
            (
                "https://subs.example/7",
                None,
                "[00:01.50]First lyric line\n[00:05.00]Second line\n",
                MediaSubtitleFormat::Lrc,
            ),
            (
                "https://subs.example/8",
                Some("text/vtt; charset=utf-8"),
                "00:00:01.000 --> 00:00:02.000\nHeader-typed VTT",
                MediaSubtitleFormat::Vtt,
            ),
            (
                "https://subs.example/sub.ttml.gz?token=abc",
                None,
                "",
                MediaSubtitleFormat::Ttml,
            ),
        ];
        for (url, ct, body, expected) in cases {
            assert_eq!(
                sniff_format(MediaSubtitleFormat::Auto, url, ct, body),
                expected,
                "mismatch for {url}"
            );
        }

        // Gzipped GB18030 SRT is decompressed, converted to UTF-8, and sniffed as SRT.
        let zh_srt = "1\n00:00:01,000 --> 00:00:05,000\n我们今天去电影院看一部非常经典的电影，这真的是太好了！\n";
        let (gb, _, had_err) = GB18030.encode(zh_srt);
        assert!(!had_err);
        let gz_gb = gzip_bytes(&gb);
        let prepared = prepare_subtitle_payload(
            MediaSubtitleFormat::Auto,
            "https://subs.example/gb",
            None,
            &gz_gb,
        )
        .unwrap();
        assert_eq!(prepared.format, MediaSubtitleFormat::Srt);
        assert_eq!(String::from_utf8(prepared.bytes).unwrap(), zh_srt);
    }

    #[test]
    fn handles_multibyte_cjk_boundaries_in_sniffing_and_urls() {
        // Byte 6 lands inside '文' ("1.中文..."), byte 19 lands inside CJK in LRC, and non-ASCII URLs cross -3/-4 byte offsets.
        assert_eq!(
            sniff_format(
                MediaSubtitleFormat::Auto,
                "https://nas.local/电影.s",
                None,
                "1.中文\n00:00:01,000 --> 00:00:02,000\n你好\n"
            ),
            MediaSubtitleFormat::Srt
        );
        assert_eq!(
            sniff_format(
                MediaSubtitleFormat::Auto,
                "https://nas.local/电影",
                None,
                "[00:00.5]这是一首很好听的中文歌\n"
            ),
            MediaSubtitleFormat::Lrc
        );
        assert_eq!(vobsub_companion_url("https://nas.local/电影"), None);
        assert_eq!(
            vobsub_companion_url("https://nas.local/电影.idx").as_deref(),
            Some("https://nas.local/电影.sub")
        );
    }
}
