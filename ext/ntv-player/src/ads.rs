//!
//!

use std::collections::HashSet;

const DISCONTINUITY: &str = "#EXT-X-DISCONTINUITY";

const MAX_AD_SECONDS: f64 = 60.0;

const MAX_AD_RATIO: f64 = 0.25;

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

/// The playlist without ads, and how much was removed.
#[derive(Debug)]
pub(crate) struct Stripped {
    pub(crate) playlist: String,
    pub(crate) groups: usize,
    /// The number of segments removed.
    pub(crate) segments: usize,
    /// The total duration removed (seconds).
    pub(crate) seconds: f64,
}

#[derive(Default)]
struct Group {
    start: usize,
    end: usize,
    segments: usize,
    seconds: f64,
    dirs: HashSet<String>,
}

/// Removes the ad segments from `text` (the media playlist at `uri`); `None` when there is nothing to remove.
pub(crate) fn strip(uri: &str, text: &str) -> Option<Stripped> {
    if !text.contains(DISCONTINUITY) || !text.contains("#EXT-X-ENDLIST") {
        return None;
    }
    let lines: Vec<&str> = text.lines().map(str::trim).collect();
    let groups = split(&lines, &Base::new(uri));
    let ads = classify(&groups);
    if !ads.iter().any(|&ad| ad) {
        return None;
    }
    Some(rebuild(&lines, &groups, &ads))
}

fn split(lines: &[&str], base: &Base<'_>) -> Vec<Group> {
    let mut groups = vec![Group::default()];
    let mut duration = 0.0;
    for (i, &line) in lines.iter().enumerate() {
        if line == DISCONTINUITY {
            if let Some(last) = groups.last_mut() {
                last.end = i;
            }
            groups.push(Group {
                start: i + 1,
                ..Group::default()
            });
        } else if let Some(rest) = line.strip_prefix("#EXTINF:") {
            duration = rest
                .split(',')
                .next()
                .and_then(|d| d.trim().parse().ok())
                .unwrap_or(0.0);
        } else if is_segment(line)
            && let Some(last) = groups.last_mut()
        {
            last.segments += 1;
            last.seconds += duration;
            last.dirs.insert(base.dir_of(line));
            duration = 0.0;
        }
    }
    if let Some(last) = groups.last_mut() {
        last.end = lines.len();
    }
    groups
}

fn classify(groups: &[Group]) -> Vec<bool> {
    let mut ads = vec![false; groups.len()];
    let content: Vec<usize> = (0..groups.len())
        .filter(|&i| groups[i].segments > 0)
        .collect();
    let Some(&main) = content
        .iter()
        .max_by(|&&a, &&b| groups[a].seconds.total_cmp(&groups[b].seconds))
    else {
        return ads;
    };
    let main_group = &groups[main];
    for (pos, &i) in content.iter().enumerate() {
        if i == main {
            continue;
        }
        let group = &groups[i];
        let short =
            group.seconds <= MAX_AD_SECONDS && group.seconds < main_group.seconds * MAX_AD_RATIO;
        let disjoint = group.dirs.is_disjoint(&main_group.dirs);
        let between = pos > 0 && pos + 1 < content.len();
        ads[i] = short && (disjoint || between);
    }
    ads
}

fn rebuild(lines: &[&str], groups: &[Group], ads: &[bool]) -> Stripped {
    let mut out: Vec<&str> = Vec::with_capacity(lines.len());
    let (mut key, mut map): (Option<&str>, Option<&str>) = (None, None);
    let (mut out_key, mut out_map): (Option<&str>, Option<&str>) = (None, None);
    let mut has_segment = false;
    let (mut removed_groups, mut removed_segments, mut removed_seconds) = (0, 0, 0.0);
    for (group, &ad) in groups.iter().zip(ads) {
        if ad {
            removed_groups += 1;
            removed_segments += group.segments;
            removed_seconds += group.seconds;
        } else if group.segments > 0 && has_segment {
            out.push(DISCONTINUITY);
        }
        for &line in &lines[group.start..group.end] {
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
        groups: removed_groups,
        segments: removed_segments,
        seconds: removed_seconds,
    }
}

fn is_segment(line: &str) -> bool {
    !line.is_empty() && !line.starts_with('#')
}

fn is_global(line: &str) -> bool {
    GLOBAL_TAGS.iter().any(|tag| {
        line.strip_prefix(tag)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with(':'))
    })
}

