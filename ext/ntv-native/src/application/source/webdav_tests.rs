//! Tests for the built-in WebDAV plugin running against an in-memory fake PROPFIND server.

use std::{cell::RefCell, rc::Rc};

use url::Url;

use super::{browse, detail, search, validate};
use crate::{
    domain::SourceKind,
    infrastructure::{
        http::{Reply, Request},
        script::{FetchFuture, Fetcher, Services, block_on},
    },
    test_support::builtin,
};

const ROOT: &str = "https://dav.example.com/dav/影视/";
const FOLDERS: &[&str] = &[
    "",
    "电影/",
    "电影/阿凡达 BluRay/",
    "电影/阿凡达 BluRay/BDMV/",
    "电影/阿凡达 BluRay/BDMV/STREAM/",
    "电影/教父 DVD/",
    "电影/教父 DVD/VIDEO_TS/",
    "剧集/",
    "剧集/请回答1988/",
    "剧集/请回答1988/字幕/",
];

#[derive(Default, Clone, Copy, PartialEq)]
enum Auth {
    #[default]
    Basic,
    Digest,
    Public,
}

#[derive(Default)]
struct Dav {
    auth: Auth,
    propfinds: RefCell<usize>,
    authorizations: RefCell<Vec<Option<String>>>,
}

fn href(path: &str) -> String {
    Url::parse(ROOT)
        .unwrap()
        .join(path)
        .unwrap()
        .path()
        .to_owned()
}

