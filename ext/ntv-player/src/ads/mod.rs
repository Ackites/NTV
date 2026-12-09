//! Ad stripping: removing the ad segments a resource site splices into an HLS on-demand playlist. It runs before the player, the downloader and the casting proxy parse a playlist and only does text processing.
//!
//! Resource sites often splice a fixed ad into the feature (measured on sites lz, bf and ff), each with its own traits:
//! - lz and bf: the ad segments sit in a different directory from the feature (`/20261003/84_.../`, `/video/adjump/...`) and are fenced with `#EXT-X-DISCONTINUITY`;
//! - ff: the ad shares the feature's directory and hash-style file names, but is cut at 30 frames (durations 4.866667, 3.333333...) while the feature is 25 frames (durations being multiples of 0.04);
//! - some sites write no fence and simply mix ad segments from elsewhere into the playlist, or mark ads with SCTE-35's `#EXT-X-CUE-OUT` / `#EXT-X-CUE-IN`.
//!
//! The flow (only on-demand playlists carrying `#EXT-X-ENDLIST` are touched, live ones are left alone):
//! 1. [`playlist`]: the playlist is cut into "units" by byte range in a single pass with zero per-segment allocations in the common case;
//! 2. [`rules`]: the longest unit is the feature and is always kept; the other units are judged by their traits (directory, host, file name shape, index, frame rate, path keywords,
//!    position) in O(U log U) time to tell whether they are ads;
//! 3. [`rebuild`]: the playlist is rebuilt directly into a pre-sized output buffer without the ad units: global tags are kept, the `#EXT-X-KEY` / `#EXT-X-MAP` of a removed unit
//!    is carried over before the next kept segment and a fence is added where something was removed (the timestamps on the two sides need not be continuous).
//!
//! The safeguard: when the total duration to remove exceeds [`MAX_REMOVED_RATIO`] of the feature the recognition is taken to be wrong and the playlist plays as it is.

mod playlist;
mod rebuild;
mod rules;

#[cfg(test)]
mod tests;

/// The discontinuity tag.
const DISCONTINUITY: &str = "#EXT-X-DISCONTINUITY";

/// The limit on the total duration removed as a share of the feature: beyond it the recognition is taken to be wrong and nothing is removed.
const MAX_REMOVED_RATIO: f64 = 0.2;

/// The playlist without ads, and how much was removed.
#[derive(Debug)]
pub(crate) struct Stripped {
    pub(crate) playlist: String,
    /// The number of ad units removed.
    pub(crate) groups: usize,
    /// The number of segments removed.
    pub(crate) segments: usize,
    /// The total duration removed (seconds).
    pub(crate) seconds: f64,
}

/// Fast byte-level check for `#EXT-X-ENDLIST`: checks the last 256 bytes first (where VOD playlists place it),
/// then falls back to scanning the prefix with `TAG.len() - 1` overlap so neither UTF-8 characters nor the tag
/// itself can break or miss at the boundary.
#[inline]
fn has_endlist(text: &str) -> bool {
    const TAG: &[u8] = b"#EXT-X-ENDLIST";
    let bytes = text.as_bytes();
    if bytes.len() < TAG.len() {
        return false;
    }
    let tail_start = bytes.len().saturating_sub(256);
    if bytes[tail_start..].windows(TAG.len()).any(|w| w == TAG) {
        return true;
    }
    if tail_start == 0 {
        return false;
    }
    let head_end = (tail_start + TAG.len() - 1).min(bytes.len());
    bytes[..head_end].windows(TAG.len()).any(|w| w == TAG)
}

/// Removes the ad segments from `text` (the media playlist at `uri`); `None` when there is nothing to remove.
pub(crate) fn strip(uri: &str, text: &str) -> Option<Stripped> {
    if !has_endlist(text) {
        return None;
    }
    let units = playlist::split(text, uri);
    let ads = rules::classify(&units);
    if !ads.iter().any(|&ad| ad) {
        return None;
    }
    let total: f64 = units.iter().map(|u| u.seconds).sum();
    let removed: f64 = units
        .iter()
        .zip(&ads)
        .filter(|&(_, &ad)| ad)
        .map(|(u, _)| u.seconds)
        .sum();
    if removed > total * MAX_REMOVED_RATIO {
        return None;
    }
    Some(rebuild::rebuild(text, &units, &ads))
}
