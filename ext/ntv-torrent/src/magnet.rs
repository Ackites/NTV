//! Magnet URI construction, infoHash validation, and video file selection.

use std::{
    collections::HashSet,
    net::SocketAddr,
    path::{Path, PathBuf},
};

use url::{Url, form_urlencoded};

use crate::i18n::tr;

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

/// Validates and lowercases a 40-character hexadecimal BTv1 infoHash.
pub fn normalize_info_hash(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.len() != 40 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(tr!("torrent.invalid_info_hash"));
    }
    Ok(trimmed.to_ascii_lowercase())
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

/// Returns true if `path` has a recognized playable video/disc extension.
pub fn is_video_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| {
            let lower = ext.to_ascii_lowercase();
            VIDEO_EXTENSIONS.contains(&lower.as_str())
        })
}

fn is_valid_tracker_url(raw: &str) -> bool {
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
}
