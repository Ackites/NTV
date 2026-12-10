//! Table-driven tests for [`super::parse_name`].

use super::parse_name;

type Expect<'a> = (
    &'a str,
    &'a [&'a str],
    Option<&'a str>,
    Option<u32>,
    Option<u32>,
    &'a str,
);

#[track_caller]
fn check_all(cases: &[(&str, Expect<'_>)]) {
    for &(name, (title, aliases, year, season, episode, version)) in cases {
        let p = parse_name(name);
        assert_eq!(
            (
                p.title.as_str(),
                p.aliases.iter().map(String::as_str).collect::<Vec<_>>(),
                p.year.as_deref(),
                p.season,
                p.episode,
                p.version.as_str()
            ),
            (title, aliases.to_vec(), year, season, episode, version),
            "{name}"
        );
    }
}

#[test]
fn release_name_splits_chinese_and_english_titles() {
    check_all(&[
        (
            "生化危机：爆发夜.Resident.Evil.2026.2160p.WEB-DL.HDR.DV.H265.mkv",
            (
                "生化危机：爆发夜",
                &["Resident Evil"],
                Some("2026"),
                None,
                None,
                "4K 杜比视界",
            ),
        ),
        (
            "你能看到一切 You Can See Everything (2026) 4K.mp4",
            (
                "你能看到一切",
                &["You Can See Everything"],
                Some("2026"),
                None,
                None,
                "4K",
            ),
        ),
        (
            "肖申克的救赎.The.Shawshank.Redemption.1994.BluRay.1080p.x265.10bit.中英字幕.mkv",
            (
                "肖申克的救赎",
                &["The Shawshank Redemption"],
                Some("1994"),
                None,
                None,
                "1080P",
            ),
        ),
        (
            "Oppenheimer.2023.IMAX.2160p.UHD.BluRay.REMUX.HDR.HEVC.DTS-HD.MA.5.1-FGT.mkv",
            ("Oppenheimer", &[], Some("2023"), None, None, "4K HDR"),
        ),
        (
            "Spider-Man.No.Way.Home.2021.mkv",
            ("Spider-Man No Way Home", &[], Some("2021"), None, None, ""),
        ),
        (
            "Mad.Max.Fury.Road.2015.mkv",
            ("Mad Max Fury Road", &[], Some("2015"), None, None, ""),
        ),
    ]);
}

#[test]
fn year_is_the_last_standalone_year() {
    check_all(&[
        (
            "请回答1988.E05.mkv",
            ("请回答1988", &[], None, None, Some(5), ""),
        ),
        (
            "流浪地球2.2023.2160p.mkv",
            ("流浪地球2", &[], Some("2023"), None, None, "4K"),
        ),
        (
            "Blade.Runner.2049.2017.1080p.mkv",
            ("Blade Runner 2049", &[], Some("2017"), None, None, "1080P"),
        ),
        ("1917.2019.mkv", ("1917", &[], Some("2019"), None, None, "")),
        (
            "Resident Evil 2026 (2026) 2160p.mkv",
            ("Resident Evil", &[], Some("2026"), None, None, "4K"),
        ),
        (
            "[电影天堂www.dytt89.com]沙丘2-2024_HD国英双语中英双字.mp4",
            ("沙丘2", &[], Some("2024"), None, None, ""),
        ),
    ]);
}

#[test]
fn name_without_title_yields_year_and_version() {
    check_all(&[
        (
            "2026.1080p.AMZN.WEB-DL.DDP5.1.H.265.mkv",
            ("", &[], Some("2026"), None, None, "1080P"),
        ),
        (
            "2026.2160p.iT.WEB-DL.H.265.DV.DDP5.1.Atmos.mkv",
            ("", &[], Some("2026"), None, None, "4K 杜比视界"),
        ),
        (
            "2026.2160p.iT.WEB-DL.H.265.HDR.DDP5.1.Atmos.mkv",
            ("", &[], Some("2026"), None, None, "4K HDR"),
        ),
        (
            "2026.2160p.UHD.BluRay.REMUX.HEVC.DV.HDR.TrueHD.Atmos.7.1.2Audio-年糕.mkv",
            ("", &[], Some("2026"), None, None, "4K 杜比视界"),
        ),
        ("第05集.mp4", ("", &[], None, None, Some(5), "")),
        ("05.mp4", ("", &[], None, None, Some(5), "")),
        ("E12.mkv", ("", &[], None, None, Some(12), "")),
    ]);
}

#[test]
fn season_and_episode_forms() {
    check_all(&[
        (
            "Good.Partner.S01E01.2160p.mkv",
            ("Good Partner", &[], None, Some(1), Some(1), "4K"),
        ),
        (
            "【高清剧集网 www.ddrk.me】好搭档.Good.Partner.S01E03.2024.1080p.NF.WEB-DL.H264.DDP5.1-ADWeb.mkv",
            (
                "好搭档",
                &["Good Partner"],
                Some("2024"),
                Some(1),
                Some(3),
                "1080P",
            ),
        ),
        (
            "庆余年 第二季 第3集 4K.mp4",
            ("庆余年", &[], None, Some(2), Some(3), "4K"),
        ),
        ("庆余年第二季.mp4", ("庆余年", &[], None, Some(2), None, "")),
        (
            "The.Last.of.Us.S02E01.2160p.mkv",
            ("The Last of Us", &[], None, Some(2), Some(1), "4K"),
        ),
        ("Show.1x03.mkv", ("Show", &[], None, Some(1), Some(3), "")),
        ("Show EP 07.mkv", ("Show", &[], None, None, Some(7), "")),
        (
            "[Hall_of_C] Hunter x Hunter - 01 [1080p].mkv",
            ("Hunter x Hunter", &[], None, None, Some(1), "1080P"),
        ),
        (
            "[GM-Team][国漫][凡人修仙传][Fan Ren Xiu Xian Zhuan][2020][120][AVC][GB][1080P].mp4",
            (
                "凡人修仙传",
                &["Fan Ren Xiu Xian Zhuan"],
                Some("2020"),
                None,
                Some(120),
                "1080P",
            ),
        ),
    ]);
}

#[test]
fn folder_names_prefixes_seasons_dots_and_tags() {
    check_all(&[
        ("H 好搭档", ("好搭档", &[], None, None, None, "")),
        ("第1季（2024）", ("", &[], Some("2024"), Some(1), None, "")),
        (
            "第2季（2026）【共16集 每周五更新】",
            ("", &[], Some("2026"), Some(2), None, ""),
        ),
        ("Season 2", ("", &[], None, Some(2), None, "")),
        (
            "蜘蛛侠：崭新之日 .HDR&杜比视界 4K 高码率",
            ("蜘蛛侠：崭新之日", &[], None, None, None, "4K 杜比视界"),
        ),
        (
            "【标.准.人】4K.UHD蓝光原盘 中字",
            ("标准人", &[], None, None, None, "4K"),
        ),
        (
            "《流浪地球2》4K.mp4",
            ("流浪地球2", &[], None, None, None, "4K"),
        ),
        ("庆余年4K.mp4", ("庆余年", &[], None, None, None, "4K")),
        (
            "X战警：天启.mkv",
            ("X战警：天启", &[], None, None, None, ""),
        ),
        ("流浪地球２.mkv", ("流浪地球2", &[], None, None, None, "")),
    ]);
}

#[test]
fn parts_extras_and_extensions() {
    for (name, title, part) in [
        ("Avatar.2009.CD2.mkv", "Avatar", Some(2)),
        ("让子弹飞(上).mp4", "让子弹飞", Some(1)),
    ] {
        let p = parse_name(name);
        assert_eq!((p.title.as_str(), p.part), (title, part));
    }
    assert!(parse_name("Movie.2019.sample.mkv").extra);
    assert!(parse_name("正式预告.mp4").extra);
    assert!(!parse_name("Movie.2019.mkv").extra);
    assert!(parse_name("a.mkv").video && parse_name("a.ISO").video && parse_name("a.m2ts").video);
    for ext in [
        "mp4", "mkv", "mov", "m4v", "webm", "flv", "f4v", "ts", "m2ts", "mts", "avi", "wmv", "asf",
        "rmvb", "rm", "mpg", "mpeg", "vob", "ogv", "3gp", "divx", "iso",
    ] {
        let p = parse_name(&format!("Film.2020.{ext}"));
        assert!(
            p.video && p.title == "Film" && p.year.as_deref() == Some("2020"),
            "{ext}: {p:?}"
        );
    }
    for ext in [
        "srt", "ass", "ssa", "vtt", "sup", "sub", "idx", "smi", "sami", "ttml", "dfxp", "lrc",
        "ifo", "bup",
    ] {
        let p = parse_name(&format!("Film.2020.{ext}"));
        assert!(
            !p.video && p.title == "Film" && p.year.as_deref() == Some("2020"),
            "{ext}: {p:?}"
        );
    }
    assert!(!parse_name("Mr.Robot").video);
    assert_eq!(parse_name("Mr.Robot").title, "Mr Robot");
    assert_eq!(parse_name("阿凡达.2009.iso").version, "原盘");
}
