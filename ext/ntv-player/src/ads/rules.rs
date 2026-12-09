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
//! "Sandwiched" has to be much shorter than the median because some sites (ry, and some lz sources) write a fence every 5 to 10 feature segments,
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
    let main_rates = rates_mask(main_unit);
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
            foreign_dir: unit.dir != main_unit.dir,
            foreign_host: unit.host != main_unit.host,
            foreign_name: main_unit.shapes.len() <= MAX_MAIN_SHAPES
                && shapes_disjoint(&unit.shapes, &main_unit.shapes),
            out_of_sequence: sequence == Some(true),
            foreign_rate: foreign_rate(unit, main_rates),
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

#[inline]
fn shapes_disjoint(a: &[String], b: &[String]) -> bool {
    !a.iter().any(|x| b.iter().any(|y| x == y))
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
    if seconds.is_empty() {
        return 0.0;
    }
    let mid = seconds.len() / 2;
    *seconds.select_nth_unstable_by(mid, f64::total_cmp).1
}

/// O(R log R) interval-based index checker for units whose file name shape matches the feature's.
/// Precomputes per-unit overlap flags and global top-2 min/max bounds so every `check()` runs in O(1) for monotonic units.
struct Numbering {
    /// Whether unit `i` participates (shape overlaps main and has at least one numeric index).
    participates: Vec<bool>,
    /// Whether unit `i` shares any numeric index with another participating unit.
    has_repeat: Vec<bool>,
    /// Number of participating units.
    count: usize,
    /// Smallest and second-smallest `num_min` across participating units, with the unit index holding `min1`.
    min1: u64,
    min1_unit: usize,
    min2: u64,
    /// Largest and second-largest `num_max` across participating units, with the unit index holding `max1`.
    max1: u64,
    max1_unit: usize,
    max2: u64,
    /// The tolerance of the index range: the segment count of the whole playlist.
    slack: u64,
}

impl Numbering {
    fn new(units: &[Unit], content: &[usize], main: &Unit) -> Self {
        let n = units.len();
        let mut participates = vec![false; n];
        let mut has_repeat = vec![false; n];
        let mut intervals: Vec<(u64, u64, usize)> = Vec::with_capacity(content.len());
        let mut count = 0usize;

        let (mut min1, mut min1_unit, mut min2) = (u64::MAX, usize::MAX, u64::MAX);
        let (mut max1, mut max1_unit, mut max2) = (0u64, usize::MAX, 0u64);
        let mut slack = 0u64;

        let mut unit_runs: Vec<(u64, u64)> = Vec::new();
        for &i in content {
            let unit = &units[i];
            slack += unit.segments as u64;
            if unit.number_runs.is_empty() || shapes_disjoint(&unit.shapes, &main.shapes) {
                continue;
            }
            participates[i] = true;
            count += 1;

            let lo = unit.num_min;
            let hi = unit.num_max;
            if lo < min1 {
                min2 = min1;
                min1 = lo;
                min1_unit = i;
            } else if lo < min2 {
                min2 = lo;
            }
            if hi > max1 {
                max2 = max1;
                max1 = hi;
                max1_unit = i;
            } else if hi > max2 {
                max2 = hi;
            }

            // Normalize intra-unit runs into disjoint intervals so intra-unit duplicates never count as cross-unit repeats
            if unit.number_runs.len() == 1 {
                let (a, b) = unit.number_runs[0];
                intervals.push((a, b, i));
            } else {
                unit_runs.clear();
                unit_runs.extend_from_slice(&unit.number_runs);
                unit_runs.sort_unstable();
                let mut cur = unit_runs[0];
                for &(a, b) in &unit_runs[1..] {
                    if a <= cur.1.saturating_add(1) {
                        if b > cur.1 {
                            cur.1 = b;
                        }
                    } else {
                        intervals.push((cur.0, cur.1, i));
                        cur = (a, b);
                    }
                }
                intervals.push((cur.0, cur.1, i));
            }
        }

        // Sweep sorted intervals tracking the top-2 distinct units with largest `end` so far
        if count >= 2 {
            intervals.sort_unstable_by_key(|&(start, end, _)| (start, end));
            let mut end1: u64 = 0;
            let mut uid1: usize = usize::MAX;
            let mut end2: u64 = 0;
            let mut uid2: usize = usize::MAX;
            for &(start, end, uid) in &intervals {
                if uid1 != usize::MAX && uid != uid1 && start <= end1 {
                    has_repeat[uid] = true;
                    has_repeat[uid1] = true;
                } else if uid2 != usize::MAX && uid != uid2 && start <= end2 {
                    has_repeat[uid] = true;
                    has_repeat[uid2] = true;
                }
                // Update top-2 distinct-unit max ends
                if uid == uid1 {
                    if end > end1 {
                        end1 = end;
                    }
                } else if uid1 == usize::MAX || end >= end1 {
                    end2 = end1;
                    uid2 = uid1;
                    end1 = end;
                    uid1 = uid;
                } else if uid == uid2 {
                    if end > end2 {
                        end2 = end;
                    }
                } else if uid2 == usize::MAX || end > end2 {
                    end2 = end;
                    uid2 = uid;
                }
            }
        }

        Self {
            participates,
            has_repeat,
            count,
            min1,
            min1_unit,
            min2,
            max1,
            max1_unit,
            max2,
            slack,
        }
    }