fn multistatus(entries: &[(String, bool, u64)]) -> String {
    let responses: String = entries
        .iter()
        .map(|(h, dir, size)| {
            let kind = if *dir { "<d:collection/>" } else { "" };
            format!("<d:response><d:href>{h}</d:href><d:propstat><d:prop><d:resourcetype>{kind}</d:resourcetype><d:getcontentlength>{size}</d:getcontentlength></d:prop></d:propstat></d:response>")
        })
        .collect();
    format!(r#"<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">{responses}</d:multistatus>"#)
}

fn listing(path: &str) -> Option<String> {
    let d = |p: &str| (href(p), true, 0);
    let f = |p: &str, size: u64| (href(p), false, size);
    let entries = match path {
        "" => vec![
            ("/dav/影视/".to_owned(), true, 0),
            f("肖申克的救赎 (1994).mkv", 8 << 30),
            f("肖申克的救赎 (1994).jpg", 24_000),
            d("电影/"),
            d("剧集/"),
        ],
        "电影/" => vec![d("电影/"), d("电影/阿凡达 BluRay/"), d("电影/教父 DVD/")],
        "电影/阿凡达 BluRay/" => vec![
            d("电影/阿凡达 BluRay/"),
            d("电影/阿凡达 BluRay/BDMV/"),
            d("电影/阿凡达 BluRay/CERTIFICATE/"),
            f("电影/阿凡达 BluRay/cover.png", 18_000),
        ],
        "电影/阿凡达 BluRay/BDMV/" => vec![
            d("电影/阿凡达 BluRay/BDMV/"),
            d("电影/阿凡达 BluRay/BDMV/STREAM/"),
        ],
        "电影/阿凡达 BluRay/BDMV/STREAM/" => vec![
            d("电影/阿凡达 BluRay/BDMV/STREAM/"),
            f("电影/阿凡达 BluRay/BDMV/STREAM/00001.m2ts", 2_000_000),
            f("电影/阿凡达 BluRay/BDMV/STREAM/00800.m2ts", 30_000_000_000),
        ],
        "电影/教父 DVD/" => vec![
            d("电影/教父 DVD/"),
            d("电影/教父 DVD/VIDEO_TS/"),
            d("电影/教父 DVD/AUDIO_TS/"),
        ],
        "电影/教父 DVD/VIDEO_TS/" => vec![
            d("电影/教父 DVD/VIDEO_TS/"),
            f("电影/教父 DVD/VIDEO_TS/VIDEO_TS.IFO", 12_288),
            f("电影/教父 DVD/VIDEO_TS/VIDEO_TS.VOB", 50_000_000),
            f("电影/教父 DVD/VIDEO_TS/VTS_01_0.VOB", 20_000_000),
            f("电影/教父 DVD/VIDEO_TS/VTS_01_1.VOB", 1_073_709_056),
            f("电影/教父 DVD/VIDEO_TS/VTS_01_2.VOB", 800_000_000),
        ],
        "剧集/" => vec![d("剧集/"), d("剧集/请回答1988/")],
        "剧集/请回答1988/" => vec![
            d("剧集/请回答1988/"),
            f("剧集/请回答1988/第02集.mp4", 1 << 30),
            f("剧集/请回答1988/第01集.mp4", 1 << 30),
            f("剧集/请回答1988/第01集.chs.srt", 10),
            f("剧集/请回答1988/poster.jpg", 32_000),
            f("剧集/请回答1988/说明.txt", 1),
            d("剧集/请回答1988/字幕/"),
        ],
        "剧集/请回答1988/字幕/" => vec![
            d("剧集/请回答1988/字幕/"),
            f("剧集/请回答1988/字幕/02.eng.ass", 10),
        ],
        _ => return None,
    };
    Some(multistatus(&entries))
}

impl Fetcher for Dav {
    fn send(&self, request: Request) -> FetchFuture {
        assert_eq!(request.method, "PROPFIND");
        assert!(
            request
                .headers
                .iter()
                .any(|(k, v)| k == "Depth" && v == "1")
        );
        *self.propfinds.borrow_mut() += 1;
        let auth = request
            .headers
            .iter()
            .find(|(k, _)| k == "Authorization")
            .map(|(_, v)| v.clone());
        self.authorizations.borrow_mut().push(auth.clone());
        let authorized = match self.auth {
            Auth::Basic => auth.as_deref() == Some("Basic dTpw"),
            Auth::Digest => false,
            Auth::Public => true,
        };
        let path = Url::parse(&request.url).unwrap().path().to_owned();
        let body = FOLDERS
            .iter()
            .find(|f| href(f) == path)
            .and_then(|f| listing(f));
        let reply = match (authorized, body) {
            (false, _) => Reply {
                status: 401,
                headers: vec![(
                    "www-authenticate".to_owned(),
                    if self.auth == Auth::Digest {
                        "Digest realm=\"dav\", qop=\"auth\""
                    } else {
                        "Basic realm=\"dav\""
                    }
                    .to_owned(),
                )],
                body: Vec::new(),
            },
            (true, None) => Reply {
                status: 404,
                ..Default::default()
            },
            (true, Some(body)) => Reply {
                status: 207,
                headers: Vec::new(),
                body: body.into_bytes(),
            },
        };
        Box::pin(async move { Ok(reply) })
    }
}

fn webdav(cfg: &[(&str, &str)]) -> crate::PluginRef {
    builtin("webdav", cfg)
}

fn account() -> crate::PluginRef {
    webdav(&[("url", ROOT), ("username", "u"), ("password", "p")])
}

#[test]
fn validate_normalizes_url_and_explains_failures() {
    let dav = Rc::new(Dav::default());
    let s = || Services::with_fetcher(dav.clone());
    let p = webdav(&[
        ("url", "https://dav.example.com/dav/影视"),
        ("username", "u"),
        ("password", "p"),
    ]);
    assert_eq!(block_on(validate(&p, s())).unwrap().unwrap()["url"], ROOT);
    for (cfg, expected) in [
        (
            &[("url", ROOT), ("username", "u"), ("password", "x")][..],
            "用户名或密码不对",
        ),
        (&[("url", ROOT)][..], "要登录"),
        (
            &[
                ("url", "https://dav.example.com/dav/影视/没有/"),
                ("username", "u"),
                ("password", "p"),
            ][..],
            "找不到这个目录",
        ),
        (&[("url", "dav.example.com/dav/")][..], "http://"),
    ] {
        assert!(
            block_on(validate(&webdav(cfg), s()))
                .unwrap_err()
                .to_string()
                .contains(expected)
        );
    }
    let digest = Rc::new(Dav {
        auth: Auth::Digest,
        ..Default::default()
    });
    let e = block_on(validate(&account(), Services::with_fetcher(digest))).unwrap_err();
    assert!(e.to_string().contains("Digest"), "{e}");
}

#[test]
fn search_descends_and_expands_matching_folders() {
    let dav = Rc::new(Dav::default());
    let s = Services::with_fetcher(dav.clone());
    let p = account();
    let find = |kw: &str| block_on(search(&p, s.clone(), kw, 1)).unwrap().items;

    let movie = find("肖申克的救赎");
    assert_eq!(
        (
            movie.len(),
            movie[0].title.as_str(),
            movie[0].year.as_deref()
        ),
        (1, "肖申克的救赎", Some("1994"))
    );
    let show = find("请回答");
    assert_eq!(
        (
            show.len(),
            show[0].title.as_str(),
            show[0].kind,
            show[0].remarks.as_deref()
        ),
        (1, "请回答1988", Some(SourceKind::Tv), Some("2 集"))
    );
    assert_eq!(find("阿凡达")[0].remarks.as_deref(), Some("原盘"));
    assert_eq!(find("教父")[0].remarks.as_deref(), Some("原盘"));
    let before = *dav.propfinds.borrow();
    find("请回答");
    assert_eq!(*dav.propfinds.borrow(), before);
    assert!(find("不存在的片").is_empty());
}

#[test]
fn detail_headers_connections_subtitles_and_disc() {
    let dav = Rc::new(Dav::default());
    let s = Services::with_fetcher(dav.clone());
    let p = account();
    let show = block_on(search(&p, s.clone(), "请回答", 1)).unwrap().items;
    let d = block_on(detail(&p, s.clone(), &show[0].id))
        .unwrap()
        .unwrap();
    let names: Vec<_> = d.lines[0]
        .episodes
        .iter()
        .map(|e| e.name.as_str())
        .collect();
    assert_eq!(names, ["第1集", "第2集"]);
    let first = &d.lines[0].episodes[0];
    assert_eq!(
        (
            first.playable,
            first.headers["Authorization"].as_str(),
            first.connections
        ),
        (true, "Basic dTpw", 1)
    );
    let subtitles: Vec<Vec<_>> = d.lines[0]
        .episodes
        .iter()
        .map(|e| {
            e.subtitles
                .iter()
                .map(|sub| {
                    (
                        sub.url.rsplit('/').next().unwrap().to_owned(),
                        sub.name.clone(),
                        sub.language.clone(),
                    )
                })
                .collect()
        })
        .collect();
    assert_eq!(
        subtitles,
        [
            vec![(
                "%E7%AC%AC01%E9%9B%86.chs.srt".to_owned(),
                Some("简体中文".to_owned()),
                Some("zh-Hans".to_owned())
            )],
            vec![(
                "02.eng.ass".to_owned(),
                Some("英语".to_owned()),
                Some("en".to_owned())
            )],
        ]
    );
    assert!(
        d.lines[0].episodes[1].subtitles[0]
            .url
            .contains("/%E5%AD%97%E5%B9%95/")
    );

    let four = webdav(&[
        ("url", ROOT),
        ("username", "u"),
        ("password", "p"),
        ("connections", "4"),
    ]);
    let d = block_on(detail(&four, s.clone(), &show[0].id))
        .unwrap()
        .unwrap();
    assert!(d.lines[0].episodes.iter().all(|e| e.connections == 4));

    let disc = block_on(search(&p, s.clone(), "阿凡达", 1)).unwrap().items;
    let disc = block_on(detail(&p, s.clone(), &disc[0].id))
        .unwrap()
        .unwrap();
    let main = &disc.lines[0].episodes;
    assert_eq!((main.len(), main[0].name.as_str()), (1, "正片"));
    assert!(
        main[0].url.ends_with("/STREAM/00800.m2ts"),
        "{}",
        main[0].url
    );

    let dvd = block_on(search(&p, s.clone(), "教父", 1)).unwrap().items;
    let dvd = block_on(detail(&p, s, &dvd[0].id)).unwrap().unwrap();
    let parts: Vec<_> = dvd.lines[0]
        .episodes
        .iter()
        .map(|e| (e.name.as_str(), e.url.rsplit('/').next().unwrap()))
        .collect();
    assert_eq!(
        parts,
        [("第1部分", "VTS_01_1.VOB"), ("第2部分", "VTS_01_2.VOB")]
    );
}

#[test]
fn library_lists_layers_with_show_and_disc_folders_as_works() {
    let dav = Rc::new(Dav::default());
    let s = Services::with_fetcher(dav.clone());
    let p = account();
    let layer = |path: &str| block_on(browse(&p, s.clone(), path)).unwrap().unwrap();

    let root = layer("");
    assert_eq!(root.items.len(), 1);
    assert_eq!(
        root.folders
            .iter()
            .map(|f| f.name.as_str())
            .collect::<Vec<_>>(),
        ["电影", "剧集"]
    );
    let show = layer(&layer(&root.folders[1].path).folders[0].path);
    assert!(show.folders.is_empty());
    assert_eq!(
        (show.items[0].title.as_str(), show.items[0].kind),
        ("请回答1988", Some(SourceKind::Tv))
    );
    assert_eq!(
        block_on(detail(&p, s.clone(), &show.items[0].id))
            .unwrap()
            .unwrap()
            .lines[0]
            .episodes
            .len(),
        2
    );
    let disc = layer(&layer(&root.folders[0].path).folders[0].path);
    assert_eq!(disc.items[0].remarks.as_deref(), Some("原盘"));
    let before = *dav.propfinds.borrow();
    layer("");
    assert_eq!(*dav.propfinds.borrow(), before);
}

#[test]
fn listing_cache_is_not_shared_between_accounts() {
    let dav = Rc::new(Dav::default());
    let s = Services::with_fetcher(dav.clone());
    assert_eq!(
        block_on(search(&account(), s.clone(), "肖申克", 1))
            .unwrap()
            .items
            .len(),
        1
    );
    for (cfg, expected) in [
        (&[("url", ROOT)][..], "要登录"),
        (
            &[("url", ROOT), ("username", "u"), ("password", "x")][..],
            "用户名或密码不对",
        ),
    ] {
        let res = block_on(search(&webdav(cfg), s.clone(), "肖申克", 1));
        assert!(
            res.as_ref()
                .is_err_and(|e| e.to_string().contains(expected)),
            "{res:?}"
        );
    }
    let before = *dav.propfinds.borrow();
    block_on(search(&account(), s, "肖申克", 1)).unwrap();
    assert_eq!(*dav.propfinds.borrow(), before);
}

#[test]
fn public_directory_sends_no_auth_header() {
    let dav = Rc::new(Dav {
        auth: Auth::Public,
        ..Default::default()
    });
    let s = Services::with_fetcher(dav.clone());
    let p = webdav(&[("url", ROOT)]);
    block_on(validate(&p, s.clone())).unwrap();
    let movie = block_on(search(&p, s.clone(), "肖申克", 1)).unwrap().items;
    let d = block_on(detail(&p, s, &movie[0].id)).unwrap().unwrap();
    assert!(d.lines[0].episodes[0].headers.is_empty());
    assert!(dav.authorizations.borrow().iter().all(Option::is_none));
}

#[test]
fn sidecar_covers_attach_credential_free_urls() {
    let dav = Rc::new(Dav::default());
    let s = Services::with_fetcher(dav);
    let p = account();
    let layer = |path: &str| block_on(browse(&p, s.clone(), path)).unwrap().unwrap();

    let root = layer("");
    let movie_poster = root.items[0].poster.as_deref().expect("movie sidecar");
    assert!(
        movie_poster
            .ends_with("%E8%82%96%E7%94%B3%E5%85%8B%E7%9A%84%E6%95%91%E8%B5%8E%20(1994).jpg"),
        "{movie_poster}"
    );
    let movie_detail = block_on(detail(&p, s.clone(), &root.items[0].id))
        .unwrap()
        .unwrap();
    assert_eq!(movie_detail.item.poster.as_deref(), Some(movie_poster));

    let show = layer(&layer(&root.folders[1].path).folders[0].path);
    let show_poster = show.items[0].poster.as_deref().expect("show folder cover");
    assert!(show_poster.ends_with("/poster.jpg"), "{show_poster}");

    let disc = layer(&layer(&root.folders[0].path).folders[0].path);
    let disc_poster = disc.items[0].poster.as_deref().expect("disc folder cover");
    assert!(disc_poster.ends_with("/cover.png"), "{disc_poster}");

    for poster in [movie_poster, show_poster, disc_poster] {
        assert!(poster.starts_with("https://dav.example.com/"));
        assert!(!poster.contains('@'), "credentials leaked: {poster}");
        assert!(!poster.contains("Basic"), "auth leaked: {poster}");
        assert!(!poster.contains("dTpw"), "base64 auth leaked: {poster}");
    }
}
