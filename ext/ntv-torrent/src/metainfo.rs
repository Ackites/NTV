//! Offline `.torrent` metainfo parsing, bounded file/base64 decoding, and zero-double-fetch
//! bounded LRU metadata cache.
//!
//! All functions in this module are pure synchronous CPU/filesystem operations and never
//! initialize the lazy Tokio runtime or `librqbit::Session`.

use std::{
    collections::{HashSet, VecDeque},
    fs::File,
    io::Read,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};

use librqbit::ValidatedTorrentMetaV1Info;
use url::Url;

use crate::{
    config::{StartStreamRequest, TorrentFileItem, TorrentInspection},
    i18n::tr,
    magnet::{self, ParsedMagnet, TorrentFileEntry},
};

/// Maximum accepted `.torrent` file size (16 MiB) for both base64 and local path inspection.
pub const MAX_TORRENT_FILE_BYTES: usize = 16 * 1024 * 1024;

/// Maximum number of inspected torrent metainfo payloads retained in the in-memory LRU cache.
pub const MAX_CACHED_TORRENTS: usize = 8;

/// Cached bencoded `.torrent` metainfo bytes and any peers observed during magnet resolution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CachedTorrent {
    /// Raw bencoded `.torrent` file bytes.
    pub torrent_bytes: Vec<u8>,
    /// Peers observed while resolving a magnet link (empty for local `.torrent` files).
    pub seen_peers: Vec<SocketAddr>,
}

/// Bounded in-memory LRU cache mapping normalized 40-char lowercase hex `info_hash` -> [`CachedTorrent`].
#[derive(Debug)]
pub struct TorrentMetadataCache {
    capacity: usize,
    entries: VecDeque<(String, CachedTorrent)>,
}

impl TorrentMetadataCache {
    /// Creates an empty LRU cache bounded to `capacity` entries (clamped to at least 1).
    pub fn new(capacity: usize) -> Self {
        let cap = capacity.max(1);
        Self {
            capacity: cap,
            entries: VecDeque::with_capacity(cap),
        }
    }

    /// Inserts or refreshes `info_hash` as the most-recently-used entry, evicting the oldest
    /// entry when at capacity.
    pub fn put(&mut self, info_hash: String, torrent_bytes: Vec<u8>, seen_peers: Vec<SocketAddr>) {
        if let Some(pos) = self.entries.iter().position(|(k, _)| k == &info_hash) {
            let existing = self.entries.remove(pos).map(|(_, v)| v);
            let merged_peers = match existing {
                Some(prev) => merge_peers(&seen_peers, &prev.seen_peers),
                None => seen_peers,
            };
            self.entries.push_back((
                info_hash,
                CachedTorrent {
                    torrent_bytes,
                    seen_peers: merged_peers,
                },
            ));
            return;
        }
        if self.entries.len() >= self.capacity {
            self.entries.pop_front();
        }
        self.entries.push_back((
            info_hash,
            CachedTorrent {
                torrent_bytes,
                seen_peers,
            },
        ));
    }

    /// Looks up `info_hash`, promoting it to most-recently-used on hit.
    pub fn get(&mut self, info_hash: &str) -> Option<CachedTorrent> {
        let pos = self.entries.iter().position(|(k, _)| k == info_hash)?;
        let (key, val) = self.entries.remove(pos)?;
        let cloned = val.clone();
        self.entries.push_back((key, val));
        Some(cloned)
    }

    /// Returns whether `info_hash` is currently cached without altering recency order.
    pub fn contains(&self, info_hash: &str) -> bool {
        self.entries.iter().any(|(k, _)| k == info_hash)
    }

    /// Number of currently cached entries.
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Returns true if the cache is empty.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Removes all entries from the cache.
    pub fn clear(&mut self) {
        self.entries.clear();
    }
}

impl Default for TorrentMetadataCache {
    fn default() -> Self {
        Self::new(MAX_CACHED_TORRENTS)
    }
}

/// Process-wide bounded 8-entry LRU cache kept outside `TorrentRuntime` so offline `.torrent`
/// inspection populates it without initializing Tokio or `librqbit::Session`.
static METADATA_CACHE: LazyLock<Mutex<TorrentMetadataCache>> =
    LazyLock::new(|| Mutex::new(TorrentMetadataCache::default()));

