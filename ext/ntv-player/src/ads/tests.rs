//! Tests for the ad stripping rules: real samples (tests/fixtures/ads) and playlists built to the rules.

use super::playlist::{number, shape};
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
fn baofeng_ads_in_separate_directory() {
    let text = include_str!("../../tests/fixtures/ads/bf-173037.m3u8");
    let uri = "https://v.site22.example/video/shiwankuanghuarumenglai/83a54c6b1c74/index.m3u8";
    let r = strip(uri, text).expect("应去掉广告");
    assert_eq!((r.groups, r.segments), (2, 18));
    assert!((r.seconds - 51.6).abs() < 0.5, "{}", r.seconds);
    assert!(!r.playlist.contains("adjump"));
    assert_eq!(extinf_count(&r.playlist), 101 + 699 + 108);
    assert!(r.playlist.contains("#EXT-X-ENDLIST"));
}

#[test]
fn liangzi_ads_in_separate_directory() {
    let text = include_str!("../../tests/fixtures/ads/lz-164325.m3u8");
    let uri = "https://v.site12.example/20261030/17659_5fa67f8e/2000k/hls/index.m3u8";
    let r = strip(uri, text).expect("应去掉广告");
    assert_eq!((r.groups, r.segments), (2, 14));
    assert!(!r.playlist.contains("84_9109598f"));
    assert_eq!(extinf_count(&r.playlist), 75 + 420 + 382);
}

#[test]
fn feifan_short_group_in_same_directory() {
    let text = include_str!("../../tests/fixtures/ads/ff-99890.m3u8");
    let uri = "https://vod.site24.example/20261018/4054_5487e79f/3000k/hls/mixed.m3u8";
    let r = strip(uri, text).expect("应去掉广告");
    assert_eq!((r.groups, r.segments), (3, 14));
    assert_eq!(extinf_count(&r.playlist), 89 + 330 + 480 + 341);
    // One fence between each of the four content groups left
    assert_eq!(r.playlist.matches("#EXT-X-DISCONTINUITY\n").count(), 3);
}

#[test]
fn liangzi_same_name_ads_with_numbering_gap() {
    // A fence every 10 segments; the 7 ad segments sit between ...000073 and ...000074 and are numbered from ...317267 on, a second numbering
    let text = include_str!("../../tests/fixtures/ads/lz-168175.m3u8");
    let uri = "https://site50.example/20261126/2134_82d5bfd7/2000k/hls/mixed.m3u8";
    let r = strip(uri, text).expect("应去掉广告");
    assert_eq!((r.groups, r.segments), (1, 7));
    assert!(!r.playlist.contains("6130317267"));
    assert!(r.playlist.contains("6015e9bb613000073.ts"));
}

#[test]
fn ruyi_frequently_split_content_is_kept() {
    // A fence every 5 segments and every stretch short and sandwiched: none of them may count as an ad
    let text = include_str!("../../tests/fixtures/ads/ry-87970.m3u8");
    let uri = "https://svip.site67.example/20261009/12620_a2189f1e/2000k/hls/index.m3u8";
    assert!(strip(uri, text).is_none());
}

