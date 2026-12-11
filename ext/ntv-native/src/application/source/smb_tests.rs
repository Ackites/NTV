//! Tests for the built-in SMB plugin running against an in-memory fake share.

use std::{cell::RefCell, rc::Rc};

use ntv_smb::{Credentials, Entry, SmbAddress, SmbError};

use crate::{
    application::{builtins, runtime, source},
    domain::{Capability, PluginManifest, SourceKind},
    infrastructure::script::{Services, ShareFuture, Shares, block_on},
    test_support::builtin,
};

#[derive(Default)]
struct Nas(RefCell<Vec<(String, String)>>);

fn entry(name: &str, dir: bool, size: u64) -> Entry {
    Entry {
        name: name.to_owned(),
        dir,
        size,
    }
}

impl Shares for Nas {
    fn list(&self, address: SmbAddress, credentials: Credentials) -> ShareFuture {
        self.0
            .borrow_mut()
            .push((address.path().to_owned(), credentials.user.clone()));
        let entries = match (address.share(), address.path()) {
            ("影视", "") => Some(vec![
                entry("肖申克的救赎 (1994).chs.srt", false, 10),
                entry("肖申克的救赎 (1994).mkv", false, 8 << 30),
                entry("肖申克的救赎 (1994).jpg", false, 20_000),
                entry("请回答1988", true, 0),
                entry("阿凡达 BluRay", true, 0),
                entry("教父 DVD", true, 0),
                entry("纪录片", true, 0),
                entry("说明.txt", false, 1),
            ]),
            ("影视", "纪录片") => Some(vec![entry("地球脉动 (2006)", true, 0)]),
            ("影视", "纪录片/地球脉动 (2006)") => Some(vec![
                entry("Planet.Earth.S01E01.1080p.mkv", false, 1 << 30),
                entry("Planet.Earth.S01E02.1080p.mkv", false, 1 << 30),
                entry("cover.png", false, 18_000),
            ]),
            ("影视", "请回答1988") => Some(vec![
                entry("Season 2", true, 0),
                entry("Season 2.jpg", false, 15_000),
                entry("第01集.chs.ass", false, 10),
                entry("第01集.mkv", false, 1 << 30),
                entry("第02集.mkv", false, 1 << 30),
                entry("第10集.mkv", false, 1 << 30),
            ]),
            ("影视", "阿凡达 BluRay") => Some(vec![
                entry("BDMV", true, 0),
                entry("CERTIFICATE", true, 0),
                entry("poster.webp", false, 12_000),
            ]),
            ("影视", "阿凡达 BluRay/BDMV") => Some(vec![entry("STREAM", true, 0)]),
            ("影视", "阿凡达 BluRay/BDMV/STREAM") => Some(vec![
                entry("00001.m2ts", false, 2_000_000_000),
                entry("00800.m2ts", false, 30_000_000_000),
            ]),
            ("影视", "教父 DVD") => {
                Some(vec![entry("VIDEO_TS", true, 0), entry("AUDIO_TS", true, 0)])
            }
            ("影视", "教父 DVD/VIDEO_TS") => Some(vec![
                entry("VIDEO_TS.IFO", false, 12_288),
                entry("VIDEO_TS.VOB", false, 50_000_000),
                entry("VTS_01_0.VOB", false, 20_000_000),
                entry("VTS_01_1.VOB", false, 1_073_709_056),
                entry("VTS_01_2.VOB", false, 800_000_000),
                entry("VTS_02_1.VOB", false, 150_000_000),
            ]),
            _ => None,
        };
        let result = entries.ok_or(SmbError::NotFound);
        Box::pin(async move { result })
    }
}

fn smb(url: &str, user: &str, pass: &str) -> crate::PluginRef {
    builtin(
        "smb",
        &[("url", url), ("username", user), ("password", pass)],
    )
}

fn services() -> (Rc<Nas>, Services) {
    let nas = Rc::new(Nas::default());
    let s = Services {
        shares: nas.clone(),
        ..Services::offline()
    };
    (nas, s)
}

