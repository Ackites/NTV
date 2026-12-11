//! Magnet URI parsing, construction, infoHash validation, and video file selection.

use std::{
    collections::{HashMap, HashSet},
    fmt::Write as _,
    net::SocketAddr,
    path::{Path, PathBuf},
};

use url::{Url, form_urlencoded};

use crate::i18n::tr;

/// Maximum number of file indices expanded from BEP 53 `so=` parameters to bound CPU and memory.
pub const MAX_SO_INDICES: usize = 4096;

/// Curated fallback public trackers appended when streaming magnets so discovery succeeds even
/// when an addon omits trackers or its primary tracker is offline.
pub const FALLBACK_TRACKERS: &[&str] = &[
    "udp://tracker.opentrackr.org:1337/announce",
    "udp://open.stealth.si:80/announce",
    "udp://tracker.torrent.eu.org:451/announce",
    "udp://tracker.bittor.pw:1337/announce",
    "udp://public.popcorn-tracker.org:6969/announce",
    "udp://tracker.dler.org:6969/announce",
    "udp://exodus.desync.com:6969/announce",
    "udp://open.demonii.com:1337/announce",
    "https://tracker.tamersunion.org:443/announce",
];

/// Recognized playable video / disc image extensions for automatic file selection.
pub const VIDEO_EXTENSIONS: &[&str] = &[
    "mkv", "mp4", "webm", "avi", "mov", "m4v", "ts", "m2ts", "iso",
];

/// Parsed fields of a `magnet:?` URI (BEP 9 / BEP 53).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedMagnet {
    /// Normalized 40-character lowercase hexadecimal BTv1 infoHash.
    pub info_hash: String,
    /// Optional URL-decoded display name (`dn=`).
    pub display_name: Option<String>,
    /// Ordered, deduplicated valid tracker URLs (`tr=`).
    pub trackers: Vec<String>,
    /// Direct socket addresses parsed from `x.pe=` endpoints (`ip:port`).
    pub initial_peers: Vec<SocketAddr>,
    /// Ordered, deduplicated raw peer hints (`ip:port` or `host:port`) from `x.pe=`.
    pub peer_hints: Vec<String>,
    /// Ordered, deduplicated Stremio-style sources (`tracker:<url>`, `dht:<peer>`).
    pub sources: Vec<String>,
    /// Optional BEP 53 selected file indices (`so=`), ordered and deduplicated.
    pub select_only: Option<Vec<usize>>,
}

/// Validated magnet URI plus extracted trackers and direct peer addresses.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuiltMagnet {
    /// Normalized 40-character lowercase hex infoHash.
    pub info_hash: String,
    /// Constructed `magnet:?xt=urn:btih:...` URI.
    pub uri: String,
    /// Ordered, deduplicated tracker URLs (addon sources first, then fallbacks).
    pub trackers: Vec<String>,
    /// Direct socket addresses parsed from `dht:<ip>:<port>` sources.
    pub initial_peers: Vec<SocketAddr>,
    /// Raw peer endpoints (`host:port` or `ip:port`) included as `x.pe=` hints.
    pub peer_hints: Vec<String>,
}

/// Lightweight file descriptor used by [`select_video_file`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TorrentFileEntry {
    pub index: usize,
    pub path: PathBuf,
    pub size: u64,
    pub is_padding: bool,
}

impl TorrentFileEntry {
    /// Normalized file basename (UTF-8 lossy).
    pub fn file_name(&self) -> String {
        self.path
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|n| !n.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| self.path.to_string_lossy().into_owned())
    }
}

/// Returns true if `raw` begins with a case-insensitive `magnet:?` prefix.
pub fn is_magnet_uri(raw: &str) -> bool {
    strip_prefix_ignore_ascii_case(raw.trim(), "magnet:?").is_some()
}

/// Validates and lowercases a 40-character hexadecimal BTv1 infoHash.
pub fn normalize_info_hash(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.len() != 40 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(tr!("torrent.invalid_info_hash"));
    }
    Ok(trimmed.to_ascii_lowercase())
}

