//! Rebuilds the playlist without the ad units directly into a pre-sized output buffer.

use super::{
    DISCONTINUITY, Stripped,
    playlist::{Unit, is_segment},
};

/// The global tags unrelated to segments: they are kept when a unit is removed.
const GLOBAL_TAGS: &[&str] = &[
    "#EXTM3U",
    "#EXT-X-VERSION",
    "#EXT-X-TARGETDURATION",
    "#EXT-X-MEDIA-SEQUENCE",
    "#EXT-X-DISCONTINUITY-SEQUENCE",
    "#EXT-X-PLAYLIST-TYPE",
    "#EXT-X-INDEPENDENT-SEGMENTS",
    "#EXT-X-START",
    "#EXT-X-ENDLIST",
    "#EXT-X-ALLOW-CACHE",
];

/// Removes the ad units according to `ads`.
///
/// A kept content unit gets a fence before it when the original playlist already had one there, or when something was removed between it and the previous kept content
/// (the timestamps on the two sides need not be continuous); nothing is added before the first output segment. A key or initialization segment a removed unit changed is carried over before the next kept segment.
pub(super) fn rebuild(text: &str, units: &[Unit], ads: &[bool]) -> Stripped {
    let mut playlist = String::with_capacity(text.len() + 64);
    // The key and initialization segment in effect in the source playlist, and the one last written to the output
    let (mut key, mut map): (Option<&str>, Option<&str>) = (None, None);
    let (mut out_key, mut out_map): (Option<&str>, Option<&str>) = (None, None);
    let mut has_segment = false;
    let mut removed_since_kept = false;
    let (mut groups, mut segments, mut seconds) = (0, 0, 0.0);

    for (unit, &ad) in units.iter().zip(ads) {
        if ad {
            groups += 1;
            segments += unit.segments;
            seconds += unit.seconds;
            removed_since_kept = true;
        } else if unit.segments > 0 {
            if has_segment && (unit.after_discontinuity || removed_since_kept) {
                playlist.push_str(DISCONTINUITY);
                playlist.push('\n');
            }
            removed_since_kept = false;
        }
        for raw in text[unit.start..unit.end].lines() {
            let line = raw.trim();
            if line.is_empty() {
                if !ad {
                    playlist.push('\n');
                }
                continue;
            }
            if line.as_bytes()[0] != b'#' {
                if !ad {
                    has_segment = true;
                    playlist.push_str(line);
                    playlist.push('\n');
                }
                continue;
            }
            // Fast path: `#EXTINF:` accounts for ~50% of lines and is never a global/key/map tag
            if line.starts_with("#EXTINF:") {
                if !ad {
                    if key != out_key {
                        if let Some(k) = key {
                            playlist.push_str(k);
                            playlist.push('\n');
                        }
                        out_key = key;
                    }
                    if map != out_map {
                        if let Some(m) = map {
                            playlist.push_str(m);
                            playlist.push('\n');
                        }
                        out_map = map;
                    }
                    playlist.push_str(line);
                    playlist.push('\n');
                }
                continue;
            }
            if is_global(line) {
                playlist.push_str(line);
                playlist.push('\n');
            } else if line.starts_with("#EXT-X-KEY") {
                key = Some(line);
                if !ad {
                    playlist.push_str(line);
                    playlist.push('\n');
                    out_key = key;
                }
            } else if line.starts_with("#EXT-X-MAP") {
                map = Some(line);
                if !ad {
                    playlist.push_str(line);
                    playlist.push('\n');
                    out_map = map;
                }
            } else if !ad {
                has_segment |= is_segment(line);
                playlist.push_str(line);
                playlist.push('\n');
            }
        }
    }

    Stripped {
        playlist,
        groups,
        segments,
        seconds,
    }
}

#[inline]
fn is_global(line: &str) -> bool {
    if !line.starts_with("#EXT") {
        return false;
    }
    GLOBAL_TAGS.iter().any(|tag| {
        line.strip_prefix(tag)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with(':'))
    })
}