/// Drops the query string and the fragment.
fn cut_query(s: &str) -> &str {
    s.find(['?', '#']).map_or(s, |i| &s[..i])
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

    fn dir_of(&self, segment: &str) -> String {
        let segment = cut_query(segment);
        let full = if segment.contains("://") {
            segment.to_owned()
        } else if let Some(rest) = segment.strip_prefix("//") {
            format!("{}://{rest}", self.scheme)
        } else if segment.starts_with('/') {
            format!("{}{segment}", self.origin)
        } else {
            format!("{}{segment}", self.dir)
        };
        full.rfind('/')
            .map_or_else(String::new, |i| full[..=i].to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn extinf_count(s: &str) -> usize {
        s.lines().filter(|l| l.starts_with("#EXTINF:")).count()
    }

    fn playlist(body: &str) -> String {
        format!("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n{body}#EXT-X-ENDLIST\n")
    }

    fn segs(prefix: &str, n: usize, seconds: f64) -> String {
        (0..n)
            .map(|i| format!("#EXTINF:{seconds},\n{prefix}{i}.ts\n"))
            .collect()
    }

    #[test]
    fn 暴风_广告在独立目录() {
        let text = include_str!("../tests/fixtures/ads/bf-173037.m3u8");
        let uri = "https://v.fengbao14.com/video/shiwankuanghuarumenglai/83a54c6b1c74/index.m3u8";
        let r = strip(uri, text).expect("应去掉广告");
        assert_eq!((r.groups, r.segments), (2, 18));
        assert!((r.seconds - 51.6).abs() < 0.5, "{}", r.seconds);
        assert!(!r.playlist.contains("adjump"));
        assert_eq!(extinf_count(&r.playlist), 101 + 699 + 108);
        assert!(r.playlist.contains("#EXT-X-ENDLIST"));
    }

    #[test]
    fn 量子_广告在独立目录() {
        let text = include_str!("../tests/fixtures/ads/lz-164325.m3u8");
        let uri = "https://v.cdnlz28.com/20261030/17659_5fa67f8e/2000k/hls/index.m3u8";
        let r = strip(uri, text).expect("应去掉广告");
        assert_eq!((r.groups, r.segments), (2, 14));
        assert!(!r.playlist.contains("84_9109598f"));
        assert_eq!(extinf_count(&r.playlist), 75 + 420 + 382);
    }

    #[test]
    fn 非凡_同目录的短分组夹在中间() {
        let text = include_str!("../tests/fixtures/ads/ff-99890.m3u8");
        let uri = "https://vod.ffzy-bofang.com/20261018/4054_5487e79f/3000k/hls/mixed.m3u8";
        let r = strip(uri, text).expect("应去掉广告");
        assert_eq!((r.groups, r.segments), (3, 14));
        assert_eq!(extinf_count(&r.playlist), 89 + 330 + 480 + 341);
        // One fence between each of the four content groups left
        assert_eq!(r.playlist.matches("#EXT-X-DISCONTINUITY\n").count(), 3);
    }

    #[test]
    fn 直播或没有分组时不处理() {
        let live = format!(
            "#EXTM3U\n{}#EXT-X-DISCONTINUITY\n{}",
            segs("a", 50, 4.0),
            segs("/ad/", 5, 4.0)
        );
        assert!(strip("https://h/v/index.m3u8", &live).is_none());
        let plain = playlist(&segs("a", 10, 4.0));
        assert!(strip("https://h/v/index.m3u8", &plain).is_none());
    }

    #[test]
    fn 独立目录的片头广告删除_同目录的短片尾保留() {
        let body = format!(
            "{}{DISCONTINUITY}\n{}{DISCONTINUITY}\n{}",
            segs("/ad/x", 5, 4.0),
            segs("m", 300, 4.0),
            segs("t", 3, 4.0)
        );
        let r = strip("https://h/v/index.m3u8?token=1", &playlist(&body)).expect("应去掉片头广告");
        assert_eq!((r.groups, r.segments), (1, 5));
        assert!(!r.playlist.contains("/ad/"));
        assert!(r.playlist.contains("t2.ts"));
        assert!(
            r.playlist
                .starts_with("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXTINF")
        );
        assert_eq!(r.playlist.matches("#EXT-X-DISCONTINUITY\n").count(), 1);
    }

    #[test]
    fn 较长的分组不当成广告() {
        // The middle group is 80 seconds: beyond the 60 second limit
        let body = format!(
            "{}{DISCONTINUITY}\n{}{DISCONTINUITY}\n{}",
            segs("a", 100, 4.0),
            segs("b", 20, 4.0),
            segs("c", 100, 4.0)
        );
        assert!(strip("https://h/v/index.m3u8", &playlist(&body)).is_none());
    }

    #[test]
    fn 被删分组里的密钥对后面的分片仍然生效() {
        let key = "#EXT-X-KEY:METHOD=AES-128,URI=\"k2.key\"";
        let body = format!(
            "#EXT-X-KEY:METHOD=AES-128,URI=\"k1.key\"\n{}{DISCONTINUITY}\n{key}\n{}{DISCONTINUITY}\n{}",
            segs("a", 100, 4.0),
            segs("ad", 5, 4.0),
            segs("b", 100, 4.0)
        );
        let r = strip("https://h/v/index.m3u8", &playlist(&body)).expect("应去掉中间的广告");
        assert_eq!(r.segments, 5);
        assert!(!r.playlist.contains("ad0.ts"));
        assert!(
            r.playlist
                .contains(&format!("{DISCONTINUITY}\n{key}\n#EXTINF:4,\nb0.ts"))
        );
    }
}