/// Decodes a BTv1 `urn:btih:` payload accepting either 40-char hexadecimal or 32-char RFC 4648
/// Base32 (case-insensitive) and returns the normalized 40-character lowercase hex infoHash.
pub fn decode_btih(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.len() == 40 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Ok(trimmed.to_ascii_lowercase());
    }
    if trimmed.len() == 32 {
        let bytes = decode_rfc4648_base32_20(trimmed)?;
        let mut hex = String::with_capacity(40);
        for b in bytes {
            let _ = write!(hex, "{b:02x}");
        }
        return Ok(hex);
    }
    Err(tr!("torrent.invalid_info_hash"))
}

/// Decodes a 32-character RFC 4648 Base32 string (case-insensitive, unpadded) into 20 bytes.
fn decode_rfc4648_base32_20(input: &str) -> Result<[u8; 20], String> {
    let raw = input.as_bytes();
    if raw.len() != 32 {
        return Err(tr!("torrent.invalid_info_hash"));
    }
    let mut out = [0u8; 20];
    // 32 Base32 chars = 4 groups of 8 chars (40 bits = 5 bytes each).
    for (group_idx, chunk) in raw.as_chunks::<8>().0.iter().enumerate() {
        let mut vals = [0u8; 8];
        for (i, &b) in chunk.iter().enumerate() {
            vals[i] = match b {
                b'A'..=b'Z' => b - b'A',
                b'a'..=b'z' => b - b'a',
                b'2'..=b'7' => (b - b'2') + 26,
                _ => return Err(tr!("torrent.invalid_info_hash")),
            };
        }
        let base = group_idx * 5;
        out[base] = (vals[0] << 3) | (vals[1] >> 2);
        out[base + 1] = (vals[1] << 6) | (vals[2] << 1) | (vals[3] >> 4);
        out[base + 2] = (vals[3] << 4) | (vals[4] >> 1);
        out[base + 3] = (vals[4] << 7) | (vals[5] << 2) | (vals[6] >> 3);
        out[base + 4] = (vals[6] << 5) | vals[7];
    }
    Ok(out)
}