pub(crate) fn cache_put(info_hash: String, torrent_bytes: Vec<u8>, seen_peers: Vec<SocketAddr>) {
    if let Ok(mut guard) = METADATA_CACHE.lock() {
        guard.put(info_hash, torrent_bytes, seen_peers);
    }
}

pub(crate) fn cache_get(info_hash: &str) -> Option<CachedTorrent> {
    METADATA_CACHE
        .lock()
        .ok()
        .and_then(|mut guard| guard.get(info_hash))
}

pub(crate) fn cache_clear() {
    if let Ok(mut guard) = METADATA_CACHE.lock() {
        guard.clear();
    }
}

/// Result of offline `.torrent` bencode inspection.
#[derive(Debug, Clone)]
pub struct ParsedTorrentFile {
    /// Normalized 40-char lowercase hex BTv1 infoHash.
    pub info_hash: String,
    /// Public inspection summary for TSX callers.
    pub inspection: TorrentInspection,
    /// Full file descriptors (including padding markers) for file-selection helpers.
    pub file_entries: Vec<TorrentFileEntry>,
}

/// Pre-validated stream target resolved from [`StartStreamRequest`] plus the in-memory LRU cache.
#[derive(Debug, Clone)]
pub struct ResolvedStreamTarget {
    /// Normalized 40-character lowercase hexadecimal BTv1 infoHash.
    pub info_hash: String,
    /// Ordered, deduplicated Stremio-style sources (`req.sources` + magnet + `.torrent` announce).
    pub sources: Vec<String>,
    /// Optional BEP 53 `so=` selection parsed from a `magnet:` URI in `req.info_hash`.
    pub select_only: Option<Vec<usize>>,
    /// Inline or LRU-cached `.torrent` bytes and discovered peers, when available.
    pub cached: Option<CachedTorrent>,
    /// Offline-parsed `.torrent` metadata corresponding to `cached`, when available.
    pub parsed_torrent: Option<ParsedTorrentFile>,
}

/// Validates [`StartStreamRequest`] inputs offline (hex infoHash, `magnet:` URI, and/or inline
/// `torrent_bytes_base64`), populates or reads the bounded 8-entry LRU cache, and merges tracker
/// and peer sources without initializing the Tokio runtime.
pub fn resolve_stream_target(req: &StartStreamRequest) -> Result<ResolvedStreamTarget, String> {
    let raw_hash = req.info_hash.trim();
    let (explicit_hash, magnet_sources, select_only) = if raw_hash.is_empty() {
        (None, Vec::new(), None)
    } else if magnet::is_magnet_uri(raw_hash) {
        let parsed = magnet::parse_magnet(raw_hash)?;
        (Some(parsed.info_hash), parsed.sources, parsed.select_only)
    } else {
        (
            Some(magnet::normalize_info_hash(raw_hash)?),
            Vec::new(),
            None,
        )
    };

    let base_sources = magnet::merge_sources(&req.sources, &magnet_sources);

    if let Some(raw_b64) = req
        .torrent_bytes_base64
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let raw_bytes = decode_base64_bounded(raw_b64, MAX_TORRENT_FILE_BYTES)?;
        let parsed = parse_torrent_bytes(&raw_bytes)?;
        if let Some(ref expected) = explicit_hash
            && expected != &parsed.info_hash
        {
            return Err(tr!("torrent.invalid_info_hash"));
        }

        let prev_peers = cache_get(&parsed.info_hash)
            .map(|c| c.seen_peers)
            .unwrap_or_default();
        cache_put(
            parsed.info_hash.clone(),
            raw_bytes.clone(),
            prev_peers.clone(),
        );

        let sources = magnet::merge_sources(&base_sources, &parsed.inspection.sources);
        let info_hash = parsed.info_hash.clone();
        return Ok(ResolvedStreamTarget {
            info_hash,
            sources,
            select_only,
            cached: Some(CachedTorrent {
                torrent_bytes: raw_bytes,
                seen_peers: prev_peers,
            }),
            parsed_torrent: Some(parsed),
        });
    }

    let Some(info_hash) = explicit_hash else {
        return Err(tr!("torrent.invalid_info_hash"));
    };

    if let Some(cached) = cache_get(&info_hash)
        && let Ok(parsed) = parse_torrent_bytes(&cached.torrent_bytes)
        && parsed.info_hash == info_hash
    {
        let sources = magnet::merge_sources(&base_sources, &parsed.inspection.sources);
        return Ok(ResolvedStreamTarget {
            info_hash,
            sources,
            select_only,
            cached: Some(cached),
            parsed_torrent: Some(parsed),
        });
    }

    Ok(ResolvedStreamTarget {
        info_hash,
        sources: base_sources,
        select_only,
        cached: None,
        parsed_torrent: None,
    })
}