    /// Whether the index is out of line: `Some(true)` when it repeats another unit's or all of it lies outside the others' range (widened by `slack`);
    /// `Some(false)` when it continues; `None` without an index to compare.
    #[inline]
    fn check(&self, index: usize, unit: &Unit) -> Option<bool> {
        if !self.participates[index] {
            return None;
        }
        if self.has_repeat[index] {
            return Some(true);
        }
        if self.count < 2 {
            return None;
        }
        let other_lo = if index == self.min1_unit {
            self.min2
        } else {
            self.min1
        };
        let other_hi = if index == self.max1_unit {
            self.max2
        } else {
            self.max1
        };
        let lo = other_lo.saturating_sub(self.slack);
        let hi = other_hi.saturating_add(self.slack);
        if unit.num_max < lo || unit.num_min > hi {
            return Some(true);
        }
        if (unit.num_min >= lo && unit.num_min <= hi) || (unit.num_max >= lo && unit.num_max <= hi)
        {
            return Some(false);
        }
        // Only possible when the unit has numbers both below `lo` and above `hi`
        Some(unit.number_runs.iter().all(|&(a, b)| b < lo || a > hi))
    }
}

/// Whether a duration lands on a whole frame of `fps` (a tolerance of 0.02 frames, covering the rounding of 6 decimals).
#[inline]
fn on_grid(seconds: f64, fps: f64) -> bool {
    let frames = seconds * fps;
    (frames - frames.round()).abs() < 0.02
}

/// Single-pass bitmask of feature frame rates whose whole frames nearly every segment lands on (bit `k` corresponds to `FRAME_RATES[k]`).
fn rates_mask(unit: &Unit) -> u8 {
    if unit.durations.is_empty() {
        return 0;
    }
    let mut fits = [0usize; FRAME_RATES.len()];
    for &d in &unit.durations {
        for (k, &fps) in FRAME_RATES.iter().enumerate() {
            fits[k] += usize::from(on_grid(d, fps));
        }
    }
    let threshold = unit.durations.len() as f64 * MAIN_RATE_RATIO;
    let mut mask = 0u8;
    for (k, &fit) in fits.iter().enumerate() {
        if fit as f64 >= threshold {
            mask |= 1 << k;
        }
    }
    mask
}

/// Another frame rate: the feature's rate is known and more than half of this unit's segments (at least 2) land on no feature rate.
fn foreign_rate(unit: &Unit, main_rates: u8) -> bool {
    if main_rates == 0 || unit.durations.len() < 2 {
        return false;
    }
    let mut fit = 0usize;
    for &d in &unit.durations {
        let mut matched = false;
        let mut m = main_rates;
        while m != 0 {
            let k = m.trailing_zeros() as usize;
            m &= m - 1;
            if on_grid(d, FRAME_RATES[k]) {
                matched = true;
                break;
            }
        }
        fit += usize::from(matched);
    }
    fit * 2 < unit.durations.len()
}
