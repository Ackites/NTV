//! Tests for classify: the real directory structures found on users' cloud drives and the usual ways of filing them.

use super::classify::{Shelf, ShelfEntry, WorkKind, classify};

const GB: u64 = 1024 * 1024 * 1024;

fn file(name: &str, size: u64) -> ShelfEntry {
    ShelfEntry {
        name: name.into(),
        dir: false,
        size,
        folder: None,
    }
}

fn dir(name: &str) -> ShelfEntry {
    ShelfEntry {
        name: name.into(),
        dir: true,
        size: 0,
        folder: None,
    }
}

/// One work: (title, year, the line names with their file names).
type WorkSummary = (String, Option<String>, Vec<(String, Vec<String>)>);

/// Every work.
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
    let (title, year, lines) = &works[0];
    assert_eq!(
        (title.as_str(), year.as_deref()),
        ("蜘蛛侠：崭新之日", Some("2026"))
    );
    // 4K first: HDR10 before SDR and Dolby Vision last (unsupported devices get the colors wrong)
    let names: Vec<_> = lines.iter().map(|(n, _)| n.as_str()).collect();
    assert_eq!(names, ["4K HDR", "4K", "4K 杜比视界", "1080P"]);
    assert_eq!(shelf.works[0].kind, WorkKind::Movie);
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
    assert_eq!(
        w.lines.iter().map(|l| l.name.as_str()).collect::<Vec<_>>(),
        ["4K 杜比视界", "1080P"]
    );
    // A Chinese and English folder name: the English goes into the aliases too
    let shelf = classify(
        "你能看到一切 You Can See Everything",
        &[file("You.Can.See.Everything.2026.2160p.mkv", 9 * GB)],
    );
    let w = &shelf.works[0];
    assert_eq!(
        (w.title.as_str(), w.aliases.as_slice()),
        ("你能看到一切", &["You Can See Everything".to_string()][..])
    );
    // A disc REMUX: the file name only carries a year and tags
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
        (w.title.as_str(), w.year.as_deref()),
        ("生化危机：爆发夜", Some("2026"))
    );
    assert!(
        w.aliases.contains(&"Resident Evil".to_string()),
        "{:?}",
        w.aliases
    );
    assert_eq!(w.lines.len(), 4);
    // A collection folder: different years, or no year at all, are not merged
    let entries = [
        file("Dune.1984.mkv", 4 * GB),
        file("Dune.2021.2160p.mkv", 30 * GB),
    ];
    assert_eq!(classify("沙丘 合集 4K", &entries).works.len(), 2);
    let entries = [
        file("千与千寻.1080p.mkv", 4 * GB),
        file("龙猫.1080p.mkv", 4 * GB),
    ];
    assert_eq!(classify("宫崎骏 1080P", &entries).works.len(), 2);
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
    let titles: Vec<_> = shelf
        .works
        .iter()
        .map(|w| (w.title.as_str(), w.year.as_deref()))
        .collect();
    // No title and a filing folder: nothing is recognized and nothing is listed
    assert_eq!(
        titles,
        [
            ("Arrival", Some("2016")),
            ("Dune", Some("1984")),
            ("Dune", Some("2021"))
        ]
    );
    assert_eq!(shelf.folders, [4, 5]);
    // The same at the root
    assert!(classify("", &[file("2026.2160p.mkv", GB)]).works.is_empty());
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
    // Extras are skipped and not descended into
    assert!(shelf.folders.is_empty());

    // The plugin lists that season again (the folder name coming from `context`): English episodes land under the Chinese title with the year and season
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
            "4K".to_string(),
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

    let entries = [
        file("Inception.2010.2160p.mkv", 30 * GB),
        file("Inception.1080p.mkv", 8 * GB),
    ];
    let shelf = classify("", &entries);
    assert_eq!(shelf.works.len(), 1);
    assert_eq!(
        shelf.works[0]
            .lines
            .iter()
            .map(|l| l.name.as_str())
            .collect::<Vec<_>>(),
        ["4K", "1080P"]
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
    let names: Vec<_> = classify("", &entries).works[0]
        .lines
        .iter()
        .map(|l| l.name.clone())
        .collect();
    assert_eq!(names, ["4K REMUX", "4K WEB-DL", "版本 1", "版本 2"]);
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

/// A directory filing thousands of movies: every file has to find its own group, and comparing group by group is quadratic (before the change 5000 movies took over 4 seconds in release,
/// longer on a phone; and the detail reclassified its directory on every open). With a key index it takes a few hundred milliseconds even in debug, so the limit is generous and only guards against going quadratic again.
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
    let elapsed = started.elapsed();
    assert_eq!(shelf.works.len(), 5000);
    assert!(
        elapsed < std::time::Duration::from_secs(10),
        "用了 {elapsed:?}"
    );
}

#[test]
fn keys_are_stable() {
    let entries = [file("Dune.2021.2160p.mkv", GB), file("Show.S01E01.mkv", GB)];
    let a = classify("x", &entries);
    let b = classify("x", &entries);
    let keys: Vec<_> = a.works.iter().map(|w| w.key.as_str()).collect();
    assert_eq!(
        keys,
        b.works.iter().map(|w| w.key.as_str()).collect::<Vec<_>>()
    );
    assert_eq!(keys, ["m:dune:2021", "t:show:1"]);
}
