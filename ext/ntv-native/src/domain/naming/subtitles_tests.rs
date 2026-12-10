//! External subtitle pairing and label recognition tests.

use super::classify::{Shelf, ShelfEntry, classify};
use super::subtitle_label::describe;

const GB: u64 = 1024 * 1024 * 1024;

fn file(name: &str) -> ShelfEntry {
    ShelfEntry {
        name: name.into(),
        size: if name.ends_with(".mkv") || name.ends_with(".mp4") {
            2 * GB
        } else {
            10_000
        },
        ..Default::default()
    }
}

fn dir(name: &str) -> ShelfEntry {
    ShelfEntry {
        name: name.into(),
        dir: true,
        ..Default::default()
    }
}

fn inside(folder: usize, name: &str) -> ShelfEntry {
    ShelfEntry {
        folder: Some(folder),
        ..file(name)
    }
}

type Paired = (String, Option<String>, Option<String>);

fn paired(shelf: &Shelf, entries: &[ShelfEntry]) -> Vec<(String, Vec<Paired>)> {
    shelf
        .works
        .iter()
        .flat_map(|w| &w.lines)
        .flat_map(|l| &l.files)
        .map(|f| {
            let subs = f
                .subtitles
                .iter()
                .map(|s| {
                    (
                        entries[s.index].name.clone(),
                        s.name.clone(),
                        s.language.map(str::to_owned),
                    )
                })
                .collect();
            (entries[f.index].name.clone(), subs)
        })
        .collect()
}

fn sub(file: &str, name: Option<&str>, language: Option<&str>) -> Paired {
    (
        file.into(),
        name.map(str::to_owned),
        language.map(str::to_owned),
    )
}

#[test]
fn name_suffix_is_label_and_language_chinese_first() {
    let entries = [
        file("肖申克的救赎 (1994).mkv"),
        file("肖申克的救赎 (1994).eng.srt"),
        file("肖申克的救赎 (1994).chs.ass"),
        file("肖申克的救赎 (1994).srt"),
        file("肖申克的救赎 (1994).cht.vtt"),
        file("肖申克的救赎 (1994).idx"),
        file("肖申克的救赎 (1994).sub"),
        file("说明.txt"),
    ];
    let shelf = classify("", &entries);
    assert_eq!(
        paired(&shelf, &entries),
        [(
            "肖申克的救赎 (1994).mkv".into(),
            vec![
                sub(
                    "肖申克的救赎 (1994).chs.ass",
                    Some("简体中文"),
                    Some("zh-Hans")
                ),
                sub(
                    "肖申克的救赎 (1994).cht.vtt",
                    Some("繁体中文"),
                    Some("zh-Hant")
                ),
                sub("肖申克的救赎 (1994).eng.srt", Some("英语"), Some("en")),
                sub("肖申克的救赎 (1994).idx", None, None),
                sub("肖申克的救赎 (1994).srt", None, None),
            ]
        )]
    );
    let formats: Vec<_> = shelf.works[0].lines[0].files[0]
        .subtitles
        .iter()
        .map(|s| serde_json::to_value(s.format).unwrap())
        .collect();
    assert_eq!(formats, ["ass", "vtt", "srt", "idx", "srt"]);
}

#[test]
fn shared_prefix_splits_at_separator_longest_video_wins() {
    let entries = [
        file("Show.S01E01.mkv"),
        file("Show.S01E01.Extended.mkv"),
        file("Show.S01E10.mkv"),
        file("Show.S01E01.Extended.chs.srt"),
        file("Show.S01E10.eng.srt"),
    ];
    let got = paired(&classify("", &entries), &entries);
    let of = |video: &str| got.iter().find(|(v, _)| v == video).unwrap().1.clone();
    assert_eq!(
        of("Show.S01E01.Extended.mkv"),
        [sub(
            "Show.S01E01.Extended.chs.srt",
            Some("简体中文"),
            Some("zh-Hans")
        )]
    );
    assert!(of("Show.S01E01.mkv").is_empty());
    assert_eq!(
        of("Show.S01E10.mkv"),
        [sub("Show.S01E10.eng.srt", Some("英语"), Some("en"))]
    );
}

