//! Decides which units are ads.
//!
//! The longest unit represents the feature and is always kept; the other units are compared with it (and with each other) on these traits:
//!
//! | Trait | Meaning |
//! |---|---|
//! | short | at most [`MAX_AD_SECONDS`] seconds and less than [`MAX_AD_RATIO`] of the rest of the content |
//! | other directory / host | its segment directory (host) does not overlap the feature's at all |
//! | other shape | the feature's file name shapes are stable (3 or fewer) and none of them matches |
//! | index out of line | the shape matches the feature's but the index repeats another unit's (a second numbering from scratch) or lies far from the others' range (another stream spliced in) |
//! | other frame rate | the feature's durations land on whole frames of some rate (25 fps: multiples of 0.04) while most of its segments do not |
//! | sandwiched | content on both sides, less than half the median unit duration and its index does not continue (a continuing one is a stretch of the feature) |
//! | keyword | the path holds directories such as `ad`, `adjump` or `guanggao` |
//! | CUE | it lies between `#EXT-X-CUE-OUT` and `#EXT-X-CUE-IN` |
//!
//! The verdict (any one makes it an ad):
//! - CUE;
//! - a keyword (the feature has none) and at most [`MAX_KEYWORD_SECONDS`] seconds;
//! - a `#EXT-X-DISCONTINUITY` on at least one side: short and one of "other directory / other shape / index out of line / other frame rate / sandwiched";
//! - cut out only by a directory change (no fence): short, another directory, one of "other host / other shape" and one of "sandwiched / other frame rate".
//!   Without a fence more evidence is needed: the feature itself may be split over several directories.
//!
//! "Sandwiched" has to be much shorter than the median because some sites (Ruyi, and some Liangzi sources) write a fence every 5 to 10 feature segments,
//! which makes every unit short and sandwiched; going by position alone would delete the whole episode.

use super::playlist::Unit;

/// The duration limit of an ad unit (seconds).
const MAX_AD_SECONDS: f64 = 60.0;

/// An ad unit's duration must also be less than this share of the rest of the content's total.
const MAX_AD_RATIO: f64 = 0.25;

/// "Sandwiched" has to be shorter than this share of the median unit duration.
const BETWEEN_MEDIAN_RATIO: f64 = 0.5;

/// The duration limit when the path carries an ad keyword (seconds): a keyword is strong evidence, so the duration is relaxed.
const MAX_KEYWORD_SECONDS: f64 = 120.0;

/// Only with at most this many feature file name shapes does "other shape" count as evidence (it does not with hashes or random names).
const MAX_MAIN_SHAPES: usize = 3;

/// The frame rates the fingerprint checks.
const FRAME_RATES: [f64; 5] = [24.0, 25.0, 30.0, 50.0, 60.0];

/// The share of feature segments that must land on whole frames of a rate for the feature to count as that rate.
const MAIN_RATE_RATIO: f64 = 0.9;

/// Says for every unit whether it is an ad.
pub(super) fn classify(units: &[Unit]) -> Vec<bool> {
    let mut ads = vec![false; units.len()];
    let content: Vec<usize> = (0..units.len())
        .filter(|&i| units[i].segments > 0)
        .collect();
    let Some(&main) = content
        .iter()
        .max_by(|&&a, &&b| units[a].seconds.total_cmp(&units[b].seconds))
    else {
        return ads;
    };
    let main_unit = &units[main];
    let main_rates = rates_of(main_unit);
    let total: f64 = content.iter().map(|&i| units[i].seconds).sum();
    let median = median_seconds(units, &content);
    let numbering = Numbering::new(units, &content, main_unit);
    for (pos, &i) in content.iter().enumerate() {
        if i == main {
            continue;
        }
        let unit = &units[i];
        let bounded = unit.after_discontinuity
            || units
                .get(i + 1)
                .is_some_and(|next| next.after_discontinuity);
        // A continuing index (Some(false)) is a stretch of the feature, however suspicious its position
        let sequence = numbering.check(i, unit);
        let evidence = Evidence {
            short: unit.seconds <= MAX_AD_SECONDS
                && unit.seconds < (total - unit.seconds) * MAX_AD_RATIO,
            foreign_dir: unit.dirs.is_disjoint(&main_unit.dirs),
            foreign_host: unit.hosts.is_disjoint(&main_unit.hosts),
            foreign_name: main_unit.shapes.len() <= MAX_MAIN_SHAPES
                && unit.shapes.is_disjoint(&main_unit.shapes),
            out_of_sequence: sequence == Some(true),
            foreign_rate: foreign_rate(unit, &main_rates),
            between: pos > 0
                && pos + 1 < content.len()
                && unit.seconds < median * BETWEEN_MEDIAN_RATIO
                && sequence != Some(false),
        };
        let keyword = unit.keyword && !main_unit.keyword && unit.seconds <= MAX_KEYWORD_SECONDS;
        ads[i] = if unit.cue || keyword {
            true
        } else if bounded {
            evidence.short
                && (evidence.foreign_dir
                    || evidence.foreign_name
                    || evidence.out_of_sequence
                    || evidence.foreign_rate
                    || evidence.between)
        } else {
            evidence.short
                && evidence.foreign_dir
                && (evidence.foreign_host || evidence.foreign_name)
                && (evidence.between || evidence.foreign_rate)
        };
    }
    ads
}