/// Parses a `magnet:?` URI supporting case-insensitive `magnet:?`, 40-char hex and 32-char
/// RFC 4648 Base32 `xt=urn:btih:...` hashes, URL-decoded `dn`, repeated `tr` trackers,
/// `x.pe` peers, and BEP 53 `so` file index selections (single indices and `a-b` ranges).
pub fn parse_magnet(raw: &str) -> Result<ParsedMagnet, String> {
    let trimmed = raw.trim();
    let Some(rest) = strip_prefix_ignore_ascii_case(trimmed, "magnet:?") else {
        return Err(tr!(
            "torrent.operation_failed",
            reason = "invalid magnet URI"
        ));
    };
    let query = rest.split('#').next().unwrap_or(rest);
    if query.is_empty() {
        return Err(tr!("torrent.invalid_info_hash"));
    }

    let mut info_hash: Option<String> = None;
    let mut display_name: Option<String> = None;
    let mut trackers = Vec::new();
    let mut seen_trackers = HashSet::new();
    let mut initial_peers = Vec::new();
    let mut seen_peers = HashSet::new();
    let mut peer_hints = Vec::new();
    let mut seen_hints = HashSet::new();
    let mut sources = Vec::new();
    let mut select_only = Vec::new();
    let mut seen_so = HashSet::new();

    for (key, value) in form_urlencoded::parse(query.as_bytes()) {
        let key_lower = key.to_ascii_lowercase();
        if key_lower == "xt" || is_indexed_param(&key_lower, "xt") {
            let val = value.trim();
            if let Some(btih_raw) = strip_prefix_ignore_ascii_case(val, "urn:btih:") {
                let decoded = decode_btih(btih_raw)?;
                if let Some(existing) = &info_hash {
                    if existing != &decoded {
                        return Err(tr!("torrent.invalid_info_hash"));
                    }
                } else {
                    info_hash = Some(decoded);
                }
            }
        } else if key_lower == "dn" {
            let trimmed_name = value.trim();
            if !trimmed_name.is_empty() && display_name.is_none() {
                display_name = Some(trimmed_name.to_owned());
            }
        } else if key_lower == "tr" {
            let tracker = value.trim();
            if is_valid_tracker_url(tracker) && seen_trackers.insert(tracker.to_owned()) {
                trackers.push(tracker.to_owned());
                sources.push(format!("tracker:{tracker}"));
            }
        } else if key_lower == "x.pe" {
            let peer = value.trim();
            if peer.is_empty() {
                continue;
            }
            if let Ok(addr) = peer.parse::<SocketAddr>() {
                if seen_peers.insert(addr) {
                    initial_peers.push(addr);
                }
                let hint = addr.to_string();
                if seen_hints.insert(hint.clone()) {
                    sources.push(format!("dht:{hint}"));
                    peer_hints.push(hint);
                }
            } else if is_host_port(peer) && seen_hints.insert(peer.to_owned()) {
                sources.push(format!("dht:{peer}"));
                peer_hints.push(peer.to_owned());
            }
        } else if key_lower == "so" {
            parse_so_param(value.as_ref(), &mut select_only, &mut seen_so);
        }
    }

    let Some(info_hash) = info_hash else {
        return Err(tr!("torrent.invalid_info_hash"));
    };

    Ok(ParsedMagnet {
        info_hash,
        display_name,
        trackers,
        initial_peers,
        peer_hints,
        sources,
        select_only: (!select_only.is_empty()).then_some(select_only),
    })
}

fn is_indexed_param(key_lower: &str, prefix: &str) -> bool {
    let Some(rest) = key_lower.strip_prefix(prefix) else {
        return false;
    };
    let Some(digits) = rest.strip_prefix('.') else {
        return false;
    };
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
}

/// Parses a BEP 53 `so=` value containing comma-separated file indices and inclusive `a-b` ranges.
fn parse_so_param(raw: &str, out: &mut Vec<usize>, seen: &mut HashSet<usize>) {
    for token in raw.split(',') {
        if out.len() >= MAX_SO_INDICES {
            break;
        }
        let item = token.trim();
        if item.is_empty() {
            continue;
        }
        if let Some((start_str, end_str)) = item.split_once('-') {
            let (Ok(start), Ok(end)) = (
                start_str.trim().parse::<usize>(),
                end_str.trim().parse::<usize>(),
            ) else {
                continue;
            };
            if start > end {
                continue;
            }
            let remaining = MAX_SO_INDICES.saturating_sub(out.len());
            let capped_end = start.saturating_add(remaining.saturating_sub(1)).min(end);
            for idx in start..=capped_end {
                if seen.insert(idx) {
                    out.push(idx);
                    if out.len() >= MAX_SO_INDICES {
                        break;
                    }
                }
            }
        } else if let Ok(idx) = item.parse::<usize>()
            && seen.insert(idx)
        {
            out.push(idx);
        }
    }
}

/// Merges two slices of Stremio-style sources (`tracker:...`, `dht:...`) preserving order
/// and deduplicating entries.
pub fn merge_sources(primary: &[String], secondary: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(primary.len() + secondary.len());
    let mut seen = HashSet::new();
    for raw in primary.iter().chain(secondary.iter()) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_owned()) {
            out.push(trimmed.to_owned());
        }
    }
    out
}