/// Offline-parses raw `.torrent` bencode bytes via bundled `librqbit::torrent_from_bytes`
/// without initializing Tokio or any network session.
pub fn parse_torrent_bytes(raw: &[u8]) -> Result<ParsedTorrentFile, String> {
    if raw.is_empty() {
        return Err(tr!(
            "torrent.operation_failed",
            reason = "empty torrent payload"
        ));
    }
    if raw.len() > MAX_TORRENT_FILE_BYTES {
        return Err(tr!(
            "torrent.operation_failed",
            reason = "torrent payload exceeds 16 MiB limit"
        ));
    }

    let meta = librqbit::torrent_from_bytes(raw)
        .map_err(|e| tr!("torrent.operation_failed", reason = e))?;
    let info_hash = meta.info_hash.as_string();

    let mut sources = Vec::new();
    let mut seen_trackers = HashSet::new();
    // Iterate BEP 12 `announce-list` first (via `iter_announce`), then `announce` in case
    // a torrent lists a primary tracker outside `announce-list`.
    for raw_tracker in meta.iter_announce().chain(meta.announce.iter()) {
        if let Ok(url) = std::str::from_utf8(raw_tracker.as_ref()) {
            let trimmed = url.trim();
            if magnet::is_valid_tracker_url(trimmed) && seen_trackers.insert(trimmed.to_owned()) {
                sources.push(format!("tracker:{trimmed}"));
            }
        }
    }

    let validated = meta
        .info
        .data
        .validate()
        .map_err(|e| tr!("torrent.operation_failed", reason = e))?;

    let (inspection, file_entries) =
        build_inspection_from_validated_info(info_hash.clone(), &validated, None, sources, None)?;

    Ok(ParsedTorrentFile {
        info_hash,
        inspection,
        file_entries,
    })
}

/// Re-builds a [`TorrentInspection`] from cached `.torrent` bytes enriched with a magnet URI's
/// `dn`, `tr`/`x.pe` sources, and BEP 53 `so` file selection.
pub fn inspect_cached_for_magnet(
    raw: &[u8],
    parsed: &ParsedMagnet,
) -> Result<TorrentInspection, String> {
    let parsed_file = parse_torrent_bytes(raw)?;
    if parsed_file.info_hash != parsed.info_hash {
        return Err(tr!("torrent.invalid_info_hash"));
    }

    let mut inspection = parsed_file.inspection;
    inspection.sources = magnet::merge_sources(&parsed.sources, &inspection.sources);
    if inspection.name == inspection.info_hash
        && let Some(dn) = &parsed.display_name
    {
        inspection.name = dn.clone();
    }
    inspection.default_file_idx =
        magnet::pick_default_video_file(&parsed_file.file_entries, parsed.select_only.as_deref())
            .and_then(|idx| u32::try_from(idx).ok());
    Ok(inspection)
}

/// Converts a validated `librqbit` v1 torrent info dictionary into [`TorrentInspection`] and
/// internal [`TorrentFileEntry`] descriptors.
pub fn build_inspection_from_validated_info<B: AsRef<[u8]>>(
    info_hash: String,
    validated: &ValidatedTorrentMetaV1Info<B>,
    fallback_name: Option<&str>,
    sources: Vec<String>,
    select_only: Option<&[usize]>,
) -> Result<(TorrentInspection, Vec<TorrentFileEntry>), String> {
    let mut entries = Vec::new();
    let mut files = Vec::new();

    for (idx, fd) in validated.iter_file_details().enumerate() {
        let is_padding = fd.attrs().padding;
        let components = fd.filename.to_vec();
        let rel_path = components.join("/");
        let name = components
            .last()
            .filter(|s| !s.is_empty())
            .cloned()
            .unwrap_or_else(|| rel_path.clone());
        let path_buf = fd.filename.to_pathbuf();
        let is_video = !is_padding && magnet::is_video_path(&path_buf);

        entries.push(TorrentFileEntry {
            index: idx,
            path: path_buf,
            size: fd.len,
            is_padding,
        });

        if !is_padding {
            let idx_u32 = u32::try_from(idx)
                .map_err(|_| tr!("torrent.operation_failed", reason = "file index overflow"))?;
            files.push(TorrentFileItem {
                idx: idx_u32,
                path: rel_path,
                name,
                size: fd.len,
                is_video,
            });
        }
    }

    let default_file_idx = magnet::pick_default_video_file(&entries, select_only)
        .and_then(|idx| u32::try_from(idx).ok());

    let name = validated
        .name()
        .map(|n| n.trim().to_owned())
        .filter(|n| !n.is_empty())
        .or_else(|| {
            fallback_name
                .map(str::trim)
                .filter(|n| !n.is_empty())
                .map(str::to_owned)
        })
        .or_else(|| files.first().map(|f| f.name.clone()))
        .unwrap_or_else(|| info_hash.clone());

    let is_private = validated.info().private;

    Ok((
        TorrentInspection {
            info_hash,
            name,
            sources,
            files,
            default_file_idx,
            is_private,
        },
        entries,
    ))
}