#[test]
fn live_or_ungrouped_playlists_are_untouched() {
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
fn removes_intro_ads_keeps_continuous_short_outro() {
    let tail: String = (300..303)
        .map(|i| {
            format!(
                "#EXTINF:4,
m{i}.ts
"
            )
        })
        .collect();
    let body = format!(
        "{}{DISCONTINUITY}
{}{DISCONTINUITY}
{tail}",
        segs("/ad/x", 5, 4.0),
        segs("m", 300, 4.0),
    );
    let r = strip("https://h/v/index.m3u8?token=1", &playlist(&body)).expect("应去掉片头广告");
    assert_eq!((r.groups, r.segments), (1, 5));
    assert!(!r.playlist.contains("/ad/"));
    assert!(r.playlist.contains("m302.ts"));
    assert!(r.playlist.starts_with(
        "#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:4
#EXTINF"
    ));
    assert_eq!(
        r.playlist
            .matches(
                "#EXT-X-DISCONTINUITY
"
            )
            .count(),
        1
    );
}

#[test]
fn long_groups_are_not_ads() {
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
fn key_in_removed_group_still_applies() {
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

/// A 30 fps duration sequence (4.866667, 3.333333 and 2.966667 repeating), which is how site ff's ads are cut.
fn segs_30fps(prefix: &str, n: usize) -> String {
    const D: [&str; 3] = ["4.866667", "3.333333", "2.966667"];
    (0..n)
        .map(|i| {
            format!(
                "#EXTINF:{},
{prefix}{i:032x}.ts
",
                D[i % 3]
            )
        })
        .collect()
}

/// A 25 fps duration sequence (multiples of 0.04) with 32-digit hash file names.
fn segs_25fps(seed: usize, n: usize) -> String {
    const D: [&str; 4] = ["4.000000", "5.560000", "2.920000", "3.680000"];
    (0..n)
        .map(|i| {
            format!(
                "#EXTINF:{},
{:032x}.ts
",
                D[i % 4],
                (seed + i) * 7919
            )
        })
        .collect()
}

#[test]
fn same_name_intro_ads_detected_by_frame_rate() {
    let body = format!(
        "{DISCONTINUITY}
{}{DISCONTINUITY}
{}",
        segs_30fps("", 5),
        segs_25fps(1000, 300)
    );
    let r = strip("https://h/v/index.m3u8", &playlist(&body)).expect("应去掉片头广告");
    assert_eq!((r.groups, r.segments), (1, 5));
    assert_eq!(extinf_count(&r.playlist), 300);
    assert!(!r.playlist.contains("4.866667"));
    assert!(!r.playlist.contains(DISCONTINUITY));
}

#[test]
fn same_frame_rate_hashed_outro_is_kept() {
    let body = format!(
        "{}{DISCONTINUITY}
{}",
        segs_25fps(0, 300),
        segs_25fps(5000, 3)
    );
    assert!(strip("https://h/v/index.m3u8", &playlist(&body)).is_none());
}

#[test]
fn outro_with_new_format_or_restarted_numbering_is_an_ad() {
    let other = format!(
        "{}{DISCONTINUITY}
{}",
        segs("m", 300, 4.0),
        segs("t", 3, 4.0)
    );
    let r = strip("https://h/v/index.m3u8", &playlist(&other)).expect("异名片尾");
    assert_eq!(r.segments, 3);
    let restart = format!(
        "{}{DISCONTINUITY}
{}",
        segs("m", 300, 4.0),
        segs("m", 3, 4.0)
    );
    let r = strip("https://h/v/index.m3u8", &playlist(&restart)).expect("编号重来");
    assert_eq!(r.segments, 3);
    assert_eq!(extinf_count(&r.playlist), 300);
}

#[test]
fn foreign_ads_without_discontinuity() {
    let main_a: String = (0..100)
        .map(|i| {
            format!(
                "#EXTINF:4,
v{i}.ts
"
            )
        })
        .collect();
    let main_b: String = (100..200)
        .map(|i| {
            format!(
                "#EXTINF:4,
v{i}.ts
"
            )
        })
        .collect();
    let body = format!(
        "{main_a}{}{main_b}",
        segs("https://cdn.ads.example/x/promo", 5, 3.0)
    );
    let r = strip("https://h/v/index.m3u8", &playlist(&body)).expect("应去掉混入的广告");
    assert_eq!((r.groups, r.segments), (1, 5));
    assert!(!r.playlist.contains("promo"));
    // A fence is added where something was removed
    assert!(r.playlist.contains(&format!(
        "v99.ts
{DISCONTINUITY}
#EXTINF:4,
v100.ts"
    )));
}

#[test]
fn content_changing_directory_without_discontinuity_is_kept() {
    let a: String = (0..100)
        .map(|i| {
            format!(
                "#EXTINF:4,
/v/1/s{i}.ts
"
            )
        })
        .collect();
    let b: String = (100..103)
        .map(|i| {
            format!(
                "#EXTINF:4,
/v/2/s{i}.ts
"
            )
        })
        .collect();
    assert!(strip("https://h/v/index.m3u8", &playlist(&format!("{a}{b}"))).is_none());
    // Sandwiched, same host and same shape but another directory: not enough evidence, so nothing is removed
    let c: String = (103..200)
        .map(|i| {
            format!(
                "#EXTINF:4,
/v/1/s{i}.ts
"
            )
        })
        .collect();
    assert!(strip("https://h/v/index.m3u8", &playlist(&format!("{a}{b}{c}"))).is_none());
}

#[test]
fn cue_marked_ads_and_keyword_directories() {
    let body = format!(
        "{}#EXT-X-CUE-OUT:DURATION=15
{}#EXT-X-CUE-IN
{}",
        segs("a", 100, 4.0),
        segs("a", 3, 5.0),
        segs("b", 100, 4.0)
    );
    let r = strip("https://h/v/index.m3u8", &playlist(&body)).expect("CUE");
    assert_eq!(r.segments, 3);
    assert!(!r.playlist.contains("CUE"));
    // A keyword directory: even a 90 second end card is removed
    let body = format!(
        "{}{DISCONTINUITY}
{}",
        segs("m", 300, 4.0),
        segs("/ads/p", 30, 3.0)
    );
    let r = strip("https://h/v/index.m3u8", &playlist(&body)).expect("关键字");
    assert_eq!(r.segments, 30);
}

#[test]
fn removing_too_much_is_a_false_positive() {
    let body = format!(
        "{}#EXT-X-CUE-OUT
{}#EXT-X-CUE-IN
",
        segs("a", 25, 4.0),
        segs("a", 8, 4.0)
    );
    assert!(strip("https://h/v/index.m3u8", &playlist(&body)).is_none());
}

#[test]
fn file_name_patterns_and_numbers() {
    assert_eq!(shape("beb7400aade000075.ts"), "beb#aade#.ts");
    assert_eq!(shape("0000101.ts"), "#.ts");
    assert_eq!(shape("75f54bfad5055564221c9bb13e559955.TS"), "H32.ts");
    assert_eq!(number("beb7400aade000075.ts"), Some(75));
    assert_eq!(number("75f54bfad5055564221c9bb13e559955.ts"), None);
    assert_eq!(number("17932819848870000001.ts"), None);
    assert_eq!(number("index.ts"), None);
}

#[test]
fn has_endlist_handles_utf8_and_tail_boundary() {
    // Live playlist (no #EXT-X-ENDLIST) with multi-byte UTF-8 straddling byte `len - 256` must not panic.
    let prefix = "#EXTM3U\n#EXTINF:4,中文标题\n";
    let mut live = String::from(prefix);
    while live.len() < 400 {
        live.push_str("#EXTINF:4,测试字幕\nseg.ts\n");
    }
    // Try every 1-byte shift across a 3-byte Chinese character so at least one lands mid-char at `len - 256`.
    for pad in 0..8 {
        let mut s = live.clone();
        for _ in 0..pad {
            s.push('a');
        }
        assert!(!has_endlist(&s));
        assert!(strip("https://h/v/index.m3u8", &s).is_none());
    }

    // #EXT-X-ENDLIST straddling byte `len - 256` (followed by ~250 trailing bytes) must still be detected.
    let trailing = format!("\n#{}", "x".repeat(249));
    let vod_straddle = format!(
        "#EXTM3U\n#EXT-X-TARGETDURATION:4\n{}#EXT-X-CUE-OUT:DURATION=12\n{}#EXT-X-CUE-IN\n{}#EXT-X-ENDLIST{trailing}",
        segs("a", 100, 4.0),
        segs("a", 3, 4.0),
        segs("b", 100, 4.0),
    );
    assert!(has_endlist(&vod_straddle));
    let r =
        strip("https://h/v/index.m3u8", &vod_straddle).expect("straddling ENDLIST must be found");
    assert_eq!(r.segments, 3);

    // #EXT-X-ENDLIST before the 256-byte tail, with multi-byte UTF-8 straddling `len - 256`.
    let utf8_tail = format!("\n#{}", "中".repeat(120));
    let vod_utf8_tail = format!(
        "#EXTM3U\n#EXT-X-TARGETDURATION:4\n{}#EXT-X-CUE-OUT:DURATION=12\n{}#EXT-X-CUE-IN\n{}#EXT-X-ENDLIST{utf8_tail}",
        segs("a", 100, 4.0),
        segs("a", 3, 4.0),
        segs("b", 100, 4.0),
    );
    assert!(has_endlist(&vod_utf8_tail));
    let r2 = strip("https://h/v/index.m3u8", &vod_utf8_tail).expect("ENDLIST before UTF-8 tail");
    assert_eq!(r2.segments, 3);
}
