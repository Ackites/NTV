//! Rebuilds the playlist without the ad units directly into a pre-sized output buffer.

use super::{DISCONTINUITY, Stripped, playlist::Unit};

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
/// A kept content unit gets a fence before it when the original playlist already had one there, or when something was removed between it and the previous kept content;
/// nothing is added before the first output segment. A key or initialization segment a removed unit changed is carried over before the next kept segment.
pub(super) fn rebuild(text: &str, units: &[Unit], ads: &[bool]) -> Stripped {
    let mut playlist = String::with_capacity(text.len() + 64);
    // Key and map tags in effect in the source playlist vs. last emitted to the output.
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
                push_line(&mut playlist, DISCONTINUITY);
            }
            removed_since_kept = false;
        }
        for raw in text[unit.start..unit.end].lines() {
            let line = raw.trim();
            if line.is_empty() {
                if !ad {
                    playlist.push('\n');
                }
            } else if !line.starts_with('#') {
                if !ad {
                    has_segment = true;
                    push_line(&mut playlist, line);
                }
            } else if line.starts_with("#EXTINF:") {
                if !ad {
                    carry_over(&mut playlist, key, &mut out_key);
                    carry_over(&mut playlist, map, &mut out_map);
                    push_line(&mut playlist, line);
                }
            } else if is_global(line) {
                push_line(&mut playlist, line);
            } else if line.starts_with("#EXT-X-KEY") {
                key = Some(line);
                if !ad {
                    push_line(&mut playlist, line);
                    out_key = key;
                }
            } else if line.starts_with("#EXT-X-MAP") {
                map = Some(line);
                if !ad {
                    push_line(&mut playlist, line);
                    out_map = map;
                }
            } else if !ad {
                push_line(&mut playlist, line);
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

fn push_line(out: &mut String, line: &str) {
    out.push_str(line);
    out.push('\n');
}

fn carry_over<'a>(out: &mut String, current: Option<&'a str>, emitted: &mut Option<&'a str>) {
    if current != *emitted {
        if let Some(tag) = current {
            push_line(out, tag);
        }
        *emitted = current;
    }
}

fn is_global(line: &str) -> bool {
    line.starts_with("#EXT")
        && GLOBAL_TAGS.iter().any(|tag| {
            line.strip_prefix(tag)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with(':'))
        })
}