/// Builds a magnet URI from `info_hash`, Stremio `sources` (`tracker:` / `dht:`), an optional
/// display name, and [`FALLBACK_TRACKERS`].
pub fn build_magnet(
    info_hash: &str,
    sources: &[String],
    display_name: Option<&str>,
) -> Result<BuiltMagnet, String> {
    let info_hash = normalize_info_hash(info_hash)?;
    let mut trackers = Vec::new();
    let mut seen_trackers = HashSet::new();
    let mut initial_peers = Vec::new();
    let mut seen_peers = HashSet::new();
    let mut peer_hints = Vec::new();
    let mut seen_hints = HashSet::new();

    for source in sources {
        let trimmed = source.trim();
        if let Some(raw_tracker) = strip_prefix_ignore_ascii_case(trimmed, "tracker:") {
            let tracker = raw_tracker.trim();
            if is_valid_tracker_url(tracker) && seen_trackers.insert(tracker.to_owned()) {
                trackers.push(tracker.to_owned());
            }
        } else if let Some(raw_dht) = strip_prefix_ignore_ascii_case(trimmed, "dht:") {
            let dht_target = raw_dht.trim();
            // Stremio addons frequently emit `dht:<40-hex-infohash>` as a DHT-enabled marker;
            // only host:port / ip:port values are peer endpoints.
            if dht_target.is_empty() || is_hex_info_hash(dht_target) {
                continue;
            }
            if let Ok(addr) = dht_target.parse::<SocketAddr>() {
                if seen_peers.insert(addr) {
                    initial_peers.push(addr);
                }
                let hint = addr.to_string();
                if seen_hints.insert(hint.clone()) {
                    peer_hints.push(hint);
                }
            } else if is_host_port(dht_target) && seen_hints.insert(dht_target.to_owned()) {
                peer_hints.push(dht_target.to_owned());
            }
        }
    }

    for &fallback in FALLBACK_TRACKERS {
        if seen_trackers.insert(fallback.to_owned()) {
            trackers.push(fallback.to_owned());
        }
    }

    let mut uri = format!("magnet:?xt=urn:btih:{info_hash}");
    if let Some(name) = display_name.map(str::trim).filter(|n| !n.is_empty()) {
        uri.push_str("&dn=");
        push_encoded(&mut uri, name);
    }
    for tracker in &trackers {
        uri.push_str("&tr=");
        push_encoded(&mut uri, tracker);
    }
    for peer in &peer_hints {
        uri.push_str("&x.pe=");
        push_encoded(&mut uri, peer);
    }

    Ok(BuiltMagnet {
        info_hash,
        uri,
        trackers,
        initial_peers,
        peer_hints,
    })
}

/// Extracts only the tracker URLs from Stremio `sources` (without appending fallbacks),
/// used when forwarding addon trackers to an external Stremio Streaming Server.
pub fn extract_source_trackers(sources: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for source in sources {
        let trimmed = source.trim();
        if let Some(raw_tracker) = strip_prefix_ignore_ascii_case(trimmed, "tracker:") {
            let tracker = raw_tracker.trim();
            if is_valid_tracker_url(tracker) && seen.insert(tracker.to_owned()) {
                out.push(tracker.to_owned());
            }
        }
    }
    out
}