#[test]
fn smb_share_search_detail_disc_and_library() {
    let manifest = PluginManifest::parse(builtins::script("smb")).unwrap();
    assert!(manifest.provides(Capability::Source));
    assert_eq!(
        manifest
            .fields
            .iter()
            .map(|f| f.name.as_str())
            .collect::<Vec<_>>(),
        ["url", "username", "password"]
    );

    let (nas, s) = services();
    assert_eq!(
        block_on(source::validate(
            &smb("smb://nas.local/影视", "u", "p"),
            s.clone()
        ))
        .unwrap()
        .unwrap()["url"],
        "smb://nas.local/影视/"
    );
    let e = block_on(source::validate(&smb("smb://nas.local", "", ""), s.clone())).unwrap_err();
    assert!(e.to_string().contains("smb://主机/共享名"), "{e}");
    assert_eq!(
        block_on(source::validate(
            &smb(r"\\nas.local\影视", "u", "p"),
            s.clone()
        ))
        .unwrap()
        .unwrap()["url"],
        "smb://nas.local/影视/"
    );

    let p = smb("smb://nas.local/影视/", "u", "p");
    let movie = block_on(source::search(&p, s.clone(), "肖申克", 1)).unwrap();
    assert_eq!(
        (
            movie.items.len(),
            movie.items[0].title.as_str(),
            movie.items[0].year.as_deref()
        ),
        (1, "肖申克的救赎", Some("1994"))
    );

    let d = block_on(source::detail(&p, s.clone(), &movie.items[0].id))
        .unwrap()
        .unwrap();
    let ep = &d.lines[0].episodes[0];
    assert_eq!(
        ep.url,
        "smb://nas.local/影视/%E8%82%96%E7%94%B3%E5%85%8B%E7%9A%84%E6%95%91%E8%B5%8E%20(1994).mkv"
    );
    assert!(ep.playable);
    assert_eq!(ep.headers["Authorization"], "Basic dTpw");
    assert_eq!(
        (
            ep.subtitles.len(),
            ep.subtitles[0].name.as_deref(),
            ep.subtitles[0].language.as_deref()
        ),
        (1, Some("简体中文"), Some("zh-Hans"))
    );
    assert!(
        SmbAddress::parse(&ep.url)
            .unwrap()
            .path()
            .ends_with("(1994).mkv")
    );

    let show = block_on(source::search(&p, s.clone(), "请回答", 1)).unwrap();
    let show = block_on(source::detail(&p, s.clone(), &show.items[0].id))
        .unwrap()
        .unwrap();
    let names: Vec<_> = show.lines[0]
        .episodes
        .iter()
        .map(|e| e.name.as_str())
        .collect();
    assert_eq!(names, ["第1集", "第2集", "第10集"]);
    assert_eq!(show.lines[0].episodes[0].subtitles.len(), 1);
    assert!(show.lines[0].episodes[1].subtitles.is_empty());

    let docs = block_on(source::search(&p, s.clone(), "地球脉动", 1)).unwrap();
    assert_eq!(
        (
            docs.items.len(),
            docs.items[0].title.as_str(),
            docs.items[0].year.as_deref()
        ),
        (1, "地球脉动 第1季", Some("2006"))
    );

    let disc = block_on(source::search(&p, s.clone(), "阿凡达", 1)).unwrap();
    let disc = block_on(source::detail(&p, s.clone(), &disc.items[0].id))
        .unwrap()
        .unwrap();
    assert!(
        disc.lines[0].episodes[0]
            .url
            .ends_with("/STREAM/00800.m2ts")
    );

    let dvd = block_on(source::search(&p, s.clone(), "教父", 1)).unwrap();
    let dvd = block_on(source::detail(&p, s.clone(), &dvd.items[0].id))
        .unwrap()
        .unwrap();
    let dvd_eps: Vec<_> = dvd.lines[0]
        .episodes
        .iter()
        .map(|e| (e.name.as_str(), e.url.rsplit('/').next().unwrap()))
        .collect();
    assert_eq!(
        dvd_eps,
        [("第1部分", "VTS_01_1.VOB"), ("第2部分", "VTS_01_2.VOB")]
    );

    let browse = |path: &str| {
        block_on(source::browse(&p, s.clone(), path))
            .unwrap()
            .unwrap()
    };
    let root = browse("");
    assert_eq!((root.items.len(), root.folders.len()), (1, 4));
    let folder = root
        .folders
        .iter()
        .find(|f| f.name == "请回答1988")
        .unwrap();
    let show = browse(&folder.path);
    assert!(show.folders.is_empty());
    assert_eq!(
        show.items
            .iter()
            .map(|i| (i.title.as_str(), i.kind))
            .collect::<Vec<_>>(),
        [
            ("请回答1988", Some(SourceKind::Tv)),
            ("请回答1988 第2季", Some(SourceKind::Tv))
        ]
    );
    let disc = root
        .folders
        .iter()
        .find(|f| f.name == "阿凡达 BluRay")
        .unwrap();
    assert_eq!(browse(&disc.path).items[0].remarks.as_deref(), Some("原盘"));

    let asked = nas.0.borrow();
    assert!(asked.iter().all(|(_, user)| user == "u"));
    assert_eq!(asked.iter().filter(|(path, _)| path.is_empty()).count(), 3);
}

