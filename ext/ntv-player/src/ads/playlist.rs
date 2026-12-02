//! Cuts a media playlist into "units" and collects each unit's traits for [`super::rules`] to judge.
//!
//! The unit boundaries:
//! - `#EXT-X-DISCONTINUITY` (the line itself belongs to no unit and is added back on rebuild as needed);
//! - within one fence group two neighbouring segments in different directories (an ad mixed in without a fence);
//! - the stretch from `#EXT-X-CUE-OUT` to `#EXT-X-CUE-IN` (an SCTE-35 ad mark).

use std::collections::HashSet;

use super::DISCONTINUITY;

/// One unit: the lines in `lines[start..end]` plus its segment traits.
#[derive(Debug, Default)]
pub(super) struct Unit {
    pub(super) start: usize,
    pub(super) end: usize,
    /// It follows a `#EXT-X-DISCONTINUITY` (otherwise it was cut out by a directory change or a CUE mark).
    pub(super) after_discontinuity: bool,
    /// It lies between `#EXT-X-CUE-OUT` and `#EXT-X-CUE-IN`.
    pub(super) cue: bool,
    pub(super) segments: usize,
    pub(super) seconds: f64,
    /// The segment directory (an absolute URL without the file name).
    pub(super) dirs: HashSet<String>,
    /// The host the segments come from.
    pub(super) hosts: HashSet<String>,
    /// The file name shape (see [`shape`]).
    pub(super) shapes: HashSet<String>,
    /// The index at the end of the file names.
    pub(super) numbers: HashSet<u64>,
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

/// Cuts the playlist into units (see the module docs).
pub(super) fn split(lines: &[&str], uri: &str) -> Vec<Unit> {
    let base = Base::new(uri);
    let mut units = vec![Unit::new(0, false, false)];
    let mut duration = 0.0;
    let mut in_cue = false;
    // The line of the current unit's last segment URL
    let mut last_segment: Option<usize> = None;
    let mut last_dir = String::new();
    for (i, &line) in lines.iter().enumerate() {
        if line == DISCONTINUITY {
            close(&mut units, i);
            units.push(Unit::new(i + 1, true, in_cue));
            last_segment = None;
        } else if line.starts_with("#EXT-X-CUE-OUT") && !line.starts_with("#EXT-X-CUE-OUT-CONT") {
            in_cue = true;
            open_at(&mut units, i, false, true);
            last_segment = None;
        } else if line.starts_with("#EXT-X-CUE-IN") {
            in_cue = false;
            open_at(&mut units, i + 1, false, false);
            last_segment = None;
        } else if let Some(rest) = line.strip_prefix("#EXTINF:") {
            duration = rest
                .split(',')
                .next()
                .and_then(|d| d.trim().parse().ok())
                .unwrap_or(0.0);
        } else if is_segment(line) {
            let full = base.resolve(line);
            let dir = dir_of(&full).to_owned();
            // The directory changed within one fence group: cut after the previous segment (this segment's #EXTINF and other tags go to the new unit)
            if let Some(prev) = last_segment
                && dir != last_dir
            {
                open_at(&mut units, prev + 1, false, in_cue);
            }
            let unit = units.last_mut().expect("at least one unit");
            unit.segments += 1;
            unit.seconds += duration;
            unit.durations.push(duration);
            unit.keyword |= has_ad_keyword(&full);
            unit.hosts.insert(host_of(&full).to_owned());
            let name = file_name(&full);
            unit.shapes.insert(shape(name));
            unit.numbers.extend(number(name));
            unit.dirs.insert(dir.clone());
            last_dir = dir;
            last_segment = Some(i);
            duration = 0.0;
        }
    }
    close(&mut units, lines.len());
    units
}

/// Ends the current unit at `end` (exclusive).
fn close(units: &mut [Unit], end: usize) {
    if let Some(last) = units.last_mut() {
        last.end = end;
    }
}

/// Opens a new unit at `start`; when the current unit has no segment yet its start and marks are changed instead, so no empty unit is left.
fn open_at(units: &mut Vec<Unit>, start: usize, after_discontinuity: bool, cue: bool) {
    let last = units.last_mut().expect("at least one unit");
    if last.segments == 0 {
        last.cue = cue;
        return;
    }
    last.end = start;
    units.push(Unit::new(start, after_discontinuity, cue));
}

pub(super) fn is_segment(line: &str) -> bool {
    !line.is_empty() && !line.starts_with('#')
}

/// A path whose directory names say it is an ad (compared directory by directory so words such as `download` do not trip it).
fn has_ad_keyword(url: &str) -> bool {
    const DIRS: &[&str] = &[
        "ad", "ads", "adv", "advert", "adverts", "guanggao", "adjump",
    ];
    let path = url.split("://").nth(1).unwrap_or(url);
    let mut parts: Vec<&str> = path.split('/').skip(1).collect();
    parts.pop(); // The file name does not count
    parts.iter().any(|p| {
        let p = p.to_ascii_lowercase();
        DIRS.contains(&p.as_str()) || p.starts_with("adjump")
    })
}

/// The file name shape: a run of digits becomes `#`, a long hash (24 or more hexadecimal digits) becomes `H<length>` and the extension is kept.
/// For example `beb7400aade000075.ts` → `beb#aade#.ts`, `0000101.ts` → `#.ts` and a 32-digit hash → `H32.ts`.
pub(super) fn shape(name: &str) -> String {
    let (stem, ext) = name.rsplit_once('.').unwrap_or((name, ""));
    let ext = ext.to_ascii_lowercase();
    if stem.len() >= 24
        && stem.bytes().all(|b| b.is_ascii_hexdigit())
        && !stem.bytes().all(|b| b.is_ascii_digit())
    {
        return format!("H{}.{ext}", stem.len());
    }
    let mut out = String::with_capacity(stem.len() + ext.len() + 1);
    let mut in_digits = false;
    for c in stem.chars() {
        if c.is_ascii_digit() {
            if !in_digits {
                out.push('#');
            }
            in_digits = true;
        } else {
            out.push(c);
            in_digits = false;
        }
    }
    out.push('.');
    out.push_str(&ext);
    out
}

/// The index at the end of the file name's body (such as `beb7400aade000075` → 75); a long hash and an oversized number are not an index.
pub(super) fn number(name: &str) -> Option<u64> {
    let stem = name.rsplit_once('.').map_or(name, |(s, _)| s);
    if shape(name).starts_with('H') {
        return None;
    }
    let digits: String = stem
        .chars()
        .rev()
        .take_while(char::is_ascii_digit)
        .collect();
    if digits.is_empty() || digits.len() > 12 {
        return None;
    }
    digits.chars().rev().collect::<String>().parse().ok()
}

/// Drops the query string and the fragment.
fn cut_query(s: &str) -> &str {
    s.find(['?', '#']).map_or(s, |i| &s[..i])
}

fn dir_of(full: &str) -> &str {
    full.rfind('/').map_or("", |i| &full[..=i])
}

fn file_name(full: &str) -> &str {
    full.rfind('/').map_or(full, |i| &full[i + 1..])
}

fn host_of(full: &str) -> &str {
    let rest = full.split_once("://").map_or(full, |(_, r)| r);
    rest.split('/').next().unwrap_or_default()
}

/// The playlist URL, used to resolve a segment's relative URL into an absolute one.
struct Base<'a> {
    scheme: &'a str,
    /// `https://host`
    origin: &'a str,
    /// `https://host/a/b/`
    dir: &'a str,
}

impl<'a> Base<'a> {
    fn new(uri: &'a str) -> Self {
        let uri = cut_query(uri);
        let host = uri.find("://").map_or(0, |i| i + 3);
        Base {
            scheme: uri.find("://").map_or("", |i| &uri[..i]),
            origin: uri[host..].find('/').map_or(uri, |i| &uri[..host + i]),
            dir: uri
                .rfind('/')
                .filter(|&i| i >= host)
                .map_or(uri, |i| &uri[..=i]),
        }
    }

    /// The segment's absolute URL (without the query string).
    fn resolve(&self, segment: &str) -> String {
        let segment = cut_query(segment);
        if segment.contains("://") {
            segment.to_owned()
        } else if let Some(rest) = segment.strip_prefix("//") {
            format!("{}://{rest}", self.scheme)
        } else if segment.starts_with('/') {
            format!("{}{segment}", self.origin)
        } else {
            format!("{}{segment}", self.dir)
        }
    }
}
