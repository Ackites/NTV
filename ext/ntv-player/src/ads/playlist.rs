//! Cuts a media playlist into "units" and collects each unit's traits for [`super::rules`] to judge.
//!
//! The unit boundaries:
//! - `#EXT-X-DISCONTINUITY` (the line itself belongs to no unit and is added back on rebuild as needed);
//! - within one fence group two neighbouring segments in different directories (an ad mixed in without a fence);
//! - the stretch from `#EXT-X-CUE-OUT` to `#EXT-X-CUE-IN` (an SCTE-35 ad mark).
//!
//! Performance invariants:
//! - Each non-empty unit has a single directory and a single host (any directory change opens a new unit),
//!   avoiding per-unit `HashSet<String>` allocations.
//! - Simple relative segment names (no `/`, no `://`) borrow the playlist's pre-parsed base directory and host with zero heap allocation.
//! - Segment index runs are stored as compact inclusive ranges `(lo, hi)` instead of a `HashSet<u64>` per unit.

use super::DISCONTINUITY;

/// One unit: the byte slice `text[start..end]` plus its segment traits.
#[derive(Debug, Default)]
pub(super) struct Unit {
    /// Start byte offset in the source playlist text.
    pub(super) start: usize,
    /// Exclusive end byte offset in the source playlist text.
    pub(super) end: usize,
    /// It follows a `#EXT-X-DISCONTINUITY` (otherwise it was cut out by a directory change or a CUE mark).
    pub(super) after_discontinuity: bool,
    /// It lies between `#EXT-X-CUE-OUT` and `#EXT-X-CUE-IN`.
    pub(super) cue: bool,
    pub(super) segments: usize,
    pub(super) seconds: f64,
    /// The single segment directory of this unit (an absolute URL without the file name).
    pub(super) dir: String,
    /// The single host the segments of this unit come from.
    pub(super) host: String,
    /// Distinct file name shapes observed in this unit (usually 1–3 entries).
    pub(super) shapes: Vec<String>,
    /// Inclusive runs of segment numbers observed in this unit (1 run for monotonic sequences).
    pub(super) number_runs: Vec<(u64, u64)>,
    /// Smallest and largest segment number in this unit (`num_min <= num_max` when `!number_runs.is_empty()`).
    pub(super) num_min: u64,
    pub(super) num_max: u64,
    /// The duration of every segment (for the frame rate fingerprint).
    pub(super) durations: Vec<f64>,
    /// Some segment's path carries an ad keyword.
    pub(super) keyword: bool,
}

impl Unit {
    fn new(start: usize, after_discontinuity: bool, cue: bool) -> Self {
        Self {
            start,
            after_discontinuity,
            cue,
            num_min: u64::MAX,
            ..Self::default()
        }
    }

    #[inline]
    fn push_number(&mut self, n: u64) {
        if n < self.num_min {
            self.num_min = n;
        }
        if n > self.num_max {
            self.num_max = n;
        }
        if let Some(last) = self.number_runs.last_mut()
            && n >= last.0
            && n <= last.1.saturating_add(1)
        {
            if n > last.1 {
                last.1 = n;
            }
            return;
        }
        self.number_runs.push((n, n));
    }

    #[inline]
    fn push_shape(&mut self, candidate: &str) {
        if !self.shapes.iter().any(|s| s == candidate) {
            self.shapes.push(candidate.to_owned());
        }
    }
}