#[test]
fn smb_listing_cache_is_per_account() {
    let (nas, s) = services();
    let url = "smb://nas.local/影视/";
    for p in [smb(url, "u", "p"), smb(url, "v", "p"), smb(url, "", "")] {
        block_on(source::search(&p, s.clone(), "肖申克", 1)).unwrap();
    }
    let roots: Vec<String> = nas
        .0
        .borrow()
        .iter()
        .filter(|(path, _)| path.is_empty())
        .map(|(_, user)| user.clone())
        .collect();
    assert_eq!(roots, ["u", "v", "guest"]);
    let before = nas.0.borrow().len();
    block_on(source::search(&smb(url, "u", "p"), s, "肖申克", 1)).unwrap();
    assert_eq!(nas.0.borrow().len(), before);
}

#[test]
fn smb_guest_sends_no_credentials() {
    let (nas, s) = services();
    let p = smb("smb://nas.local/影视/", "", "");
    let movie = block_on(source::search(&p, s.clone(), "肖申克", 1)).unwrap();
    let d = block_on(source::detail(&p, s.clone(), &movie.items[0].id))
        .unwrap()
        .unwrap();
    assert!(d.lines[0].episodes[0].headers.is_empty());
    assert_eq!(nas.0.borrow()[0].1, "guest");
    assert!(
        block_on(runtime::validate(&p, runtime::Scope::Plugin, s))
            .unwrap()
            .is_none()
    );
}

#[test]
fn smb_sidecar_covers_attach_credential_free_urls() {
    let (_nas, s) = services();
    let p = smb("smb://nas.local/影视/", "u", "p");
    let browse = |path: &str| {
        block_on(source::browse(&p, s.clone(), path))
            .unwrap()
            .unwrap()
    };

    let root = browse("");
    let movie_poster = root.items[0].poster.as_deref().expect("movie sidecar");
    assert!(
        movie_poster
            .ends_with("%E8%82%96%E7%94%B3%E5%85%8B%E7%9A%84%E6%95%91%E8%B5%8E%20(1994).jpg"),
        "{movie_poster}"
    );
    let movie_detail = block_on(source::detail(&p, s.clone(), &root.items[0].id))
        .unwrap()
        .unwrap();
    assert_eq!(movie_detail.item.poster.as_deref(), Some(movie_poster));

    let show_dir = root
        .folders
        .iter()
        .find(|f| f.name == "请回答1988")
        .unwrap();
    let show = browse(&show_dir.path);
    let season2 = show
        .items
        .iter()
        .find(|i| i.title == "请回答1988 第2季")
        .unwrap();
    let season_poster = season2.poster.as_deref().expect("season sidecar");
    assert!(
        season_poster.ends_with("/Season%202.jpg"),
        "{season_poster}"
    );

    let disc_dir = root
        .folders
        .iter()
        .find(|f| f.name == "阿凡达 BluRay")
        .unwrap();
    let disc_poster = browse(&disc_dir.path).items[0]
        .poster
        .as_deref()
        .expect("disc folder cover")
        .to_owned();
    assert!(disc_poster.ends_with("/poster.webp"), "{disc_poster}");

    let docs = block_on(source::search(&p, s, "地球脉动", 1)).unwrap();
    let docs_poster = docs.items[0].poster.as_deref().expect("tv folder cover");
    assert!(docs_poster.ends_with("/cover.png"), "{docs_poster}");

    for poster in [
        movie_poster,
        season_poster,
        disc_poster.as_str(),
        docs_poster,
    ] {
        assert!(poster.starts_with("smb://nas.local/"));
        assert!(!poster.contains('@'), "credentials leaked: {poster}");
        assert!(!poster.contains("Basic"), "auth leaked: {poster}");
        assert!(!poster.contains("dTpw"), "base64 auth leaked: {poster}");
    }
}