/// Selects the best playable file index when `fileIdx` was omitted.
///
/// Priority:
/// 1. Exact case-insensitive match against `filename_hint` (full normalized path or basename).
/// 2. Largest video file whose basename contains `filename_hint` (case-insensitive).
/// 3. Largest recognized video file (`.mkv`, `.mp4`, `.webm`, `.avi`, `.mov`, `.m4v`, `.ts`, `.m2ts`, `.iso`).
/// 4. Largest non-padding file as a final fallback.
pub fn select_video_file(files: &[TorrentFileEntry], filename_hint: Option<&str>) -> Option<usize> {
    let candidates: Vec<&TorrentFileEntry> = files
        .iter()
        .filter(|f| !f.is_padding && f.size > 0)
        .collect();
    if candidates.is_empty() {
        return None;
    }

    if let Some(hint) = filename_hint.map(str::trim).filter(|h| !h.is_empty()) {
        let norm_hint = normalize_path_key(hint);
        let hint_base = Path::new(&norm_hint)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&norm_hint);

        // Exact relative path match.
        if let Some(found) = candidates
            .iter()
            .find(|f| normalize_path_key(&f.path.to_string_lossy()) == norm_hint)
        {
            return Some(found.index);
        }
        // Exact basename match (tie-break by largest size).
        if let Some(found) = candidates
            .iter()
            .filter(|f| f.file_name().eq_ignore_ascii_case(hint_base))
            .max_by(|a, b| a.size.cmp(&b.size).then_with(|| b.index.cmp(&a.index)))
        {
            return Some(found.index);
        }
        // Substring match among video files.
        let hint_lower = hint_base.to_ascii_lowercase();
        if let Some(found) = candidates
            .iter()
            .filter(|f| is_video_path(&f.path))
            .filter(|f| f.file_name().to_ascii_lowercase().contains(&hint_lower))
            .max_by(|a, b| a.size.cmp(&b.size).then_with(|| b.index.cmp(&a.index)))
        {
            return Some(found.index);
        }
    }

    // Largest recognized video file.
    if let Some(found) = candidates
        .iter()
        .filter(|f| is_video_path(&f.path))
        .max_by(|a, b| a.size.cmp(&b.size).then_with(|| b.index.cmp(&a.index)))
    {
        return Some(found.index);
    }

    // Fallback: largest non-padding file.
    candidates
        .iter()
        .max_by(|a, b| a.size.cmp(&b.size).then_with(|| b.index.cmp(&a.index)))
        .map(|f| f.index)
}

/// Picks the default playable video file index for `TorrentInspection.default_file_idx`.
///
/// Priority:
/// 1. First index in BEP 53 `select_only` (`so=`) pointing to a non-padding, non-empty video file.
/// 2. Largest non-padding, non-empty recognized video file (tie-breaking on lowest index).
/// 3. `None` if the torrent contains no recognized video files.
pub fn pick_default_video_file(
    files: &[TorrentFileEntry],
    select_only: Option<&[usize]>,
) -> Option<usize> {
    if let Some(so_indices) = select_only
        && !so_indices.is_empty()
    {
        let by_index: HashMap<usize, &TorrentFileEntry> =
            files.iter().map(|entry| (entry.index, entry)).collect();
        for &idx in so_indices {
            if let Some(entry) = by_index.get(&idx)
                && !entry.is_padding
                && entry.size > 0
                && is_video_path(&entry.path)
            {
                return Some(entry.index);
            }
        }
    }

    files
        .iter()
        .filter(|f| !f.is_padding && f.size > 0 && is_video_path(&f.path))
        .max_by(|a, b| a.size.cmp(&b.size).then_with(|| b.index.cmp(&a.index)))
        .map(|f| f.index)
}

/// Returns true if `path` has a recognized playable video/disc extension.
pub fn is_video_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| {
            let lower = ext.to_ascii_lowercase();
            VIDEO_EXTENSIONS.contains(&lower.as_str())
        })
}

pub(crate) fn is_valid_tracker_url(raw: &str) -> bool {
    let Ok(parsed) = Url::parse(raw) else {
        return false;
    };
    matches!(parsed.scheme(), "http" | "https" | "udp" | "wss" | "ws")
        && parsed.host_str().is_some_and(|h| !h.is_empty())
}

fn is_hex_info_hash(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_host_port(s: &str) -> bool {
    let Some((host, port_str)) = s.rsplit_once(':') else {
        return false;
    };
    !host.is_empty()
        && !host.chars().any(char::is_whitespace)
        && port_str.parse::<u16>().is_ok_and(|p| p > 0)
}

fn strip_prefix_ignore_ascii_case<'a>(input: &'a str, prefix: &str) -> Option<&'a str> {
    input
        .get(..prefix.len())
        .filter(|head| head.eq_ignore_ascii_case(prefix))
        .map(|_| &input[prefix.len()..])
}