/// Cuts the playlist into units in a single byte-offset pass (see module docs).
pub(super) fn split(text: &str, uri: &str) -> Vec<Unit> {
    let base = Base::new(uri);
    let mut units = Vec::with_capacity(8);
    units.push(Unit::new(0, false, false));

    let mut duration = 0.0;
    let mut in_cue = false;
    // Byte offset right after the current unit's last segment line (start of the following line)
    let mut after_last_segment: Option<usize> = None;
    let mut has_extinf = false;

    // Scratch buffers reused across all segments to avoid per-segment heap allocations
    let mut scratch_full = String::new();
    let mut scratch_shape = String::new();
    let mut last_dir = String::new();
    let mut last_dir_keyword = false;

    let bytes = text.as_bytes();
    let mut pos = 0usize;
    while pos < bytes.len() {
        let line_start = pos;
        let line_end = match bytes[pos..].iter().position(|&b| b == b'\n') {
            Some(rel) => pos + rel,
            None => bytes.len(),
        };
        let next_pos = if line_end < bytes.len() {
            line_end + 1
        } else {
            bytes.len()
        };
        pos = next_pos;

        let raw = &text[line_start..line_end];
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }

        if line.as_bytes()[0] == b'#' {
            if let Some(rest) = line.strip_prefix("#EXTINF:") {
                has_extinf = true;
                duration = parse_extinf(rest);
            } else if line == DISCONTINUITY {
                close(&mut units, line_start);
                units.push(Unit::new(next_pos, true, in_cue));
                after_last_segment = None;
            } else if line.starts_with("#EXT-X-CUE-OUT") && !line.starts_with("#EXT-X-CUE-OUT-CONT")
            {
                in_cue = true;
                open_at(&mut units, line_start, false, true);
                after_last_segment = None;
            } else if line.starts_with("#EXT-X-CUE-IN") {
                in_cue = false;
                open_at(&mut units, next_pos, false, false);
                after_last_segment = None;
            }
            continue;
        }

        // Segment line: resolve directory, host, file name and ad-keyword trait without per-segment allocations
        let seg = cut_query(line);
        let (dir_slice, host_slice, name, keyword) =
            if !seg.as_bytes().contains(&b'/') && !seg.contains("://") {
                // Fast path (most playlists): relative filename in the playlist's own directory
                (base.dir, base.host, seg, base.dir_keyword)
            } else {
                base.resolve_into(seg, &mut scratch_full);
                let dir = dir_of(&scratch_full);
                let host = host_of(&scratch_full);
                let name = file_name(&scratch_full);
                let kw = if dir == last_dir {
                    last_dir_keyword
                } else {
                    has_ad_keyword_dir(dir)
                };
                (dir, host, name, kw)
            };

        let dir_changed = after_last_segment.is_none() || dir_slice != last_dir;
        if dir_changed {
            if let Some(split_at) = after_last_segment {
                open_at(&mut units, split_at, false, in_cue);
            }
            last_dir.clear();
            last_dir.push_str(dir_slice);
            last_dir_keyword = keyword;
        }

        let unit = units.last_mut().expect("at least one unit");
        if unit.segments == 0 {
            unit.dir.push_str(dir_slice);
            unit.host.push_str(host_slice);
            unit.keyword = keyword;
        } else {
            unit.keyword |= keyword;
        }
        unit.segments += 1;
        unit.seconds += duration;
        unit.durations.push(duration);

        let (stem, ext) = name.rsplit_once('.').unwrap_or((name, ""));
        let is_hash = is_hex_hash(stem);
        shape_into(stem, ext, is_hash, &mut scratch_shape);
        unit.push_shape(&scratch_shape);
        if let Some(n) = number_from_stem(stem, is_hash) {
            unit.push_number(n);
        }

        after_last_segment = Some(next_pos);
        duration = 0.0;
    }

    if !has_extinf {
        return Vec::new();
    }
    close(&mut units, bytes.len());
    units
}

/// Fast parser for `#EXTINF:<duration>,...` avoiding generic float parsing on common decimal forms.
#[inline]
fn parse_extinf(rest: &str) -> f64 {
    let bytes = rest.as_bytes();
    let end = bytes.iter().position(|&b| b == b',').unwrap_or(bytes.len());
    let s = rest[..end].trim();
    if let Some(v) = parse_simple_decimal(s.as_bytes()) {
        return v;
    }
    s.parse().unwrap_or(0.0)
}

