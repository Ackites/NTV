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

use std::collections::{HashMap, hash_map::Entry};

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
    let rates = main_rates(main_unit);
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
        // A continuing index (`Some(false)`) is a stretch of the feature, however suspicious its position.
        let sequence = numbering.check(i, unit);
        let short =
            unit.seconds <= MAX_AD_SECONDS && unit.seconds < (total - unit.seconds) * MAX_AD_RATIO;
        let foreign_dir = unit.dir != main_unit.dir;
        let foreign_host = unit.host != main_unit.host;
        let foreign_name = main_unit.shapes.len() <= MAX_MAIN_SHAPES
            && shapes_disjoint(&unit.shapes, &main_unit.shapes);
        let out_of_sequence = sequence == Some(true);
        let foreign_rate = foreign_rate(unit, &rates);
        let between = pos > 0
            && pos + 1 < content.len()
            && unit.seconds < median * BETWEEN_MEDIAN_RATIO
            && sequence != Some(false);
        let keyword = unit.keyword && !main_unit.keyword && unit.seconds <= MAX_KEYWORD_SECONDS;

        ads[i] = if unit.cue || keyword {
            true
        } else if bounded {
            short && (foreign_dir || foreign_name || out_of_sequence || foreign_rate || between)
        } else {
            short && foreign_dir && (foreign_host || foreign_name) && (between || foreign_rate)
        };
    }
    ads
}

fn shapes_disjoint(a: &[String], b: &[String]) -> bool {
    !a.iter().any(|x| b.contains(x))
}

fn median_seconds(units: &[Unit], content: &[usize]) -> f64 {
    let mut seconds: Vec<f64> = content.iter().map(|&i| units[i].seconds).collect();
    if seconds.is_empty() {
        return 0.0;
    }
    let mid = seconds.len() / 2;
    *seconds.select_nth_unstable_by(mid, f64::total_cmp).1
}

/// Checks segment indices across units whose file name shape matches the feature's.
struct Numbering {
    participates: Vec<bool>,
    has_repeat: Vec<bool>,
    /// `(unit_index, min_number, max_number)` for each participating unit.
    bounds: Vec<(usize, u64, u64)>,
    /// Range tolerance: total segments across the playlist.
    slack: u64,
}

impl Numbering {
    fn new(units: &[Unit], content: &[usize], main: &Unit) -> Self {
        let mut participates = vec![false; units.len()];
        let mut has_repeat = vec![false; units.len()];
        let mut bounds = Vec::new();
        let mut seen: HashMap<u64, usize> = HashMap::new();
        let mut slack = 0u64;

        for &i in content {
            let unit = &units[i];
            slack += unit.segments as u64;
            if unit.numbers.is_empty() || shapes_disjoint(&unit.shapes, &main.shapes) {
                continue;
            }
            participates[i] = true;
            let (mut lo, mut hi) = (u64::MAX, 0u64);
            for &num in &unit.numbers {
                lo = lo.min(num);
                hi = hi.max(num);
                match seen.entry(num) {
                    Entry::Vacant(e) => {
                        e.insert(i);
                    }
                    Entry::Occupied(e) if *e.get() != i => {
                        has_repeat[i] = true;
                        has_repeat[*e.get()] = true;
                    }
                    Entry::Occupied(_) => {}
                }
            }
            bounds.push((i, lo, hi));
        }

        Self {
            participates,
            has_repeat,
            bounds,
            slack,
        }
    }

    /// `Some(true)` when the index repeats another unit's or lies completely outside the others'
    /// range (widened by `slack`); `Some(false)` when it continues; `None` without comparable indices.
    fn check(&self, index: usize, unit: &Unit) -> Option<bool> {
        if !self.participates[index] {
            return None;
        }
        if self.has_repeat[index] {
            return Some(true);
        }
        if self.bounds.len() < 2 {
            return None;
        }
        let (other_lo, other_hi) = self
            .bounds
            .iter()
            .filter(|&&(u, _, _)| u != index)
            .fold((u64::MAX, 0u64), |(lo, hi), &(_, a, b)| {
                (lo.min(a), hi.max(b))
            });
        let lo = other_lo.saturating_sub(self.slack);
        let hi = other_hi.saturating_add(self.slack);
        Some(unit.numbers.iter().all(|&n| n < lo || n > hi))
    }
}

/// Whether a duration lands on a whole frame of `fps` (0.02-frame tolerance for 6-decimal rounding).
fn on_grid(seconds: f64, fps: f64) -> bool {
    let frames = seconds * fps;
    (frames - frames.round()).abs() < 0.02
}

/// Frame rates whose whole frames nearly every feature segment lands on.
fn main_rates(unit: &Unit) -> Vec<f64> {
    if unit.durations.is_empty() {
        return Vec::new();
    }
    let threshold = unit.durations.len() as f64 * MAIN_RATE_RATIO;
    FRAME_RATES
        .into_iter()
        .filter(|&fps| {
            unit.durations.iter().filter(|&&d| on_grid(d, fps)).count() as f64 >= threshold
        })
        .collect()
}

/// Another frame rate: the feature's rate is known and more than half of this unit's segments (at least 2) land on none of them.
fn foreign_rate(unit: &Unit, rates: &[f64]) -> bool {
    if rates.is_empty() || unit.durations.len() < 2 {
        return false;
    }
    let fit = unit
        .durations
        .iter()
        .filter(|&&d| rates.iter().any(|&fps| on_grid(d, fps)))
        .count();
    fit * 2 < unit.durations.len()
}
