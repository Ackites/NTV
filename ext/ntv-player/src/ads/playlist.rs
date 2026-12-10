//! Cuts a media playlist into "units" and collects each unit's traits for [`super::rules`] to judge.
//!
//! The unit boundaries:
//! - `#EXT-X-DISCONTINUITY` (the line itself belongs to no unit and is added back on rebuild as needed);
//! - within one fence group two neighbouring segments in different directories (an ad mixed in without a fence);
//! - the stretch from `#EXT-X-CUE-OUT` to `#EXT-X-CUE-IN` (an SCTE-35 ad mark).

use std::borrow::Cow;

use url::Url;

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
    /// Segment indices observed in this unit.
    pub(super) numbers: Vec<u64>,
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
            ..Self::default()
        }
    }
}

/// Cuts the playlist into units in a single byte-offset pass.
pub(super) fn split(text: &str, uri: &str) -> Vec<Unit> {
    let base_url = Url::parse(uri).ok();
    let base_clean = cut_query(base_url.as_ref().map_or(uri, Url::as_str));
    let base_dir = dir_of(base_clean);
    let base_host = host_of(base_clean);
    let base_dir_keyword = has_ad_keyword_dir(base_dir);

    let mut units = vec![Unit::new(0, false, false)];
    let mut duration = 0.0;
    let mut in_cue = false;
    // Byte offset right after the current unit's last segment line.
    let mut after_last_segment: Option<usize> = None;
    let mut has_extinf = false;
    let mut last_dir = String::new();
    let mut last_dir_keyword = false;

    let mut pos = 0usize;
    for raw in text.split_inclusive('\n') {
        let line_start = pos;
        pos += raw.len();
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }

        if line.starts_with('#') {
            if let Some(rest) = line.strip_prefix("#EXTINF:") {
                has_extinf = true;
                duration = rest
                    .split(',')
                    .next()
                    .unwrap_or("")
                    .trim()
                    .parse()
                    .unwrap_or(0.0);
            } else if line == DISCONTINUITY {
                if let Some(last) = units.last_mut() {
                    last.end = line_start;
                }
                units.push(Unit::new(pos, true, in_cue));
                after_last_segment = None;
            } else if line.starts_with("#EXT-X-CUE-OUT") && !line.starts_with("#EXT-X-CUE-OUT-CONT")
            {
                in_cue = true;
                open_at(&mut units, line_start, true);
                after_last_segment = None;
            } else if line.starts_with("#EXT-X-CUE-IN") {
                in_cue = false;
                open_at(&mut units, pos, false);
                after_last_segment = None;
            }
            continue;
        }

        let seg = cut_query(line);
        let resolved: Cow<'_, str>;
        let (dir_slice, host_slice, name, keyword) = if !seg.contains('/') && !seg.contains("://") {
            // Fast path (most playlists): bare filename in the playlist's own directory.
            (base_dir, base_host, seg, base_dir_keyword)
        } else {
            resolved = match &base_url {
                Some(u) => u
                    .join(seg)
                    .map_or(Cow::Borrowed(seg), |j| Cow::Owned(j.into())),
                None => Cow::Borrowed(seg),
            };
            let full = cut_query(&resolved);
            let dir = dir_of(full);
            let kw = if dir == last_dir {
                last_dir_keyword
            } else {
                has_ad_keyword_dir(dir)
            };
            (dir, host_of(full), file_name(full), kw)
        };

        if after_last_segment.is_none() || dir_slice != last_dir {
            if let Some(split_at) = after_last_segment {
                open_at(&mut units, split_at, in_cue);
            }
            last_dir.clear();
            last_dir.push_str(dir_slice);
            last_dir_keyword = keyword;
        }

        let unit = units.last_mut().expect("at least one unit");
        if unit.segments == 0 {
            unit.dir.push_str(dir_slice);
            unit.host.push_str(host_slice);
        }
        unit.keyword |= keyword;
        unit.segments += 1;
        unit.seconds += duration;
        unit.durations.push(duration);

        let seg_shape = shape(name);
        if !unit.shapes.contains(&seg_shape) {
            unit.shapes.push(seg_shape);
        }
        if let Some(n) = number(name) {
            unit.numbers.push(n);
        }

        after_last_segment = Some(pos);
        duration = 0.0;
    }

    if !has_extinf {
        return Vec::new();
    }
    if let Some(last) = units.last_mut() {
        last.end = text.len();
    }
    units
}

/// Opens a new unit at `start`; if the current unit has no segment yet, updates its cue mark in place.
fn open_at(units: &mut Vec<Unit>, start: usize, cue: bool) {
    let last = units.last_mut().expect("at least one unit");
    if last.segments == 0 {
        last.cue = cue;
        return;
    }
    last.end = start;
    units.push(Unit::new(start, false, cue));
}

/// Directory keyword check on a resolved directory URL (`https://host/a/b/`).
fn has_ad_keyword_dir(dir: &str) -> bool {
    const DIRS: &[&str] = &[
        "ad", "ads", "adv", "advert", "adverts", "guanggao", "adjump",
    ];
    let path = dir.split_once("://").map_or(dir, |(_, r)| r);
    let Some((_, after_host)) = path.split_once('/') else {
        return false;
    };
    after_host.split('/').filter(|p| !p.is_empty()).any(|part| {
        DIRS.iter().any(|d| part.eq_ignore_ascii_case(d))
            || part
                .get(..6)
                .is_some_and(|p| p.eq_ignore_ascii_case("adjump"))
    })
}

/// Whether `stem` is a long hexadecimal hash (24+ hex digits, not purely decimal).
fn is_hex_hash(stem: &str) -> bool {
    stem.len() >= 24
        && stem.bytes().all(|b| b.is_ascii_hexdigit())
        && !stem.bytes().all(|b| b.is_ascii_digit())
}

/// The file name shape: a run of digits becomes `#`, a long hash (24+ hex digits) becomes `H<length>`, and the extension is lowercased.
/// For example `beb7400aade000075.ts` -> `beb#aade#.ts`, `0000101.ts` -> `#.ts`, and a 32-digit hash -> `H32.ts`.
pub(super) fn shape(name: &str) -> String {
    let (stem, ext) = name.rsplit_once('.').unwrap_or((name, ""));
    let ext = ext.to_ascii_lowercase();
    if is_hex_hash(stem) {
        return format!("H{}.{ext}", stem.len());
    }
    let mut out = String::with_capacity(stem.len() + ext.len() + 1);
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
    out.push_str(&ext);
    out
}

/// The index at the end of the file name's stem (such as `beb7400aade000075.ts` -> 75); a long hash or oversized number is not an index.
pub(super) fn number(name: &str) -> Option<u64> {
    let stem = name.rsplit_once('.').map_or(name, |(s, _)| s);
    if is_hex_hash(stem) {
        return None;
    }
    let prefix = stem.trim_end_matches(|c: char| c.is_ascii_digit());
    let digits = &stem[prefix.len()..];
    (1..=12)
        .contains(&digits.len())
        .then(|| digits.parse().ok())
        .flatten()
}

fn cut_query(s: &str) -> &str {
    s.split(['?', '#']).next().unwrap_or(s)
}

fn dir_of(full: &str) -> &str {
    full.rfind('/').map_or("", |i| &full[..=i])
}

fn file_name(full: &str) -> &str {
    full.rfind('/').map_or(full, |i| &full[i + 1..])
}

fn host_of(full: &str) -> &str {
    full.split_once("://")
        .map_or(full, |(_, r)| r)
        .split('/')
        .next()
        .unwrap_or_default()
}