#[test]
fn different_names_pair_by_episode_across_versions() {
    let entries = [
        file("Good.Partner.S01E01.2160p.mkv"),
        file("Good.Partner.S01E02.2160p.mkv"),
        file("Good.Partner.S01E01.1080p.mkv"),
        file("好搭档.S01E01.简体&英文.ass"),
        file("[字幕组] Good Partner - 02 [CHS].srt"),
        file("Good.Partner.S02E01.chs.srt"),
    ];
    let e01 = vec![sub(
        "好搭档.S01E01.简体&英文.ass",
        Some("简体中文 / 英语"),
        Some("zh-Hans"),
    )];
    assert_eq!(
        paired(&classify("好搭档 第1季 (2024)", &entries), &entries),
        [
            ("Good.Partner.S01E01.2160p.mkv".into(), e01.clone()),
            (
                "Good.Partner.S01E02.2160p.mkv".into(),
                vec![sub(
                    "[字幕组] Good Partner - 02 [CHS].srt",
                    Some("简体中文"),
                    Some("zh-Hans")
                )]
            ),
            ("Good.Partner.S01E01.1080p.mkv".into(), e01),
        ]
    );
}

#[test]
fn bare_episode_subtitle_pairs_with_episode() {
    let entries = [
        file("第01集.mp4"),
        file("第02集.mp4"),
        file("02.chs.srt"),
        file("第01集.繁中.ass"),
    ];
    assert_eq!(
        paired(&classify("请回答1988 (2015)", &entries), &entries),
        [
            (
                "第01集.mp4".into(),
                vec![sub("第01集.繁中.ass", Some("繁体中文"), Some("zh-Hant"))]
            ),
            (
                "第02集.mp4".into(),
                vec![sub("02.chs.srt", Some("简体中文"), Some("zh-Hans"))]
            ),
        ]
    );
}

#[test]
fn loose_shows_need_matching_titles() {
    let entries = [
        file("机智的医生生活.S01E01.mkv"),
        file("请回答1988.E01.mkv"),
        file("请回答1988.E01.chs.srt"),
        file("E01.eng.srt"),
    ];
    let got = paired(&classify("韩剧", &entries), &entries);
    let of = |video: &str| got.iter().find(|(v, _)| v == video).unwrap().1.clone();
    assert_eq!(
        of("请回答1988.E01.mkv"),
        [sub(
            "请回答1988.E01.chs.srt",
            Some("简体中文"),
            Some("zh-Hans")
        )]
    );
    assert!(of("机智的医生生活.S01E01.mkv").is_empty());
}

#[test]
fn subtitle_folder_goes_to_the_only_movie() {
    let mut entries = vec![
        file("Oppenheimer.2023.2160p.WEB-DL.mkv"),
        file("Oppenheimer.2023.1080p.WEB-DL.mkv"),
        dir("Subs"),
        dir("Extras"),
    ];
    let first = classify("奥本海默 (2023)", &entries);
    assert_eq!(
        (
            first.subtitle_folders.as_slice(),
            first.folders.is_empty(),
            first.works.len()
        ),
        (&[2][..], true, 1)
    );

    entries.extend([
        inside(2, "2_English.srt"),
        inside(2, "3_English.srt"),
        inside(2, "4_Chinese.srt"),
        inside(2, "trailer.mkv"),
    ]);
    let shelf = classify("奥本海默 (2023)", &entries);
    assert_eq!((shelf.works.len(), shelf.works[0].lines.len()), (1, 2));
    let expected = [
        sub("4_Chinese.srt", Some("中文"), Some("zh")),
        sub("2_English.srt", Some("英语"), Some("en")),
        sub("3_English.srt", Some("英语"), Some("en")),
    ];
    for (_, subs) in paired(&shelf, &entries) {
        assert_eq!(subs, expected);
    }
}

#[test]
fn collection_folder_does_not_misassign_subtitles() {
    let entries = [
        file("肖申克的救赎 (1994).mkv"),
        file("阿甘正传 (1994).mkv"),
        file("chs.srt"),
    ];
    assert!(
        paired(&classify("", &entries), &entries)
            .iter()
            .all(|(_, s)| s.is_empty())
    );
}

