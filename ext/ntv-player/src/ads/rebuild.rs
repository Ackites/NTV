//! Rebuilds the playlist without the ad units.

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
pub(super) fn rebuild(lines: &[&str], units: &[Unit], ads: &[bool]) -> Stripped {
    let mut out: Vec<&str> = Vec::with_capacity(lines.len());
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
                out.push(DISCONTINUITY);
            }
            removed_since_kept = false;
        }
        for &line in &lines[unit.start..unit.end] {
            if is_global(line) {
                out.push(line);
            } else if line.starts_with("#EXT-X-KEY") {
                key = Some(line);
                if !ad {
                    out.push(line);
                    out_key = key;
                }
            } else if line.starts_with("#EXT-X-MAP") {
                map = Some(line);
                if !ad {
                    out.push(line);
                    out_map = map;
                }
            } else if !ad {
                if line.starts_with("#EXTINF:") {
                    if key != out_key {
                        out.extend(key);
                        out_key = key;
                    }
                    if map != out_map {
                        out.extend(map);
                        out_map = map;
                    }
                }
                has_segment |= is_segment(line);
                out.push(line);
            }
        }
    }
    let mut playlist = out.join("\n");
    playlist.push('\n');
    Stripped {
        playlist,
        groups,
        segments,
        seconds,
    }
}

fn is_global(line: &str) -> bool {
    GLOBAL_TAGS.iter().any(|tag| {
        line.strip_prefix(tag)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with(':'))
    })
}