fn normalize_path_key(raw: &str) -> String {
    raw.trim()
        .replace('\\', "/")
        .trim_start_matches('/')
        .to_ascii_lowercase()
}

fn push_encoded(out: &mut String, value: &str) {
    for chunk in form_urlencoded::byte_serialize(value.as_bytes()) {
        out.push_str(chunk);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_HASH: &str = "08ADA5A7A6183AAE1E09D831DF6748D566095A10";

    #[test]
    fn info_hash_validation_accepts_40_hex_and_rejects_malformed() {
        assert_eq!(
            normalize_info_hash(SAMPLE_HASH).unwrap(),
            "08ada5a7a6183aae1e09d831df6748d566095a10"
        );
        for bad in [
            "",
            "08ada5a7",
            "08ada5a7a6183aae1e09d831df6748d566095a1g",
            "08ada5a7a6183aae1e09d831df6748d566095a10ff",
        ] {
            assert!(normalize_info_hash(bad).is_err(), "should reject {bad:?}");
        }
    }

    #[test]
    fn magnet_builder_merges_tracker_dht_and_fallback_sources() {
        let sources = vec![
            "tracker:udp://custom.tracker.example:6969/announce".into(),
            "tracker:https://secure.tracker.example/announce".into(),
            "tracker:udp://custom.tracker.example:6969/announce".into(), // duplicate
            "tracker:invalid-url".into(),
            "dht:08ada5a7a6183aae1e09d831df6748d566095a10".into(), // Stremio DHT marker
            "dht:203.0.113.10:51413".into(),
            "dht:peer.example.com:6881".into(),
        ];
        let built = build_magnet(SAMPLE_HASH, &sources, Some("Sintel 1080p.mkv")).unwrap();

        assert_eq!(built.info_hash, "08ada5a7a6183aae1e09d831df6748d566095a10");
        assert!(
            built
                .uri
                .starts_with("magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10")
        );
        assert!(built.uri.contains("&dn=Sintel+1080p.mkv"));
        assert_eq!(
            built.trackers[0],
            "udp://custom.tracker.example:6969/announce"
        );
        assert_eq!(built.trackers[1], "https://secure.tracker.example/announce");
        assert_eq!(built.trackers.len(), 2 + FALLBACK_TRACKERS.len());
        assert_eq!(
            built.initial_peers,
            vec!["203.0.113.10:51413".parse::<SocketAddr>().unwrap()]
        );
        assert_eq!(
            built.peer_hints,
            vec!["203.0.113.10:51413", "peer.example.com:6881"]
        );
        assert!(built.uri.contains("&x.pe=203.0.113.10%3A51413"));
        assert!(built.uri.contains("&x.pe=peer.example.com%3A6881"));
        assert!(!built.uri.contains("invalid-url"));
    }

    #[test]
    fn magnet_builder_includes_fallback_trackers_when_sources_empty() {
        let built = build_magnet(SAMPLE_HASH, &[], None).unwrap();
        assert_eq!(built.trackers.len(), FALLBACK_TRACKERS.len());
        assert!(built.initial_peers.is_empty());
        for tracker in FALLBACK_TRACKERS {
            assert!(built.trackers.contains(&(*tracker).to_owned()));
        }
    }

    #[test]
    fn video_selection_honors_filename_hint_and_picks_largest_video() {
        let files = vec![
            TorrentFileEntry {
                index: 0,
                path: PathBuf::from("Show/README.txt"),
                size: 5_000_000_000, // huge non-video should not win over video
                is_padding: false,
            },
            TorrentFileEntry {
                index: 1,
                path: PathBuf::from("Show/sample.mkv"),
                size: 50_000_000,
                is_padding: false,
            },
            TorrentFileEntry {
                index: 2,
                path: PathBuf::from("Show/Show.S01E01.1080p.mkv"),
                size: 1_500_000_000,
                is_padding: false,
            },
            TorrentFileEntry {
                index: 3,
                path: PathBuf::from("Show/Show.S01E02.1080p.mp4"),
                size: 2_000_000_000,
                is_padding: false,
            },
        ];

        // Exact basename hint wins even though E02 is larger.
        assert_eq!(
            select_video_file(&files, Some("Show.S01E01.1080p.mkv")),
            Some(2)
        );
        // Without hint, largest video wins over non-video README.txt.
        assert_eq!(select_video_file(&files, None), Some(3));
        // Disc ISO support.
        let iso_only = vec![TorrentFileEntry {
            index: 0,
            path: PathBuf::from("BDMV/movie.iso"),
            size: 40_000_000_000,
            is_padding: false,
        }];
        assert_eq!(select_video_file(&iso_only, None), Some(0));
    }

    #[test]
    fn parse_magnet_supports_40_hex_case_insensitive_dn_tr_xpe_and_so() {
        let uri = "  MAGNET:?xt.1=urn:btmh:1220caf1e1c30e81cb361b9ee167c4aa64228a7fa4fa9f6105232b28ad099f3a302e\
                   &xt=URN:BTIH:08ADA5A7A6183AAE1E09D831DF6748D566095A10\
                   &dn=Show+Season+1+%5B1080p%5D\
                   &tr=udp%3A%2F%2Ftracker.one.example%3A6969%2Fannounce\
                   &tr=https%3A%2F%2Ftracker.two.example%2Fannounce\
                   &tr=udp%3A%2F%2Ftracker.one.example%3A6969%2Fannounce\
                   &tr=ftp%3A%2F%2Finvalid.example%2Fannounce\
                   &x.pe=203.0.113.10%3A51413\
                   &x.pe=%5B2001%3Adb8%3A%3A1%5D%3A6881\
                   &x.pe=peer.example.com%3A6881\
                   &so=0,3-5,2,4#frag  ";
        let parsed = parse_magnet(uri).unwrap();

        assert_eq!(parsed.info_hash, "08ada5a7a6183aae1e09d831df6748d566095a10");
        assert_eq!(
            parsed.display_name.as_deref(),
            Some("Show Season 1 [1080p]")
        );
        assert_eq!(
            parsed.trackers,
            vec![
                "udp://tracker.one.example:6969/announce",
                "https://tracker.two.example/announce",
            ]
        );
        assert_eq!(
            parsed.initial_peers,
            vec![
                "203.0.113.10:51413".parse::<SocketAddr>().unwrap(),
                "[2001:db8::1]:6881".parse::<SocketAddr>().unwrap(),
            ]
        );
        assert_eq!(
            parsed.peer_hints,
            vec![
                "203.0.113.10:51413",
                "[2001:db8::1]:6881",
                "peer.example.com:6881",
            ]
        );
        assert_eq!(
            parsed.sources,
            vec![
                "tracker:udp://tracker.one.example:6969/announce",
                "tracker:https://tracker.two.example/announce",
                "dht:203.0.113.10:51413",
                "dht:[2001:db8::1]:6881",
                "dht:peer.example.com:6881",
            ]
        );
        assert_eq!(parsed.select_only, Some(vec![0, 3, 4, 5, 2]));
    }

    #[test]
    fn parse_magnet_decodes_32_char_rfc4648_base32_case_insensitively() {
        // Known vector from librqbit-core: Z7QRDHYSJCA4U4HXGBXTFYUSDFGIRQMV -> cfe1119f...
        let upper = parse_magnet("magnet:?xt=urn:btih:Z7QRDHYSJCA4U4HXGBXTFYUSDFGIRQMV").unwrap();
        let lower = parse_magnet("magnet:?xt=urn:btih:z7qrdhysjca4u4hxgbxtfyusdfgirqmv").unwrap();
        let mixed = parse_magnet("Magnet:?xt=urn:btih:z7QrDhYsJcA4u4HxGbXtFyUsDfGiRqMv").unwrap();
        let expected = "cfe1119f124881ca70f7306f32e292194c88c195";
        assert_eq!(upper.info_hash, expected);
        assert_eq!(lower.info_hash, expected);
        assert_eq!(mixed.info_hash, expected);

        // Invalid Base32 alphabet characters ('0', '1', '8', '9', '=') must fail.
        for bad in [
            "magnet:?xt=urn:btih:07QRDHYSJCA4U4HXGBXTFYUSDFGIRQMV",
            "magnet:?xt=urn:btih:17QRDHYSJCA4U4HXGBXTFYUSDFGIRQMV",
            "magnet:?xt=urn:btih:87QRDHYSJCA4U4HXGBXTFYUSDFGIRQMV",
            "magnet:?xt=urn:btih:97QRDHYSJCA4U4HXGBXTFYUSDFGIRQMV",
            "magnet:?xt=urn:btih:Z7QRDHYSJCA4U4HXGBXTFYUSDFGIRQ==",
            "magnet:?xt=urn:btih:Z7QRDHYSJCA4U4HXGBXTFYUSDFGIRQM",
        ] {
            assert!(parse_magnet(bad).is_err(), "should reject {bad}");
        }
    }

    #[test]
    fn parse_magnet_rejects_malformed_uris_and_caps_so_ranges() {
        for bad in [
            "",
            "http://example.com/?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10",
            "magnet:",
            "magnet:?",
            "08ada5a7a6183aae1e09d831df6748d566095a10",
            "magnet:?dn=NoHash",
            "magnet:?xt=urn:btih:short",
            "magnet:?xt=urn:btmh:1220caf1e1c30e81cb361b9ee167c4aa64228a7fa4fa9f6105232b28ad099f3a302e",
            "magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&xt=urn:btih:1111111111111111111111111111111111111111",
        ] {
            assert!(parse_magnet(bad).is_err(), "should reject {bad:?}");
        }

        // Inverted range is ignored; huge range is safely capped at MAX_SO_INDICES.
        let capped = parse_magnet(
            "magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&so=9-2,0-999999999",
        )
        .unwrap();
        let so = capped.select_only.unwrap();
        assert_eq!(so.len(), MAX_SO_INDICES);
        assert_eq!(so[0], 0);
        assert_eq!(so[MAX_SO_INDICES - 1], MAX_SO_INDICES - 1);
    }

    #[test]
    fn pick_default_video_file_respects_bep53_so_else_largest_video() {
        let files = vec![
            TorrentFileEntry {
                index: 0,
                path: PathBuf::from("Pack/info.nfo"),
                size: 10_000,
                is_padding: false,
            },
            TorrentFileEntry {
                index: 1,
                path: PathBuf::from("Pack/.pad/4096"),
                size: 4096,
                is_padding: true,
            },
            TorrentFileEntry {
                index: 2,
                path: PathBuf::from("Pack/S01E01.mkv"),
                size: 800_000_000,
                is_padding: false,
            },
            TorrentFileEntry {
                index: 3,
                path: PathBuf::from("Pack/S01E02.mp4"),
                size: 1_400_000_000,
                is_padding: false,
            },
        ];

        // BEP 53 `so` skips non-video index 0 and selects first video index 2 even though 3 is larger.
        assert_eq!(pick_default_video_file(&files, Some(&[0, 2, 3])), Some(2));
        // Out-of-range or non-video-only `so` falls back to largest video file (3).
        assert_eq!(pick_default_video_file(&files, Some(&[0, 99])), Some(3));
        // Without `so`, picks largest video file (3).
        assert_eq!(pick_default_video_file(&files, None), Some(3));

        // Non-video-only torrent yields `None`.
        let docs_only = vec![TorrentFileEntry {
            index: 0,
            path: PathBuf::from("README.txt"),
            size: 1234,
            is_padding: false,
        }];
        assert_eq!(pick_default_video_file(&docs_only, Some(&[0])), None);
        assert_eq!(pick_default_video_file(&docs_only, None), None);
    }
}