/// One unit's traits relative to the feature (see the module docs).
struct Evidence {
    short: bool,
    foreign_dir: bool,
    foreign_host: bool,
    foreign_name: bool,
    out_of_sequence: bool,
    foreign_rate: bool,
    between: bool,
}

/// The median duration of the content units.
fn median_seconds(units: &[Unit], content: &[usize]) -> f64 {
    let mut seconds: Vec<f64> = content.iter().map(|&i| units[i].seconds).collect();
    seconds.sort_by(f64::total_cmp);
    seconds.get(seconds.len() / 2).copied().unwrap_or(0.0)
}

/// The indices of the units whose file name shape matches the feature's: used to spot an "index out of line".
struct Numbering {
    /// (unit index, smallest index, largest index).
    ranges: Vec<(usize, u64, u64)>,
    /// An index appearing in more than one unit.
    repeated: std::collections::HashSet<u64>,
    /// The tolerance of the index range: the segment count of the whole playlist.
    slack: u64,
}

impl Numbering {
    fn new(units: &[Unit], content: &[usize], main: &Unit) -> Self {
        let mut ranges = Vec::new();
        let mut seen = std::collections::HashSet::new();
        let mut repeated = std::collections::HashSet::new();
        for &i in content {
            let unit = &units[i];
            if unit.shapes.is_disjoint(&main.shapes) {
                continue;
            }
            if let (Some(&lo), Some(&hi)) = (unit.numbers.iter().min(), unit.numbers.iter().max()) {
                ranges.push((i, lo, hi));
            }
            for &n in &unit.numbers {
                if !seen.insert(n) {
                    repeated.insert(n);
                }
            }
        }
        let slack = content.iter().map(|&i| units[i].segments as u64).sum();
        Self {
            ranges,
            repeated,
            slack,
        }
    }

    /// Whether the index is out of line: `Some(true)` when it repeats another unit's or all of it lies outside the others' range (widened by `slack`);
    /// `Some(false)` when it continues; `None` without an index to compare.
    fn check(&self, index: usize, unit: &Unit) -> Option<bool> {
        if !self.ranges.iter().any(|&(i, ..)| i == index) {
            return None;
        }
        if unit.numbers.iter().any(|n| self.repeated.contains(n)) {
            return Some(true);
        }
        let others = self.ranges.iter().filter(|&&(i, ..)| i != index);
        let (Some(lo), Some(hi)) = (
            others.clone().map(|&(_, lo, _)| lo).min(),
            others.map(|&(_, _, hi)| hi).max(),
        ) else {
            return None;
        };
        let (lo, hi) = (lo.saturating_sub(self.slack), hi.saturating_add(self.slack));
        Some(unit.numbers.iter().all(|&n| n < lo || n > hi))
    }
}

/// Whether a duration lands on a whole frame of `fps` (a tolerance of 0.02 frames, covering the rounding of 6 decimals).
fn on_grid(seconds: f64, fps: f64) -> bool {
    let frames = seconds * fps;
    (frames - frames.round()).abs() < 0.02
}

/// The feature's frame rate: the rates whose whole frames nearly every segment lands on.
fn rates_of(unit: &Unit) -> Vec<f64> {
    let total = unit.durations.len() as f64;
    FRAME_RATES
        .into_iter()
        .filter(|&fps| {
            let fit = unit.durations.iter().filter(|&&d| on_grid(d, fps)).count() as f64;
            fit >= total * MAIN_RATE_RATIO
        })
        .collect()
}

/// Another frame rate: the feature's rate is known and more than half of this unit's segments (at least 2) land on no feature rate.
fn foreign_rate(unit: &Unit, main_rates: &[f64]) -> bool {
    if main_rates.is_empty() || unit.durations.len() < 2 {
        return false;
    }
    let fit = unit
        .durations
        .iter()
        .filter(|&&d| main_rates.iter().any(|&fps| on_grid(d, fps)))
        .count();
    fit * 2 < unit.durations.len()
}