#[test]
fn multipart_movie_pairs_by_name_only() {
    let entries = [
        file("霸王别姬.CD1.mkv"),
        file("霸王别姬.CD2.mkv"),
        file("霸王别姬.CD1.chs.srt"),
        file("chs.srt"),
    ];
    assert_eq!(
        paired(&classify("", &entries), &entries),
        [
            (
                "霸王别姬.CD1.mkv".into(),
                vec![sub(
                    "霸王别姬.CD1.chs.srt",
                    Some("简体中文"),
                    Some("zh-Hans")
                )]
            ),
            ("霸王别姬.CD2.mkv".into(), vec![]),
        ]
    );
}

#[test]
fn expanded_subtitle_formats_and_vobsub_idx_sub_dedup() {
    let entries = [
        file("Movie.2024.mkv"),
        file("Movie.2024.chs.sup"),
        file("Movie.2024.chs.IDX"),
        file("Movie.2024.chs.sub"),
        file("Movie.2024.eng.sub"),
        file("Movie.2024.jpn.smi"),
        file("Movie.2024.kor.sami"),
        file("Movie.2024.ttml"),
        file("Movie.2024.dfxp"),
        file("Movie.2024.lrc"),
        dir("Subs"),
        inside(10, "Movie.2024.chs.sub"),
    ];
    let shelf = classify("", &entries);
    let subs = &shelf.works[0].lines[0].files[0].subtitles;
    let items: Vec<_> = subs
        .iter()
        .map(|s| {
            (
                entries[s.index].name.as_str(),
                entries[s.index].folder,
                serde_json::to_value(s.format).unwrap(),
            )
        })
        .collect();
    assert_eq!(
        items,
        [
            ("Movie.2024.chs.IDX", None, serde_json::json!("idx")),
            ("Movie.2024.chs.sub", Some(10), serde_json::json!("sub")),
            ("Movie.2024.chs.sup", None, serde_json::json!("sup")),
            ("Movie.2024.eng.sub", None, serde_json::json!("sub")),
            ("Movie.2024.jpn.smi", None, serde_json::json!("smi")),
            ("Movie.2024.kor.sami", None, serde_json::json!("smi")),
            ("Movie.2024.dfxp", None, serde_json::json!("ttml")),
            ("Movie.2024.lrc", None, serde_json::json!("lrc")),
            ("Movie.2024.ttml", None, serde_json::json!("ttml")),
        ]
    );
}

#[test]
fn disc_folder_gets_no_subtitles() {
    for marker in ["BDMV", "VIDEO_TS"] {
        let entries = [dir(marker), dir("Subs"), file("chs.srt")];
        let shelf = classify("阿凡达 (2009)", &entries);
        assert!(shelf.works[0].disc && shelf.subtitle_folders.is_empty());
    }
}

#[test]
fn subtitle_names_and_languages() {
    let cases: &[(&str, Option<&str>, Option<&str>)] = &[
        ("", None, None),
        (".chs", Some("简体中文"), Some("zh-Hans")),
        (".zh-CN", Some("简体中文"), Some("zh-Hans")),
        ("_zh_TW", Some("繁体中文"), Some("zh-Hant")),
        (".chs&eng", Some("简体中文 / 英语"), Some("zh-Hans")),
        (".简英双语", Some("简体中文 / 英语"), Some("zh-Hans")),
        (".eng.chs", Some("英语 / 简体中文"), Some("zh-Hans")),
        ("_English_SDH", Some("英语 SDH"), Some("en")),
        (".jpn", Some("日语"), Some("ja")),
        (".kor.forced", Some("韩语 forced"), Some("ko")),
        (".特效", Some("特效"), None),
        (".字幕组版", Some("字幕组版"), None),
        ("2_English", Some("英语"), Some("en")),
    ];
    for &(label, name, language) in cases {
        let (n, l) = describe(label);
        assert_eq!((n.as_deref(), l), (name, language), "{label}");
    }
}