#[inline]
fn parse_simple_decimal(bytes: &[u8]) -> Option<f64> {
    if bytes.is_empty() || bytes.len() > 16 {
        return None;
    }
    let mut int_part: u64 = 0;
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        int_part = int_part * 10 + u64::from(bytes[i] - b'0');
        i += 1;
    }
    if i == bytes.len() {
        return Some(int_part as f64);
    }
    if bytes[i] != b'.' {
        return None;
    }
    i += 1;
    let mut frac_part: u64 = 0;
    let mut scale: f64 = 1.0;
    while i < bytes.len() {
        let b = bytes[i];
        if !b.is_ascii_digit() {
            return None;
        }
        frac_part = frac_part * 10 + u64::from(b - b'0');
        scale *= 10.0;
        i += 1;
    }
    Some(int_part as f64 + (frac_part as f64) / scale)
}

/// Ends the current unit at `end` (exclusive).
#[inline]
fn close(units: &mut [Unit], end: usize) {
    if let Some(last) = units.last_mut() {
        last.end = end;
    }
}

/// Opens a new unit at `start`; when the current unit has no segment yet its start and marks are changed instead, so no empty unit is left.
#[inline]
fn open_at(units: &mut Vec<Unit>, start: usize, after_discontinuity: bool, cue: bool) {
    let last = units.last_mut().expect("at least one unit");
    if last.segments == 0 {
        last.cue = cue;
        return;
    }
    last.end = start;
    units.push(Unit::new(start, after_discontinuity, cue));
}

#[inline]
pub(super) fn is_segment(line: &str) -> bool {
    !line.is_empty() && line.as_bytes()[0] != b'#'
}

/// Zero-allocation directory keyword check on a resolved directory URL (`https://host/a/b/`).
fn has_ad_keyword_dir(dir: &str) -> bool {
    const DIRS: &[&[u8]] = &[
        b"ad",
        b"ads",
        b"adv",
        b"advert",
        b"adverts",
        b"guanggao",
        b"adjump",
    ];
    let path = dir.split_once("://").map_or(dir, |(_, r)| r);
    // Skip the host component; trailing empty component after final `/` is skipped too
    let Some((_, after_host)) = path.split_once('/') else {
        return false;
    };
    let trimmed = after_host.strip_suffix('/').unwrap_or(after_host);
    for part in trimmed.split('/') {
        let b = part.as_bytes();
        if b.is_empty() {
            continue;
        }
        if DIRS.iter().any(|d| b.eq_ignore_ascii_case(d))
            || (b.len() >= 6 && b[..6].eq_ignore_ascii_case(b"adjump"))
        {
            return true;
        }
    }
    false
}

/// Whether `stem` is a long hexadecimal hash (24+ hex digits, not purely decimal).
#[inline]
fn is_hex_hash(stem: &str) -> bool {
    let bytes = stem.as_bytes();
    if bytes.len() < 24 {
        return false;
    }
    let mut all_decimal = true;
    for &b in bytes {
        if !b.is_ascii_hexdigit() {
            return false;
        }
        if !b.is_ascii_digit() {
            all_decimal = false;
        }
    }
    !all_decimal
}

/// Writes the file name shape into `out` without extra intermediate allocations.
fn shape_into(stem: &str, ext: &str, is_hash: bool, out: &mut String) {
    out.clear();
    if is_hash {
        use std::fmt::Write;
        let _ = write!(out, "H{}.", stem.len());
        push_ascii_lowercase(out, ext);
        return;
    }
    let mut in_digits = false;
    for c in stem.chars() {
        if c.is_ascii_digit() {
            if !in_digits {
                out.push('#');
                in_digits = true;
            }
        } else {
            out.push(c);
            in_digits = false;
        }
    }
    out.push('.');
    push_ascii_lowercase(out, ext);
}

#[inline]
fn push_ascii_lowercase(out: &mut String, s: &str) {
    if s.bytes().all(|b| !b.is_ascii_uppercase()) {
        out.push_str(s);
    } else {
        for c in s.chars() {
            out.push(c.to_ascii_lowercase());
        }
    }
}