/// Resolves a filesystem path or `file://` URI into a local [`PathBuf`].
pub fn resolve_local_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(tr!(
            "torrent.operation_failed",
            reason = "empty torrent file path"
        ));
    }
    if trimmed
        .get(..7)
        .is_some_and(|head| head.eq_ignore_ascii_case("file://"))
    {
        let parsed =
            Url::parse(trimmed).map_err(|e| tr!("torrent.operation_failed", reason = e))?;
        return parsed.to_file_path().map_err(|()| {
            tr!(
                "torrent.operation_failed",
                reason = "invalid file:// torrent path"
            )
        });
    }
    Ok(PathBuf::from(trimmed))
}

/// Reads a local `.torrent` file synchronously while enforcing [`MAX_TORRENT_FILE_BYTES`] (16 MiB).
pub fn read_torrent_file_bounded(path: &Path) -> Result<Vec<u8>, String> {
    let file = File::open(path).map_err(|e| tr!("torrent.operation_failed", reason = e))?;
    if let Ok(meta) = file.metadata()
        && meta.len() > MAX_TORRENT_FILE_BYTES as u64
    {
        return Err(tr!(
            "torrent.operation_failed",
            reason = "torrent file exceeds 16 MiB limit"
        ));
    }
    let mut buf = Vec::new();
    let limit = (MAX_TORRENT_FILE_BYTES as u64) + 1;
    file.take(limit)
        .read_to_end(&mut buf)
        .map_err(|e| tr!("torrent.operation_failed", reason = e))?;
    if buf.is_empty() {
        return Err(tr!(
            "torrent.operation_failed",
            reason = "empty torrent file"
        ));
    }
    if buf.len() > MAX_TORRENT_FILE_BYTES {
        return Err(tr!(
            "torrent.operation_failed",
            reason = "torrent file exceeds 16 MiB limit"
        ));
    }
    Ok(buf)
}

