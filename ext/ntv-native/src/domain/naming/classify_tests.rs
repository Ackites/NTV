//! Directory classification tests covering common NAS / cloud-drive folder layouts.

use super::classify::{Shelf, ShelfEntry, WorkKind, classify};

const GB: u64 = 1024 * 1024 * 1024;

fn file(name: &str, size: u64) -> ShelfEntry {
    ShelfEntry {
        name: name.into(),
        size,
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

type WorkSummary = (String, Option<String>, Vec<(String, Vec<String>)>);

fn summary(shelf: &Shelf, entries: &[ShelfEntry]) -> Vec<WorkSummary> {
    shelf
        .works
        .iter()
        .map(|w| {
            let lines = w
                .lines
                .iter()
                .map(|l| {
                    (
                        l.name.clone(),
                        l.files
                            .iter()
                            .map(|f| format!("{}={}", f.name, entries[f.index].name))
                            .collect(),
                    )
                })
                .collect();
            (w.title.clone(), w.year.clone(), lines)
        })
        .collect()
}

fn line_names(shelf: &Shelf) -> Vec<&str> {
    shelf.works[0]
        .lines
        .iter()
        .map(|l| l.name.as_str())
        .collect()
}

#[test]
fn untitled_files_use_folder_name_one_line_per_version() {
    let entries = [
        file("2026.1080p.AMZN.WEB-DL.DDP5.1.H.265.mkv", 6 * GB),
        file("2026.2160p.iT.WEB-DL.H.265.DDP5.1.Atmos.mkv", 20 * GB),
        file("2026.2160p.iT.WEB-DL.H.265.DV.DDP5.1.Atmos.mkv", 21 * GB),
        file("2026.2160p.iT.WEB-DL.H.265.HDR.DDP5.1.Atmos.mkv", 20 * GB),
    ];
    let shelf = classify("蜘蛛侠：崭新之日 .HDR&杜比视界 4K 高码率", &entries);
    let works = summary(&shelf, &entries);
    assert_eq!(works.len(), 1);
    assert_eq!(
        (
            works[0].0.as_str(),
            works[0].1.as_deref(),
            shelf.works[0].kind
        ),
        ("蜘蛛侠：崭新之日", Some("2026"), WorkKind::Movie)
    );
    assert_eq!(line_names(&shelf), ["4K HDR", "4K", "4K 杜比视界", "1080P"]);
    assert!(shelf.folders.is_empty());
}

#[test]
fn folder_name_wins_and_file_title_becomes_alias() {
    let entries = [
        file("Resident.Evil.2026.2160p.WEB-DL.DV.mkv", 18 * GB),
        file("Resident.Evil.2026.1080p.WEB-DL.mkv", 5 * GB),
        file("Resident.Evil.2026.chs.srt", 1000),
    ];
    let shelf = classify("生化危机：爆发夜 .HDR&杜比视界 高码率", &entries);
    let w = &shelf.works[0];
    assert_eq!(
        (w.title.as_str(), w.aliases.as_slice(), w.year.as_deref()),
        (
            "生化危机：爆发夜",
            &["Resident Evil".to_string()][..],
            Some("2026")
        )
    );
    assert_eq!(line_names(&shelf), ["4K 杜比视界", "1080P"]);

    let shelf = classify(
        "你能看到一切 You Can See Everything",
        &[file("You.Can.See.Everything.2026.2160p.mkv", 9 * GB)],
    );
    assert_eq!(
        (
            shelf.works[0].title.as_str(),
            shelf.works[0].aliases.as_slice()
        ),
        ("你能看到一切", &["You Can See Everything".to_string()][..])
    );

    let entries = [file(
        "2026.2160p.UHD.BluRay.REMUX.HEVC.DV.HDR.TrueHD.Atmos.7.1.2Audio-年糕.mkv",
        70 * GB,
    )];
    let shelf = classify("【标.准.人】4K.UHD蓝光原盘 中字", &entries);
    assert_eq!(
        summary(&shelf, &entries),
        [(
            "标准人".into(),
            Some("2026".into()),
            vec![(
                "4K 杜比视界".into(),
                vec![format!("正片={}", entries[0].name)]
            )]
        )]
    );
}

#[test]
fn release_folder_merges_same_year_movies() {
    let entries = [
        file("Resident.Evil.2026.2160p.WEB-DL.DV.mkv", 18 * GB),
        file("Resident Evil 2026 (2026) 2160p HDR.mkv", 17 * GB),
        file("生化危机：爆发夜.2026.1080p.mkv", 5 * GB),
        file("Resident.Evil.Outbreak.Night.2160p.mkv", 16 * GB),
    ];
    let shelf = classify("生化危机：爆发夜 .HDR&杜比视界 高码率", &entries);
    assert_eq!(shelf.works.len(), 1);
    let w = &shelf.works[0];
    assert_eq!(
        (w.title.as_str(), w.year.as_deref(), w.lines.len()),
        ("生化危机：爆发夜", Some("2026"), 4)
    );
    assert!(
        w.aliases.contains(&"Resident Evil".to_string()),
        "{:?}",
        w.aliases
    );
    assert_eq!(
        classify(
            "沙丘 合集 4K",
            &[
                file("Dune.1984.mkv", 4 * GB),
                file("Dune.2021.2160p.mkv", 30 * GB)
            ]
        )
        .works
        .len(),
        2
    );
    assert_eq!(
        classify(
            "宫崎骏 1080P",
            &[
                file("千与千寻.1080p.mkv", 4 * GB),
                file("龙猫.1080p.mkv", 4 * GB)
            ]
        )
        .works
        .len(),
        2
    );
}

#[test]
fn generic_folder_is_not_a_title() {
    let entries = [
        file("Dune.1984.mkv", 4 * GB),
        file("Dune.2021.2160p.mkv", 30 * GB),
        file("Arrival.2016.1080p.mkv", 8 * GB),
        file("2026.2160p.WEB-DL.mkv", 9 * GB),
        dir("H 好搭档"),
        dir("来自：分享"),
    ];
    let shelf = classify("影视", &entries);
    assert_eq!(
        shelf
            .works
            .iter()
            .map(|w| (w.title.as_str(), w.year.as_deref()))
            .collect::<Vec<_>>(),
        [
            ("2026.2160p.WEB-DL", Some("2026")),
            ("Arrival", Some("2016")),
            ("Dune", Some("1984")),
            ("Dune", Some("2021"))
        ]
    );
    assert_eq!(shelf.folders, [4, 5]);
    // Generic/empty folder is never promoted as title; untitled video falls back to raw stem.
    let root_only = classify("", &[file("2026.2160p.mkv", GB)]);
    assert_eq!(root_only.works.len(), 1);
    assert_eq!(root_only.works[0].title, "2026.2160p");
    assert_eq!(root_only.works[0].year.as_deref(), Some("2026"));
}

#[test]
fn show_folder_with_season_folders_yields_one_work_per_season() {
    let entries = [
        dir("第1季（2024）"),
        dir("第2季（2026）【共16集 每周五更新】"),
        dir("花絮"),
    ];
    let shelf = classify("H 好搭档", &entries);
    let seasons: Vec<_> = shelf
        .works
        .iter()
        .map(|w| {
            (
                w.title.as_str(),
                w.year.as_deref(),
                w.season,
                w.folder,
                w.context.as_deref(),
                w.lines.is_empty(),
            )
        })
        .collect();
    assert_eq!(
        seasons,
        [
            (
                "好搭档 第1季",
                Some("2024"),
                Some(1),
                Some(0),
                Some("好搭档 第1季 (2024)"),
                true
            ),
            (
                "好搭档 第2季",
                Some("2026"),
                Some(2),
                Some(1),
                Some("好搭档 第2季 (2026)"),
                true
            ),
        ]
    );
    assert!(shelf.folders.is_empty());

    let entries = [
        file("Good.Partner.S01E02.2160p.mkv", 3 * GB),
        file("Good.Partner.S01E01.2160p.mkv", 3 * GB),
        file("Good.Partner.S01E01.chs.srt", 1000),
    ];
    let shelf = classify("好搭档 第1季 (2024)", &entries);
    let w = &shelf.works[0];
    assert_eq!(
        (w.title.as_str(), w.year.as_deref(), w.season, w.kind),
        ("好搭档 第1季", Some("2024"), Some(1), WorkKind::Tv)
    );
    assert_eq!(w.aliases, ["Good Partner"]);
    assert_eq!(
        summary(&shelf, &entries)[0].2,
        [(
            "4K".into(),
            vec![
                format!("第1集={}", entries[1].name),
                format!("第2集={}", entries[0].name)
            ]
        )]
    );
}

#[test]
fn bare_episode_numbers_use_folder_name() {
    let entries = [
        file("01.mp4", GB),
        file("02.mp4", GB),
        file("第03集.mp4", GB),
        file("庆余年.E01.2160p.mkv", 3 * GB),
        file("庆余年.E02.2160p.mkv", 3 * GB),
    ];
    let shelf = classify("庆余年 (2019)", &entries);
    assert_eq!(shelf.works.len(), 1);
    let w = &shelf.works[0];
    assert_eq!(
        (w.title.as_str(), w.year.as_deref(), w.kind),
        ("庆余年", Some("2019"), WorkKind::Tv)
    );
    let lines: Vec<_> = w
        .lines
        .iter()
        .map(|l| {
            (
                l.name.as_str(),
                l.files.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(),
            )
        })
        .collect();
    assert_eq!(
        lines,
        [
            ("4K", vec!["第1集", "第2集"]),
            ("", vec!["第1集", "第2集", "第3集"])
        ]
    );
}

#[test]
fn parts_merge_into_one_line_and_samples_are_skipped() {
    let entries = [
        file("Avatar.2009.CD2.mkv", 4 * GB),
        file("Avatar.2009.CD1.mkv", 4 * GB),
        file("Avatar.2009.sample.mkv", 50 * 1024 * 1024),
        file("Avatar.2009.small.mkv", 100 * 1024 * 1024),
    ];
    let shelf = classify("", &entries);
    assert_eq!(
        summary(&shelf, &entries),
        [(
            "Avatar".into(),
            Some("2009".into()),
            vec![(
                "".into(),
                vec![
                    format!("第1部分={}", entries[1].name),
                    format!("第2部分={}", entries[0].name)
                ]
            )]
        )]
    );

    let shelf = classify(
        "",
        &[
            file("Inception.2010.2160p.mkv", 30 * GB),
            file("Inception.1080p.mkv", 8 * GB),
        ],
    );
    assert_eq!(
        (shelf.works.len(), line_names(&shelf)),
        (1, vec!["4K", "1080P"])
    );
}

#[test]
fn same_quality_versions_get_source_or_number() {
    let entries = [
        file("Movie.2019.2160p.BluRay.REMUX.mkv", 60 * GB),
        file("Movie.2019.2160p.WEB-DL.mkv", 20 * GB),
        file("Movie.2019.mkv", 4 * GB),
        file("Movie.2019.Extended.mkv", 4 * GB),
    ];
    assert_eq!(
        line_names(&classify("", &entries)),
        ["4K REMUX", "4K WEB-DL", "版本 1", "版本 2"]
    );
}

#[test]
fn bluray_folder_is_one_work() {
    let shelf = classify(
        "阿凡达.2009.UHD.BluRay.2160p",
        &[dir("BDMV"), dir("CERTIFICATE")],
    );
    let w = &shelf.works[0];
    assert_eq!(
        (w.title.as_str(), w.year.as_deref(), w.disc, w.key.as_str()),
        ("阿凡达", Some("2009"), true, "disc")
    );
    assert!(w.lines.is_empty() && shelf.folders.is_empty());
}

#[test]
fn dvd_video_ts_folder_is_one_work() {
    for marker in ["VIDEO_TS", "video_ts"] {
        let shelf = classify("教父.1972.DVD", &[dir(marker), dir("AUDIO_TS")]);
        assert_eq!(shelf.works.len(), 1);
        let w = &shelf.works[0];
        assert_eq!(
            (w.title.as_str(), w.year.as_deref(), w.disc, w.key.as_str()),
            ("教父", Some("1972"), true, "disc")
        );
        assert!(w.lines.is_empty() && shelf.folders.is_empty());
    }

    // Loose VOB / ASF / RMVB / ISO files outside a disc folder still classify cleanly as videos.
    let entries = [
        file("Old.Movie.1998.asf", GB),
        file("Classic.2001.rmvb", GB),
        file("Concert.2005.vob", GB),
        file("VIDEO_TS.IFO", 12_000),
    ];
    let shelf = classify("", &entries);
    assert_eq!(
        shelf
            .works
            .iter()
            .map(|w| (w.title.as_str(), w.year.as_deref()))
            .collect::<Vec<_>>(),
        [
            ("Classic", Some("2001")),
            ("Concert", Some("2005")),
            ("Old Movie", Some("1998")),
        ]
    );
}

#[test]
fn classifying_thousands_of_movies_is_not_quadratic() {
    let entries: Vec<ShelfEntry> = (0..5000)
        .map(|i| {
            file(
                &format!("Movie Number {i}.{}.1080p.mkv", 1950 + i % 70),
                4 * GB,
            )
        })
        .collect();
    let started = std::time::Instant::now();
    let shelf = classify("", &entries);
    assert_eq!(shelf.works.len(), 5000);
    assert!(started.elapsed() < std::time::Duration::from_secs(10));
}

#[test]
fn keys_are_stable() {
    let entries = [file("Dune.2021.2160p.mkv", GB), file("Show.S01E01.mkv", GB)];
    let (a, b) = (classify("x", &entries), classify("x", &entries));
    fn keys(s: &Shelf) -> Vec<&str> {
        s.works.iter().map(|w| w.key.as_str()).collect()
    }
    assert_eq!(keys(&a), keys(&b));
    assert_eq!(keys(&a), ["m:dune:2021", "t:show:1"]);
}

#[test]
fn non_media_videos_in_generic_folders_fall_back_to_raw_stem() {
    let entries = [
        file("20260410.mp4", 200_000_000),
        file("IMG_0012.mp4", 200_000_000),
        file("12345.mkv", 200_000_000),
        file("01.mp4", 200_000_000),
        file("4K.mkv", 200_000_000),
        file("S01E01.mkv", 200_000_000),
    ];
    let shelf = classify("Videos", &entries);
    let titles: Vec<&str> = shelf.works.iter().map(|w| w.title.as_str()).collect();
    assert_eq!(
        titles,
        ["01", "12345", "20260410", "4K", "IMG 0012", "S01E01"]
    );
    assert!(shelf.works.iter().all(|w| w.kind == WorkKind::Movie));
}

#[test]
fn sidecar_covers_pair_by_exact_stem_and_suffix_priority() {
    let entries = [
        file("Dune.2021.2160p.mkv", 30 * GB),
        file("Dune.2021.2160p-fanart.jpg", 10_000),
        file("Dune.2021.2160p-thumb.png", 10_000),
        file("Dune.2021.2160p-poster.webp", 10_000),
        file("Dune.2021.2160p.JPEG", 10_000),
        file("Arrival.2016.mkv", 10 * GB),
        file("arrival.2016-poster.PNG", 10_000),
        file("Arrival.2016-fanart.jpg", 10_000),
        file("20260410.mp4", 5 * GB),
        file("20260410-thumb.webp", 10_000),
        file("Unmatched.2020.mkv", 5 * GB),
        // Folder cover must NOT leak to individual works in a multi-work directory.
        file("poster.jpg", 10_000),
    ];
    let shelf = classify("Movies", &entries);
    let covers: Vec<(&str, Option<&str>)> = shelf
        .works
        .iter()
        .map(|w| (w.title.as_str(), w.cover.map(|i| entries[i].name.as_str())))
        .collect();
    assert_eq!(
        covers,
        [
            ("20260410", Some("20260410-thumb.webp")),
            ("Arrival", Some("arrival.2016-poster.PNG")),
            ("Dune", Some("Dune.2021.2160p.JPEG")),
            ("Unmatched", None),
        ]
    );
}

#[test]
fn sidecar_folder_covers_apply_to_single_work_and_disc_directories() {
    // Single-work TV directory falls back to folder cover with priority poster > cover > folder > ...
    let tv_entries = [
        file("fanart.jpg", 10_000),
        file("backdrop.png", 10_000),
        file("cover.webp", 10_000),
        file("poster.png", 10_000),
        file("poster.jpg", 10_000),
        file("第01集.mp4", GB),
        file("第02集.mp4", GB),
    ];
    let tv_shelf = classify("请回答1988", &tv_entries);
    assert_eq!(tv_shelf.works.len(), 1);
    assert_eq!(
        tv_shelf.works[0].cover.map(|i| tv_entries[i].name.as_str()),
        Some("poster.jpg")
    );

    // Blu-ray disc directory pairs folder cover.
    let bd_entries = [
        dir("BDMV"),
        dir("CERTIFICATE"),
        file("backdrop.jpg", 10_000),
        file("cover.PNG", 10_000),
    ];
    let bd_shelf = classify("阿凡达.2009.UHD.BluRay.2160p", &bd_entries);
    assert_eq!(bd_shelf.works.len(), 1);
    assert!(bd_shelf.works[0].disc);
    assert_eq!(
        bd_shelf.works[0].cover.map(|i| bd_entries[i].name.as_str()),
        Some("cover.PNG")
    );

    // DVD VIDEO_TS disc directory pairs folder cover.
    let dvd_entries = [
        dir("VIDEO_TS"),
        dir("AUDIO_TS"),
        file("folder.webp", 10_000),
    ];
    let dvd_shelf = classify("教父.1972.DVD", &dvd_entries);
    assert_eq!(dvd_shelf.works.len(), 1);
    assert!(dvd_shelf.works[0].disc);
    assert_eq!(
        dvd_shelf.works[0]
            .cover
            .map(|i| dvd_entries[i].name.as_str()),
        Some("folder.webp")
    );
}

#[test]
fn sidecar_covers_pair_season_folders_and_ignore_non_images_or_hidden_files() {
    let entries = [
        dir("第1季（2024）"),
        dir("第2季（2026）"),
        file("第1季（2024）.jpg", 10_000),
        file("第2季（2026）-poster.webp", 10_000),
        file("poster.jpg", 10_000),
    ];
    let shelf = classify("H 好搭档", &entries);
    let covers: Vec<(&str, Option<&str>)> = shelf
        .works
        .iter()
        .map(|w| (w.title.as_str(), w.cover.map(|i| entries[i].name.as_str())))
        .collect();
    assert_eq!(
        covers,
        [
            ("好搭档 第1季", Some("第1季（2024）.jpg")),
            ("好搭档 第2季", Some("第2季（2026）-poster.webp")),
        ]
    );

    // Hidden files, directories named like images, subtitle-folder entries, and unsupported extensions are ignored.
    let ignored = [
        file("Dune.2021.mkv", 4 * GB),
        file(".poster.jpg", 10_000),
        dir("poster.jpg"),
        file("poster.gif", 10_000),
        file("poster.nfo", 1_000),
        ShelfEntry {
            name: "poster.jpg".into(),
            dir: false,
            size: 10_000,
            folder: Some(2),
        },
    ];
    let ignored_shelf = classify("Dune (2021)", &ignored);
    assert_eq!(ignored_shelf.works.len(), 1);
    assert_eq!(ignored_shelf.works[0].cover, None);
}

#[test]
fn pairing_thousands_of_sidecar_covers_is_not_quadratic() {
    let mut entries = Vec::with_capacity(10_000);
    for i in 0..5000 {
        entries.push(file(
            &format!("Movie Number {i}.{}.1080p.mkv", 1950 + i % 70),
            4 * GB,
        ));
        entries.push(file(
            &format!("Movie Number {i}.{}.1080p.jpg", 1950 + i % 70),
            20_000,
        ));
    }
    let started = std::time::Instant::now();
    let shelf = classify("", &entries);
    assert_eq!(shelf.works.len(), 5000);
    assert!(shelf.works.iter().all(|w| w.cover.is_some()));
    assert!(started.elapsed() < std::time::Duration::from_secs(10));
}