/// The file name shape: a run of digits becomes `#`, a long hash (24 or more hexadecimal digits) becomes `H<length>` and the extension is kept.
/// For example `beb7400aade000075.ts` → `beb#aade#.ts`, `0000101.ts` → `#.ts` and a 32-digit hash → `H32.ts`.
#[cfg(test)]
pub(super) fn shape(name: &str) -> String {
    let (stem, ext) = name.rsplit_once('.').unwrap_or((name, ""));
    let mut out = String::with_capacity(stem.len() + ext.len() + 1);
    shape_into(stem, ext, is_hex_hash(stem), &mut out);
    out
}

/// Zero-allocation trailing index extraction from a file name stem.
#[inline]
fn number_from_stem(stem: &str, is_hash: bool) -> Option<u64> {
    if is_hash {
        return None;
    }
    let bytes = stem.as_bytes();
    let mut start = bytes.len();
    while start > 0 && bytes[start - 1].is_ascii_digit() {
        start -= 1;
    }
    let len = bytes.len() - start;
    if len == 0 || len > 12 {
        return None;
    }
    let mut val: u64 = 0;
    for &b in &bytes[start..] {
        val = val * 10 + u64::from(b - b'0');
    }
    Some(val)
}

/// The index at the end of the file name's body (such as `beb7400aade000075` → 75); a long hash and an oversized number are not an index.
#[cfg(test)]
pub(super) fn number(name: &str) -> Option<u64> {
    let stem = name.rsplit_once('.').map_or(name, |(s, _)| s);
    number_from_stem(stem, is_hex_hash(stem))
}

/// Drops the query string and the fragment.
#[inline]
fn cut_query(s: &str) -> &str {
    let bytes = s.as_bytes();
    match bytes.iter().position(|&b| b == b'?' || b == b'#') {
        Some(i) => &s[..i],
        None => s,
    }
}

#[inline]
fn dir_of(full: &str) -> &str {
    full.rfind('/').map_or("", |i| &full[..=i])
}

#[inline]
fn file_name(full: &str) -> &str {
    full.rfind('/').map_or(full, |i| &full[i + 1..])
}

#[inline]
fn host_of(full: &str) -> &str {
    let rest = full.split_once("://").map_or(full, |(_, r)| r);
    rest.split('/').next().unwrap_or_default()
}

/// The playlist URL, used to resolve a segment's relative URL into an absolute one.
struct Base<'a> {
    scheme: &'a str,
    /// `https://host`
    origin: &'a str,
    /// `host`
    host: &'a str,
    /// `https://host/a/b/`
    dir: &'a str,
    /// Precomputed ad-keyword status of `dir`.
    dir_keyword: bool,
}

impl<'a> Base<'a> {
    fn new(uri: &'a str) -> Self {
        let uri = cut_query(uri);
        let scheme_end = uri.find("://");
        let host_start = scheme_end.map_or(0, |i| i + 3);
        let origin = uri[host_start..]
            .find('/')
            .map_or(uri, |i| &uri[..host_start + i]);
        let host = &origin[host_start..];
        let dir = uri
            .rfind('/')
            .filter(|&i| i >= host_start)
            .map_or(uri, |i| &uri[..=i]);
        Base {
            scheme: scheme_end.map_or("", |i| &uri[..i]),
            origin,
            host,
            dir,
            dir_keyword: has_ad_keyword_dir(dir),
        }
    }

    /// Resolves `segment` (already stripped of query/fragment) into `out` reusing its capacity.
    #[inline]
    fn resolve_into(&self, segment: &str, out: &mut String) {
        out.clear();
        if segment.contains("://") {
            out.push_str(segment);
        } else if let Some(rest) = segment.strip_prefix("//") {
            out.push_str(self.scheme);
            out.push_str("://");
            out.push_str(rest);
        } else if segment.starts_with('/') {
            out.push_str(self.origin);
            out.push_str(segment);
        } else {
            out.push_str(self.dir);
            out.push_str(segment);
        }
    }
}