/// Decodes standard RFC 4648 Base64 (ignoring ASCII whitespace) with a strict upper bound on
/// decoded byte length checked before allocation.
pub fn decode_base64_bounded(input: &str, max_decoded_bytes: usize) -> Result<Vec<u8>, String> {
    let non_ws_len = input
        .bytes()
        .filter(|b| !matches!(b, b' ' | b'\t' | b'\r' | b'\n'))
        .count();
    if non_ws_len == 0 {
        return Err(tr!(
            "torrent.operation_failed",
            reason = "empty base64 payload"
        ));
    }
    // Bound encoded length before allocating `cleaned` so oversized payloads fail in O(1) RAM.
    let max_encoded_len = max_decoded_bytes.div_ceil(3).saturating_mul(4);
    if non_ws_len > max_encoded_len {
        return Err(tr!(
            "torrent.operation_failed",
            reason = "base64 payload exceeds size limit"
        ));
    }

    let mut cleaned = Vec::with_capacity(non_ws_len);
    for b in input.bytes() {
        if !matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
            cleaned.push(b);
        }
    }

    // Count trailing '=' padding (only allowed in the final 1 or 2 bytes).
    let pad_count = cleaned.iter().rev().take_while(|&&b| b == b'=').count();
    if pad_count > 2 {
        return Err(tr!(
            "torrent.operation_failed",
            reason = "invalid base64 padding"
        ));
    }
    let has_padding = pad_count > 0;
    if has_padding && cleaned.len() % 4 != 0 {
        return Err(tr!(
            "torrent.operation_failed",
            reason = "invalid base64 length"
        ));
    }
    let data = &cleaned[..cleaned.len() - pad_count];
    if data.is_empty() || data.len() % 4 == 1 {
        return Err(tr!(
            "torrent.operation_failed",
            reason = "invalid base64 length"
        ));
    }

    let full_quads = data.len() / 4;
    let rem = data.len() % 4;
    let decoded_len = full_quads * 3
        + match rem {
            0 => 0,
            2 => 1,
            3 => 2,
            _ => unreachable!(),
        };
    if decoded_len > max_decoded_bytes {
        return Err(tr!(
            "torrent.operation_failed",
            reason = "base64 payload exceeds size limit"
        ));
    }

    let mut out = Vec::with_capacity(decoded_len);
    let (quads, tail) = data.as_chunks::<4>();
    for quad in quads {
        let a = b64_val(quad[0])?;
        let b = b64_val(quad[1])?;
        let c = b64_val(quad[2])?;
        let d = b64_val(quad[3])?;
        out.push((a << 2) | (b >> 4));
        out.push((b << 4) | (c >> 2));
        out.push((c << 6) | d);
    }

    match tail.len() {
        0 => {}
        2 => {
            let a = b64_val(tail[0])?;
            let b = b64_val(tail[1])?;
            if (b & 0x0F) != 0 {
                return Err(tr!(
                    "torrent.operation_failed",
                    reason = "invalid trailing base64 bits"
                ));
            }
            out.push((a << 2) | (b >> 4));
        }
        3 => {
            let a = b64_val(tail[0])?;
            let b = b64_val(tail[1])?;
            let c = b64_val(tail[2])?;
            if (c & 0x03) != 0 {
                return Err(tr!(
                    "torrent.operation_failed",
                    reason = "invalid trailing base64 bits"
                ));
            }
            out.push((a << 2) | (b >> 4));
            out.push((b << 4) | (c >> 2));
        }
        _ => unreachable!(),
    }

    Ok(out)
}

fn b64_val(byte: u8) -> Result<u8, String> {
    match byte {
        b'A'..=b'Z' => Ok(byte - b'A'),
        b'a'..=b'z' => Ok((byte - b'a') + 26),
        b'0'..=b'9' => Ok((byte - b'0') + 52),
        b'+' => Ok(62),
        b'/' => Ok(63),
        _ => Err(tr!(
            "torrent.operation_failed",
            reason = "invalid base64 character"
        )),
    }
}

fn merge_peers(primary: &[SocketAddr], secondary: &[SocketAddr]) -> Vec<SocketAddr> {
    let mut out = Vec::with_capacity(primary.len() + secondary.len());
    for &addr in primary.iter().chain(secondary.iter()) {
        if !out.contains(&addr) {
            out.push(addr);
        }
    }
    out
}

#[cfg(test)]
pub(crate) mod test_helpers {
    /// Encodes bytes as standard RFC 4648 Base64 (for unit and integration tests).
    pub(crate) fn encode_base64(bytes: &[u8]) -> String {
        const TABLE: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
        let (chunks, rem) = bytes.as_chunks::<3>();
        for chunk in chunks {
            let n = (u32::from(chunk[0]) << 16) | (u32::from(chunk[1]) << 8) | u32::from(chunk[2]);
            out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
            out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
            out.push(TABLE[(n & 0x3F) as usize] as char);
        }
        match rem.len() {
            1 => {
                let n = u32::from(rem[0]) << 16;
                out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
                out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
                out.push('=');
                out.push('=');
            }
            2 => {
                let n = (u32::from(rem[0]) << 16) | (u32::from(rem[1]) << 8);
                out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
                out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
                out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
                out.push('=');
            }
            _ => {}
        }
        out
    }

    fn bencode_bytes(out: &mut Vec<u8>, data: &[u8]) {
        out.extend_from_slice(data.len().to_string().as_bytes());
        out.push(b':');
        out.extend_from_slice(data);
    }

    fn bencode_str(out: &mut Vec<u8>, s: &str) {
        bencode_bytes(out, s.as_bytes());
    }

    fn bencode_int(out: &mut Vec<u8>, v: u64) {
        out.push(b'i');
        out.extend_from_slice(v.to_string().as_bytes());
        out.push(b'e');
    }

    /// Descriptor for building synthetic multi-file `.torrent` bencode fixtures in tests.
    pub(crate) struct SyntheticFile<'a> {
        pub path: &'a [&'a str],
        pub length: u64,
        pub attr: Option<&'a str>,
    }

    fn choose_piece_len(total_len: u64) -> u64 {
        let min_for_compact = total_len.div_ceil(8).max(16_384);
        min_for_compact.next_power_of_two().min(1 << 30)
    }

    /// Builds a valid single-file `.torrent` bencode payload (keys in canonical sorted order).
    pub(crate) fn build_single_file_torrent(
        name: &str,
        length: u64,
        announce: Option<&str>,
        announce_list: &[&[&str]],
        is_private: bool,
    ) -> Vec<u8> {
        let piece_len = choose_piece_len(length);
        let num_pieces = length.div_ceil(piece_len).max(1) as usize;
        let pieces = vec![0xABu8; num_pieces * 20];

        let mut out = Vec::new();
        out.push(b'd');
        if let Some(tr) = announce {
            bencode_str(&mut out, "announce");
            bencode_str(&mut out, tr);
        }
        if !announce_list.is_empty() {
            bencode_str(&mut out, "announce-list");
            out.push(b'l');
            for tier in announce_list {
                out.push(b'l');
                for tr in *tier {
                    bencode_str(&mut out, tr);
                }
                out.push(b'e');
            }
            out.push(b'e');
        }
        bencode_str(&mut out, "info");
        out.push(b'd');
        bencode_str(&mut out, "length");
        bencode_int(&mut out, length);
        bencode_str(&mut out, "name");
        bencode_str(&mut out, name);
        bencode_str(&mut out, "piece length");
        bencode_int(&mut out, piece_len);
        bencode_str(&mut out, "pieces");
        bencode_bytes(&mut out, &pieces);
        if is_private {
            bencode_str(&mut out, "private");
            bencode_int(&mut out, 1);
        }
        out.push(b'e');
        out.push(b'e');
        out
    }

    /// Builds a valid multi-file `.torrent` bencode payload (keys in canonical sorted order).
    pub(crate) fn build_multi_file_torrent(
        name: &str,
        files: &[SyntheticFile<'_>],
        announce: Option<&str>,
        announce_list: &[&[&str]],
        is_private: bool,
    ) -> Vec<u8> {
        let total_len: u64 = files.iter().map(|f| f.length).sum();
        let piece_len = choose_piece_len(total_len);
        let num_pieces = total_len.div_ceil(piece_len).max(1) as usize;
        let pieces = vec![0xCDu8; num_pieces * 20];

        let mut out = Vec::new();
        out.push(b'd');
        if let Some(tr) = announce {
            bencode_str(&mut out, "announce");
            bencode_str(&mut out, tr);
        }
        if !announce_list.is_empty() {
            bencode_str(&mut out, "announce-list");
            out.push(b'l');
            for tier in announce_list {
                out.push(b'l');
                for tr in *tier {
                    bencode_str(&mut out, tr);
                }
                out.push(b'e');
            }
            out.push(b'e');
        }
        bencode_str(&mut out, "info");
        out.push(b'd');
        bencode_str(&mut out, "files");
        out.push(b'l');
        for file in files {
            out.push(b'd');
            if let Some(attr) = file.attr {
                bencode_str(&mut out, "attr");
                bencode_str(&mut out, attr);
            }
            bencode_str(&mut out, "length");
            bencode_int(&mut out, file.length);
            bencode_str(&mut out, "path");
            out.push(b'l');
            for comp in file.path {
                bencode_str(&mut out, comp);
            }
            out.push(b'e');
            out.push(b'e');
        }
        out.push(b'e');
        bencode_str(&mut out, "name");
        bencode_str(&mut out, name);
        bencode_str(&mut out, "piece length");
        bencode_int(&mut out, piece_len);
        bencode_str(&mut out, "pieces");
        bencode_bytes(&mut out, &pieces);
        if is_private {
            bencode_str(&mut out, "private");
            bencode_int(&mut out, 1);
        }
        out.push(b'e');
        out.push(b'e');
        out
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::{test_helpers::*, *};

    #[test]
    fn base64_decoder_matches_rfc4648_vectors_and_rejects_malformed() {
        for (encoded, expected) in [
            ("Zg==", b"f".as_slice()),
            ("Zm8=", b"fo".as_slice()),
            ("Zm9v", b"foo".as_slice()),
            ("Zm9vYg==", b"foob".as_slice()),
            ("Zm9vYmE=", b"fooba".as_slice()),
            ("Zm9vYmFy", b"foobar".as_slice()),
            ("  Zm9v\r\nYmFy \t", b"foobar".as_slice()),
            ("Zm9vYg", b"foob".as_slice()),
        ] {
            assert_eq!(decode_base64_bounded(encoded, 64).unwrap(), expected);
        }

        // Reject invalid payloads and enforce decoded size cap.
        for bad in ["", "   ", "A", "A===", "A=AA", "Zm9=", "Zg!=", "AA="] {
            assert!(
                decode_base64_bounded(bad, 64).is_err(),
                "expected error for {bad:?}"
            );
        }
        assert!(decode_base64_bounded("Zm9vYmFy", 5).is_err());
    }

    #[test]
    fn parse_single_and_multi_file_synthetic_torrents_with_private_and_padding() {
        // 1. Single-file public torrent.
        let single_bytes = build_single_file_torrent(
            "Movie.2025.2160p.mkv",
            2_500_000_000,
            Some("udp://tracker.opentrackr.org:1337/announce"),
            &[],
            false,
        );
        let single = parse_torrent_bytes(&single_bytes).unwrap();
        assert_eq!(single.info_hash.len(), 40);
        assert!(
            single
                .info_hash
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        );
        assert_eq!(single.inspection.name, "Movie.2025.2160p.mkv");
        assert!(!single.inspection.is_private);
        assert_eq!(
            single.inspection.sources,
            vec!["tracker:udp://tracker.opentrackr.org:1337/announce"]
        );
        assert_eq!(single.inspection.files.len(), 1);
        assert_eq!(single.inspection.files[0].idx, 0);
        assert_eq!(single.inspection.files[0].path, "Movie.2025.2160p.mkv");
        assert_eq!(single.inspection.files[0].name, "Movie.2025.2160p.mkv");
        assert_eq!(single.inspection.files[0].size, 2_500_000_000);
        assert!(single.inspection.files[0].is_video);
        assert_eq!(single.inspection.default_file_idx, Some(0));

        // 2. Multi-file private season pack with BEP 47 padding file and multi-tier announce-list.
        let multi_bytes = build_multi_file_torrent(
            "SeasonPack.S01",
            &[
                SyntheticFile {
                    path: &["Info", "README.nfo"],
                    length: 4_096,
                    attr: None,
                },
                SyntheticFile {
                    path: &[".pad", "12288"],
                    length: 12_288,
                    attr: Some("p"),
                },
                SyntheticFile {
                    path: &["Episodes", "S01E01.mkv"],
                    length: 900_000_000,
                    attr: None,
                },
                SyntheticFile {
                    path: &["Episodes", "S01E02.mp4"],
                    length: 1_500_000_000,
                    attr: None,
                },
                SyntheticFile {
                    path: &["Subs", "S01E01.srt"],
                    length: 48_000,
                    attr: None,
                },
            ],
            Some("https://primary.private.example/announce?passkey=abc"),
            &[
                &["https://tier1.private.example/announce"],
                &["https://tier2.private.example/announce"],
            ],
            true,
        );
        let multi = parse_torrent_bytes(&multi_bytes).unwrap();
        assert_eq!(multi.inspection.name, "SeasonPack.S01");
        assert!(multi.inspection.is_private);
        assert_eq!(
            multi.inspection.sources,
            vec![
                "tracker:https://tier1.private.example/announce",
                "tracker:https://tier2.private.example/announce",
                "tracker:https://primary.private.example/announce?passkey=abc",
            ]
        );
        // Padding file (idx 1) is omitted while preserving original BitTorrent file indices.
        assert_eq!(multi.inspection.files.len(), 4);
        assert_eq!(multi.inspection.files[0].idx, 0);
        assert_eq!(multi.inspection.files[0].path, "Info/README.nfo");
        assert!(!multi.inspection.files[0].is_video);
        assert_eq!(multi.inspection.files[1].idx, 2);
        assert_eq!(multi.inspection.files[1].path, "Episodes/S01E01.mkv");
        assert_eq!(multi.inspection.files[1].name, "S01E01.mkv");
        assert!(multi.inspection.files[1].is_video);
        assert_eq!(multi.inspection.files[2].idx, 3);
        assert_eq!(multi.inspection.files[2].path, "Episodes/S01E02.mp4");
        assert!(multi.inspection.files[2].is_video);
        assert_eq!(multi.inspection.files[3].idx, 4);
        assert!(!multi.inspection.files[3].is_video);
        // Default file picks largest video (S01E02.mp4 at original idx 3).
        assert_eq!(multi.inspection.default_file_idx, Some(3));

        // 3. Non-video-only torrent yields `default_file_idx: None`.
        let non_video_bytes = build_multi_file_torrent(
            "DocsOnly",
            &[
                SyntheticFile {
                    path: &["readme.txt"],
                    length: 1024,
                    attr: None,
                },
                SyntheticFile {
                    path: &["cover.jpg"],
                    length: 65_536,
                    attr: None,
                },
            ],
            None,
            &[],
            false,
        );
        let non_video = parse_torrent_bytes(&non_video_bytes).unwrap();
        assert_eq!(non_video.inspection.default_file_idx, None);
        assert!(non_video.inspection.files.iter().all(|f| !f.is_video));

        // 4. Corrupt bencode fails cleanly.
        assert!(parse_torrent_bytes(b"not-bencode").is_err());
        assert!(parse_torrent_bytes(b"").is_err());
    }

    #[test]
    fn lru_cache_evicts_oldest_at_capacity_8_and_promotes_hits() {
        let mut lru = TorrentMetadataCache::new(MAX_CACHED_TORRENTS);
        assert!(lru.is_empty());

        for i in 0..MAX_CACHED_TORRENTS {
            let hash = format!("{i:040x}");
            lru.put(hash, vec![i as u8], Vec::new());
        }
        assert_eq!(lru.len(), MAX_CACHED_TORRENTS);

        // Promote entry 0 to MRU so entry 1 becomes the LRU victim.
        let h0 = format!("{:040x}", 0);
        let h1 = format!("{:040x}", 1);
        let h8 = format!("{:040x}", 8);
        assert_eq!(lru.get(&h0).unwrap().torrent_bytes, vec![0]);

        // Adding 9th entry evicts h1 while keeping promoted h0.
        lru.put(
            h8.clone(),
            vec![8],
            vec!["127.0.0.1:6881".parse::<SocketAddr>().unwrap()],
        );
        assert_eq!(lru.len(), MAX_CACHED_TORRENTS);
        assert!(lru.contains(&h0));
        assert!(!lru.contains(&h1));
        assert!(lru.contains(&h8));

        // Re-putting h8 with empty seen_peers preserves previously recorded peers.
        lru.put(h8.clone(), vec![88], Vec::new());
        assert_eq!(lru.len(), MAX_CACHED_TORRENTS);
        let refreshed = lru.get(&h8).unwrap();
        assert_eq!(refreshed.torrent_bytes, vec![88]);
        assert_eq!(
            refreshed.seen_peers,
            vec!["127.0.0.1:6881".parse::<SocketAddr>().unwrap()]
        );
    }

    #[test]
    fn bounded_torrent_file_reader_enforces_16_mib_limit() {
        let mut rnd = [0u8; 8];
        getrandom::fill(&mut rnd).unwrap();
        let suffix: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
        let dir = std::env::temp_dir().join(format!("ntv-torrent-meta-{suffix}"));
        fs::create_dir_all(&dir).unwrap();

        let valid_path = dir.join("sample.torrent");
        let valid_bytes = build_single_file_torrent("clip.mp4", 32_768, None, &[], false);
        fs::write(&valid_path, &valid_bytes).unwrap();
        assert_eq!(read_torrent_file_bounded(&valid_path).unwrap(), valid_bytes);

        // Reject files strictly over 16 MiB without reading unbounded memory.
        let huge_path = dir.join("oversized.torrent");
        let huge = File::create(&huge_path).unwrap();
        huge.set_len((MAX_TORRENT_FILE_BYTES as u64) + 1).unwrap();
        drop(huge);
        assert!(read_torrent_file_bounded(&huge_path).is_err());

        // Reject empty and missing paths.
        assert!(resolve_local_path("   ").is_err());
        assert!(read_torrent_file_bounded(&dir.join("missing.torrent")).is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}
