
use std::{cell::RefCell, collections::BTreeMap, rc::Rc};

use url::Url;

use super::{
    catalog, resolver,
    runtime::{self, PluginRef},
    source, theme,
};
use crate::{
    domain::{Appearance, Capability, MediaKind, PluginManifest, SectionLayout},
    infrastructure::{
        http::{Reply, Request},
        script::{FetchFuture, Fetcher, Services, block_on},
    },
};

const HELLO: &str = include_str!("../../../../docs/plugins/examples/hello-catalog.js");
const WEBDAV: &str = include_str!("../../../../docs/plugins/examples/webdav.js");
const RESOLVER: &str = include_str!("../../../../docs/plugins/examples/page-resolver.js");
const THEME: &str = include_str!("../../../../docs/plugins/examples/orange-theme.js");
const LIGHT: &str = include_str!("../../../../docs/plugins/examples/light-theme.js");
const ALL_IN_ONE: &str = include_str!("../../../../docs/plugins/examples/all-in-one.js");
const QUARK: &str = include_str!("../../../../docs/plugins/examples/quark.js");

fn plugin(source: &str, config: &[(&str, &str)]) -> PluginRef {
    PluginRef {
        source: source.to_owned(),
        config: config
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect::<BTreeMap<_, _>>(),
        cancel: None,
    }
}

#[test]
fn 示例清单都有效() {
    let cases = [
        (HELLO, Capability::Catalog),
        (WEBDAV, Capability::Source),
        (RESOLVER, Capability::Resolver),
        (THEME, Capability::Theme),
        (LIGHT, Capability::Theme),
        (ALL_IN_ONE, Capability::Catalog),
        (QUARK, Capability::Source),
    ];
    for (source, capability) in cases {
        let m = PluginManifest::parse(source).unwrap_or_else(|e| panic!("{e}"));
        assert!(m.provides(capability), "{}", m.id);
    }
    let m = PluginManifest::parse(WEBDAV).unwrap();
    let fields: Vec<_> = m.fields.iter().map(|f| f.name.as_str()).collect();
    assert_eq!(fields, ["url", "username", "password", "connections"]);
}

#[test]
fn 最小媒体库() {
    let p = plugin(HELLO, &[]);
    let services = || Services::offline();
    let sections = block_on(catalog::home(&p, services())).unwrap();
    assert_eq!(sections.len(), 3);
    assert_eq!(
        (sections[0].layout, sections[1].tiles[0].icon.as_deref()),
        (SectionLayout::Hero, Some("tv"))
    );
    let tv = block_on(catalog::list(&p, services(), "tv", 1)).unwrap();
    assert_eq!(tv.items.len(), 1);
    let d = block_on(catalog::detail(&p, services(), "movie/1"))
        .unwrap()
        .unwrap();
    assert_eq!(d.media.title, "肖申克的救赎");
    let layouts: Vec<_> = d
        .sections
        .iter()
        .map(|s| (s.id.as_str(), s.layout))
        .collect();
    assert_eq!(
        layouts,
        [
            ("overview", SectionLayout::Posters),
            ("facts", SectionLayout::Facts),
            ("more", SectionLayout::Posters),
            ("notes", SectionLayout::Text),
        ]
    );
    assert_eq!(d.sections[2].media.len(), 2);
    let found = block_on(catalog::search(&p, services(), "霸王", 1)).unwrap();
    assert_eq!(found.items[0].id, "movie/2");
}

#[derive(Default)]
struct Dav {
    propfinds: RefCell<usize>,
}

const ROOT: &str = "https://dav.example.com/dav/影视/";

fn href(path: &str) -> String {
    Url::parse(ROOT)
        .unwrap()
        .join(path)
        .unwrap()
        .path()
        .to_owned()
}

fn multistatus(entries: &[(String, bool)]) -> String {
    let sized: Vec<_> = entries.iter().map(|(h, d)| (h.clone(), *d, 0)).collect();
    multistatus_sized(&sized)
}

fn multistatus_sized(entries: &[(String, bool, u64)]) -> String {
    let responses: String = entries
        .iter()
        .map(|(href, dir, size)| {
            let kind = if *dir { "<d:collection/>" } else { "" };
            format!("<d:response><d:href>{href}</d:href><d:propstat><d:prop><d:resourcetype>{kind}</d:resourcetype><d:getcontentlength>{size}</d:getcontentlength></d:prop></d:propstat></d:response>")
        })
        .collect();
    format!(r#"<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">{responses}</d:multistatus>"#)
}

impl Fetcher for Dav {
    fn send(&self, request: Request) -> FetchFuture {
        assert_eq!(request.method, "PROPFIND");
        *self.propfinds.borrow_mut() += 1;
        // Basic dTpw = "u:p"
        let authorized = request
            .headers
            .iter()
            .any(|(k, v)| k == "Authorization" && v == "Basic dTpw");
        let path = Url::parse(&request.url).unwrap().path().to_owned();
        let body = if path == href("") {
            multistatus(&[
                (href(""), true),
                (href("肖申克的救赎 (1994).mkv"), false),
                (href("请回答1988/"), true),
                (href("阿凡达 BluRay/"), true),
            ])
        } else if path == href("阿凡达 BluRay/") {
            multistatus(&[
                (href("阿凡达 BluRay/"), true),
                (href("阿凡达 BluRay/BDMV/"), true),
                (href("阿凡达 BluRay/CERTIFICATE/"), true),
            ])
        } else if path == href("阿凡达 BluRay/BDMV/") {
            multistatus(&[
                (href("阿凡达 BluRay/BDMV/"), true),
                (href("阿凡达 BluRay/BDMV/STREAM/"), true),
            ])
        } else if path == href("阿凡达 BluRay/BDMV/STREAM/") {
            multistatus_sized(&[
                (href("阿凡达 BluRay/BDMV/STREAM/"), true, 0),
                (
                    href("阿凡达 BluRay/BDMV/STREAM/00001.m2ts"),
                    false,
                    2_000_000,
                ),
                (
                    href("阿凡达 BluRay/BDMV/STREAM/00800.m2ts"),
                    false,
                    30_000_000_000,
                ),
            ])
        } else if path == href("请回答1988/") {
            multistatus(&[
                (href("请回答1988/"), true),
                (href("请回答1988/第02集.mp4"), false),
                (href("请回答1988/第01集.mp4"), false),
                (href("请回答1988/第01集.chs.srt"), false),
                (href("请回答1988/说明.txt"), false),
                (href("请回答1988/字幕/"), true),
            ])
        } else if path == href("请回答1988/字幕/") {
            multistatus(&[
                (href("请回答1988/字幕/"), true),
                (href("请回答1988/字幕/02.eng.ass"), false),
            ])
        } else {
            String::new()
        };
        let status = if !authorized {
            401
        } else if body.is_empty() {
            404
        } else {
            207
        };
        Box::pin(async move {
            Ok(Reply {
                status,
                headers: Vec::new(),
                body: body.into_bytes(),
            })
        })
    }
}

#[test]
fn webdav_播放源() {
    let dav = Rc::new(Dav::default());
    let services = Services::with_fetcher(dav.clone());
    let p = plugin(
        WEBDAV,
        &[
            ("url", "https://dav.example.com/dav/影视"),
            ("username", "u"),
            ("password", "p"),
        ],
    );
    let config = block_on(source::validate(&p, services.clone()))
        .unwrap()
        .unwrap();
    assert_eq!(config["url"], ROOT);

    let movie = block_on(source::search(&p, services.clone(), "肖申克的救赎", 1)).unwrap();
    assert_eq!(movie.items.len(), 1);
    assert_eq!(
        (
            movie.items[0].title.as_str(),
            movie.items[0].year.as_deref()
        ),
        ("肖申克的救赎", Some("1994"))
    );
    let before = *dav.propfinds.borrow();
    let show = block_on(source::search(&p, services.clone(), "请回答", 1)).unwrap();
    assert_eq!(*dav.propfinds.borrow(), before + 1, "根目录列表应来自缓存");
    assert_eq!(
        (
            show.items[0].title.as_str(),
            show.items[0].year.as_deref(),
            show.items[0].remarks.as_deref()
        ),
        ("请回答1988", None, Some("2 集"))
    );

    let detail = block_on(source::detail(&p, services.clone(), &show.items[0].id))
        .unwrap()
        .unwrap();
    let episodes: Vec<_> = detail.lines[0]
        .episodes
        .iter()
        .map(|e| e.name.as_str())
        .collect();
    assert_eq!(episodes, ["第1集", "第2集"]);
    let first = &detail.lines[0].episodes[0];
    assert!(first.playable);
    assert_eq!(first.headers["Authorization"], "Basic dTpw");
    let subtitles: Vec<_> = detail.lines[0]
        .episodes
        .iter()
        .map(|e| {
            e.subtitles
                .iter()
                .map(|s| {
                    (
                        s.url.rsplit('/').next().unwrap().to_owned(),
                        s.name.clone(),
                        s.language.clone(),
                    )
                })
                .collect::<Vec<_>>()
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
        detail.lines[0].episodes[1].subtitles[0]
            .url
            .contains("/%E5%AD%97%E5%B9%95/")
    );
    assert_eq!(first.connections, 1);
    let four = plugin(
        WEBDAV,
        &[
            ("url", ROOT),
            ("username", "u"),
            ("password", "p"),
            ("connections", "4"),
        ],
    );
    let detail = block_on(source::detail(&four, services.clone(), &show.items[0].id))
        .unwrap()
        .unwrap();
    assert!(detail.lines[0].episodes.iter().all(|e| e.connections == 4));
    assert!(first.url.starts_with("https://dav.example.com/dav/"));

    let wrong = plugin(
        WEBDAV,
        &[("url", ROOT), ("username", "u"), ("password", "x")],
    );
    let e = block_on(source::validate(
        &wrong,
        Services::with_fetcher(dav.clone()),
    ))
    .unwrap_err();
    assert!(e.to_string().contains("用户名或密码不对"), "{e}");

    let disc = block_on(source::search(&p, services.clone(), "阿凡达", 1)).unwrap();
    let disc = block_on(source::detail(&p, services.clone(), &disc.items[0].id))
        .unwrap()
        .unwrap();
    let main = &disc.lines[0].episodes;
    assert_eq!(main.len(), 1);
    assert_eq!(main[0].name, "正片");
    assert!(
        main[0].url.ends_with("/STREAM/00800.m2ts"),
        "{}",
        main[0].url
    );

    let browse = |path: &str| {
        block_on(source::browse(&p, services.clone(), path))
            .unwrap()
            .unwrap()
    };
    let root = browse("");
    assert_eq!(root.items.len(), 1);
    assert_eq!(
        (root.items[0].title.as_str(), root.items[0].year.as_deref()),
        ("肖申克的救赎", Some("1994"))
    );
    assert_eq!(root.folders.len(), 2);
    let show = root
        .folders
        .iter()
        .find(|f| f.name == "请回答1988")
        .unwrap();
    let show = browse(&show.path);
    assert!(show.folders.is_empty());
    assert_eq!(show.items.len(), 1);
    assert_eq!(
        (show.items[0].title.as_str(), show.items[0].kind),
        ("请回答1988", Some(crate::domain::SourceKind::Tv))
    );
    let detail = block_on(source::detail(&p, services.clone(), &show.items[0].id))
        .unwrap()
        .unwrap();
    assert_eq!(detail.lines[0].episodes.len(), 2);
    let disc = root
        .folders
        .iter()
        .find(|f| f.name == "阿凡达 BluRay")
        .unwrap();
    let disc = browse(&disc.path);
    assert_eq!(disc.items[0].remarks.as_deref(), Some("原盘"));
    let before = *dav.propfinds.borrow();
    browse("");
    assert_eq!(*dav.propfinds.borrow(), before);
}

struct Page;

impl Fetcher for Page {
    fn send(&self, request: Request) -> FetchFuture {
        let body = if request.url.ends_with("/share/1") {
            r#"<script>var player = { "url": "https:\/\/cdn.video.example.com\/v\/1\/index.m3u8" };</script>"#
        } else {
            "<html>没有视频</html>"
        };
        Box::pin(async move { Ok(Reply::text(body)) })
    }
}

#[test]
fn 网页播放页解析() {
    let p = plugin(RESOLVER, &[]);
    let services = || Services::with_fetcher(Rc::new(Page));
    let r = block_on(resolver::resolve(
        &p,
        services(),
        "https://video.example.com/share/1",
    ))
    .unwrap()
    .unwrap();
    assert_eq!(r.url, "https://cdn.video.example.com/v/1/index.m3u8");
    assert_eq!(r.headers["Referer"], "https://video.example.com/share/1");
    let none = block_on(resolver::resolve(
        &p,
        services(),
        "https://video.example.com/share/2",
    ))
    .unwrap();
    assert!(none.is_none());
}

#[test]
fn 橙色主题() {
    let t = block_on(theme::theme(&plugin(THEME, &[]), Services::offline())).unwrap();
    assert_eq!(t.colors["highlight"], "#ff9f0a");
    assert_eq!(t.colors.len(), 4);
    assert_eq!((t.glass.blur, t.glass.shader.as_deref()), (32.0, None));
}

#[test]
fn 浅色主题_按配置项选强调色与圆角() {
    let run = |config: &[(&str, &str)]| {
        block_on(theme::theme(&plugin(LIGHT, config), Services::offline())).unwrap()
    };
    let t = run(&[]);
    assert_eq!(t.appearance, Appearance::Light);
    assert_eq!(t.colors["highlight"], "#007aff");
    assert_eq!((t.shape.radius, t.shape.artwork_radius), (None, None));
    let t = run(&[("ACCENT", "orange"), ("ROUND", "true")]);
    assert_eq!(t.colors["highlight"], "#ff9500");
    assert_eq!(
        (t.shape.radius, t.shape.artwork_radius),
        (Some(18.0), Some(14.0))
    );
}

#[test]
fn 一体插件_同名函数各归各的扩展点() {
    let p = plugin(ALL_IN_ONE, &[("ACCENT", "pink")]);
    let services = || Services::offline();
    let m = PluginManifest::parse(ALL_IN_ONE).unwrap();
    assert_eq!(
        m.provides,
        [Capability::Catalog, Capability::Source, Capability::Theme]
    );
    let media = block_on(catalog::search(&p, services(), "示例", 1)).unwrap();
    assert_eq!(
        media.items.iter().map(|m| m.kind).collect::<Vec<_>>(),
        [MediaKind::Movie, MediaKind::Tv]
    );
    let items = block_on(source::search(&p, services(), "剧集", 1)).unwrap();
    assert_eq!(items.items.len(), 1);
    let d = block_on(source::detail(&p, services(), &items.items[0].id))
        .unwrap()
        .unwrap();
    assert_eq!(d.lines[0].episodes.len(), 2);
    assert!(d.lines[0].playable);
    let detail = block_on(catalog::detail(&p, services(), "m1"))
        .unwrap()
        .unwrap();
    assert_eq!(detail.sections[1].facts[0].value, "2024");
    let t = block_on(theme::theme(&p, services())).unwrap();
    assert_eq!(t.colors["highlight"], "#ff375f");
}

/// The files of the fake Quark cloud drive: (fid, name, is a folder, category, folder it is in). Category 1 is video.
const QUARK_FILES: &[(&str, &str, bool, u8, &str)] = &[
    ("d1", "影视", true, 0, "0"),
    ("d2", "请回答1988 (2015)", true, 0, "d1"),
    ("e2", "第02集.mkv", false, 1, "d2"),
    ("e1", "第01集.mkv", false, 1, "d2"),
    ("e10", "第10集.mkv", false, 1, "d2"),
    // External subtitles: same-name-prefix ones on this level, the ones in a Subs folder paired by episode number
    ("u1", "第01集.简体.srt", false, 4, "d2"),
    ("d10", "Subs", true, 0, "d2"),
    ("u2", "E02.eng.ass", false, 4, "d10"),
    // A season folder inside a series folder: in the library it is season 2 of that show
    ("d6", "Season 2", true, 0, "d2"),
    ("e20", "第01集.mkv", false, 1, "d6"),
    ("f1", "肖申克的救赎.1994.2160p.REMUX.mkv", false, 1, "d1"),
    ("t1", "肖申克的救赎 &amp; 说明.txt", false, 4, "d1"),
    // Episodes scattered in a folder several levels down
    ("d3", "剧集", true, 0, "0"),
    ("d4", "韩剧", true, 0, "d3"),
    ("k2", "机智的医生生活.S01E02.1080p.mkv", false, 1, "d4"),
    ("k1", "机智的医生生活.S01E01.1080p.mkv", false, 1, "d4"),
    ("m1", "WALL·E 2008.mkv", false, 1, "d4"),
    // A series folder filed by its initial, holding only season folders (with a year and a note, the second one even with a zero-width character at the end of its name) whose episodes have English names only
    ("d7", "H 好搭档", true, 0, "d4"),
    ("d8", "第1季（2024）", true, 0, "d7"),
    (
        "d9",
        "第2季（2026）【共16集 每周五更新】\u{feff}\u{feff}",
        true,
        0,
        "d7",
    ),
    ("g1", "Good.Partner.S01E01.2160p.mkv", false, 1, "d8"),
    ("g2", "Good.Partner.S01E02.2160p.mkv", false, 1, "d8"),
    ("g3", "Good.Partner.S02E01.mkv", false, 1, "d9"),
    // A Blu-ray folder: the name carries UHD / BluRay marks; the feature is the largest m2ts in STREAM (x2)
    ("d5", "阿凡达.2009.UHD.BluRay.2160p", true, 0, "d1"),
    ("b1", "BDMV", true, 0, "d5"),
    ("c1", "CERTIFICATE", true, 0, "d5"),
    ("s1", "STREAM", true, 0, "b1"),
    ("x1", "00001.m2ts", false, 1, "s1"),
    ("x2", "00800.m2ts", false, 1, "s1"),
];

/// The sizes of the fake Quark files: the disc's feature is the largest.
fn quark_size(fid: &str) -> u64 {
    match fid {
        "x2" => 30_000_000_000,
        "x1" => 2_000_000_000,
        _ => 1000,
    }
}

/// The fake Quark API: directory listings, full-drive search (by keyword in the name) and direct links (rotating __puus). A 401 without the login cookie.
#[derive(Default)]
struct Quark {
    /// The requests received: method and URL.
    calls: RefCell<Vec<(String, String)>>,
    /// The next this many cloud drive API requests return 502 (to test retries).
    flaky: std::cell::Cell<u32>,
    /// How many times the scan login was polled: still waiting the first time, confirmed afterwards.
    polls: std::cell::Cell<u32>,
    /// How many times e2's transcoding was asked about: still transcoding the first time.
    transcoding: std::cell::Cell<u32>,
}

impl Quark {
    fn files(filter: impl Fn(&(&str, &str, bool, u8, &str)) -> bool) -> String {
        let list: Vec<_> = QUARK_FILES
            .iter()
            .filter(|f| filter(f))
            .map(|(fid, name, dir, category, parent)| {
                serde_json::json!({ "fid": fid, "file_name": name, "dir": dir, "file": !dir, "category": category, "pdir_fid": parent, "size": quark_size(fid) })
            })
            .collect();
        let total = list.len();
        serde_json::json!({ "status": 200, "code": 0, "message": "ok", "data": { "list": list }, "metadata": { "_total": total } })
            .to_string()
    }
}

impl Fetcher for Quark {
    fn send(&self, request: Request) -> FetchFuture {
        use serde_json::json;
        self.calls
            .borrow_mut()
            .push((request.method.clone(), request.url.clone()));
        let header = |name: &str| {
            request
                .headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| v.clone())
                .unwrap_or_default()
        };
        let cookie = header("Cookie");
        let url = Url::parse(&request.url).unwrap();
        let query: BTreeMap<_, _> = url.query_pairs().into_owned().collect();
        let reply = |status: u16, headers: Vec<(String, String)>, body: String| -> FetchFuture {
            Box::pin(async move {
                Ok(Reply {
                    status,
                    headers,
                    body: body.into_bytes(),
                })
            })
        };
        // Scan login: fetch the token, poll the result, exchange the service_ticket for a cookie (302 then 200, each hop setting one cookie)
        match (url.host_str().unwrap(), url.path()) {
            ("uop.quark.cn", "/cas/ajax/getTokenForQrcodeLogin") => {
                assert_eq!(query["client_id"], "532");
                return reply(200, vec![], json!({ "status": 2000000, "message": "ok", "data": { "members": { "token": "tk" } } }).to_string());
            }
            ("uop.quark.cn", "/cas/ajax/getServiceTicketByQrcodeToken") => {
                let body = if query["token"] != "tk" {
                    json!({ "status": 50004002, "message": "token expired" })
                } else if self.polls.replace(self.polls.get() + 1) == 0 {
                    json!({ "status": 50004001, "message": "Query result is empty" })
                } else {
                    json!({ "status": 2000000, "message": "ok", "data": { "members": { "service_ticket": "st1" } } })
                };
                return reply(200, vec![], body.to_string());
            }
            ("pan.quark.cn", "/account/info") => {
                assert_eq!(
                    (query["st"].as_str(), query["lw"].as_str()),
                    ("st1", "scan")
                );
                let headers = vec![
                    (
                        "set-cookie".to_owned(),
                        "__pus=ok; Path=/; HttpOnly".to_owned(),
                    ),
                    ("location".to_owned(), "/account/done".to_owned()),
                ];
                return reply(302, headers, String::new());
            }
            ("pan.quark.cn", "/account/done") => {
                assert!(
                    cookie.contains("__pus=ok"),
                    "第二跳要带上第一跳设下的 Cookie"
                );
                return reply(
                    200,
                    vec![("set-cookie".to_owned(), "__puus=fresh; Path=/".to_owned())],
                    "{}".to_owned(),
                );
            }
            _ => {}
        }
        assert!(
            header("User-Agent").contains("quark-cloud-drive"),
            "要用夸克 PC 客户端的 UA"
        );
        assert_eq!(
            header("Origin"),
            "https://pan.quark.cn",
            "网盘接口要带 Origin"
        );
        assert_eq!(
            (query["pr"].as_str(), query["fr"].as_str()),
            ("ucpro", "pc")
        );
        if self.flaky.get() > 0 {
            self.flaky.set(self.flaky.get() - 1);
            return reply(502, vec![], "bad gateway".to_owned());
        }
        let (status, headers, body) = if !cookie.contains("__pus=ok") {
            (
                401,
                vec![],
                json!({ "status": 401, "code": 31001, "message": "require login" }).to_string(),
            )
        } else if url.path() == "/1/clouddrive/file/sort" {
            let parent = query["pdir_fid"].clone();
            (200, vec![], Self::files(|f| f.4 == parent))
        } else if url.path() == "/1/clouddrive/file/search" {
            let q = query["q"].clone();
            (200, vec![], Self::files(|f| f.1.contains(q.as_str())))
        } else if url.host_str() == Some("drive-pc.quark.cn")
            && url.path() == "/1/clouddrive/file/v2/play"
            && request.method == "POST"
        {
            // Cloud transcoding (the web player's API): e1 has SD, smooth and HD with Super HD needing membership (accessable is false);
            // e2 is still transcoding the first time (21002) and afterwards only has HD; e10 cannot be streamed (21112)
            let body: serde_json::Value =
                serde_json::from_slice(request.body.as_deref().unwrap_or_default()).unwrap();
            let fid = body["fid"].as_str().unwrap().to_owned();
            let error = |code: u32, message: &str| {
                (
                    400,
                    vec![],
                    json!({ "status": 400, "code": code, "message": message }).to_string(),
                )
            };
            let entry = |q: &str, accessable: bool| {
                let link = format!(
                    "https://video-play-h-sz.drive.quark.cn/qv/{fid}/{q}/media.m3u8?auth_key=1800000000-31759-10800-sig"
                );
                json!({ "resolution": q, "accessable": accessable, "trans_status": "success", "video_info": { "url": link, "resolution": q } })
            };
            match fid.as_str() {
                "e2" if self.transcoding.replace(self.transcoding.get() + 1) == 0 => {
                    error(21002, "video is transcoding")
                }
                "e10" => error(21112, "not support"),
                _ => {
                    let list: Vec<_> = if fid == "e2" {
                        vec![entry("high", true)]
                    } else {
                        vec![
                            entry("low", true),
                            entry("normal", true),
                            entry("high", true),
                            entry("super", false),
                        ]
                    };
                    (
                        200,
                        vec![],
                        json!({ "status": 200, "code": 0, "data": { "video_list": list } })
                            .to_string(),
                    )
                }
            }
        } else if url.path() == "/1/clouddrive/file/download" && request.method == "POST" {
            let body: serde_json::Value =
                serde_json::from_slice(request.body.as_deref().unwrap_or_default()).unwrap();
            // The direct links of several files can be fetched at once (subtitles fetched apart from videos)
            let data: Vec<_> = body["fids"]
                .as_array()
                .unwrap()
                .iter()
                .map(|fid| {
                    let fid = fid.as_str().unwrap();
                    json!({ "fid": fid, "download_url": format!("https://dl.pds.quark.cn/{fid}?Expires=1800000000&sign=1") })
                })
                .collect();
            (
                200,
                vec![(
                    "set-cookie".to_owned(),
                    "__puus=renewed; Path=/; HttpOnly".to_owned(),
                )],
                json!({ "status": 200, "code": 0, "data": data }).to_string(),
            )
        } else {
            (
                404,
                vec![],
                json!({ "status": 404, "code": 1, "message": "not found" }).to_string(),
            )
        };
        Box::pin(async move {
            Ok(Reply {
                status,
                headers,
                body: body.into_bytes(),
            })
        })
    }
}

#[test]
fn 夸克网盘_全盘搜索与播放源自己换地址() {
    let quark = Rc::new(Quark::default());
    let services = Services::with_fetcher(quark.clone());
    let cookie = "__pus=ok; __puus=old";
    let p = plugin(QUARK, &[("COOKIE", cookie)]);
    let titles = |keyword: &str| -> Vec<(String, Option<String>, String)> {
        block_on(source::search(&p, services.clone(), keyword, 1))
            .unwrap()
            .items
            .into_iter()
            .map(|i| (i.title, i.year, i.id))
            .collect()
    };

    // Plugin level: the cookie is tested; an invalid one is reported with its reason
    block_on(runtime::validate(
        &p,
        runtime::Scope::Plugin,
        services.clone(),
    ))
    .unwrap();
    let bad = plugin(QUARK, &[("COOKIE", "__pus=expired")]);
    let e = block_on(runtime::validate(
        &bad,
        runtime::Scope::Plugin,
        Services::with_fetcher(quark.clone()),
    ))
    .unwrap_err();
    assert!(e.to_string().contains("Cookie 已失效"), "{e}");

    // A movie: the title loses the year and quality tags; note files do not count; the id records the directory it is in and its identity within it
    assert_eq!(
        titles("肖申克的救赎"),
        [(
            "肖申克的救赎".to_owned(),
            Some("1994".to_owned()),
            "w/d1/m:肖申克的救赎:1994/".to_owned()
        )]
    );
    // A series: the folder whose name matches; the 1988 of "请回答1988" is part of the title and the 2015 in brackets is the year; search results come from the cache
    let before = quark.calls.borrow().len();
    assert_eq!(
        titles("请回答"),
        titles("请回答"),
        "同样的关键词第二次应来自缓存"
    );
    // One full-drive search plus one listing of the matching folder (classifying the shows and season folders inside); the second time everything comes from the cache
    assert_eq!(quark.calls.borrow().len(), before + 2);
    let show = &titles("请回答")[0];
    assert_eq!(
        (show.0.as_str(), show.1.as_deref()),
        ("请回答1988", Some("2015"))
    );
    // A season folder inside a series folder is a work too
    assert_eq!(titles("请回答")[1].0, "请回答1988 第2季");
    // Episodes scattered several levels down: grouped into one show by their folder (their names carry S01, so the title gains the season); "WALL·E 2008" is not taken for an episode
    let doctor = titles("机智的医生生活");
    assert_eq!(doctor.len(), 1);
    assert_eq!(doctor[0].0, "机智的医生生活 第1季");
    assert_eq!(doctor[0].2, "w/d4/t:机智的医生生活:1/");
    assert_eq!(titles("WALL")[0].0, "WALL·E");

    // A series detail: one video per episode ordered by number (episode 2 before episode 10) named "第N集"; the episodes are the plugin's own playback URLs, not directly playable, with 4 connections
    let detail = block_on(source::detail(&p, services.clone(), &show.2))
        .unwrap()
        .unwrap();
    let episodes: Vec<_> = detail.lines[0]
        .episodes
        .iter()
        .map(|e| (e.name.as_str(), e.url.as_str()))
        .collect();
    assert_eq!(
        episodes,
        [
            ("第1集", "fid:e1"),
            ("第2集", "fid:e2"),
            ("第10集", "fid:e10")
        ]
    );
    let first = &detail.lines[0].episodes[0];
    assert_eq!(
        (
            first.playable,
            first.resolve,
            first.connections,
            first.key.as_deref()
        ),
        (false, true, 4, None)
    );
    // A playback source only: it no longer borrows the web resolver
    assert!(
        !PluginManifest::parse(QUARK)
            .unwrap()
            .provides(Capability::Resolver)
    );
    let doctor = block_on(source::detail(&p, services.clone(), &doctor[0].2))
        .unwrap()
        .unwrap();
    let names: Vec<_> = doctor.lines[0]
        .episodes
        .iter()
        .map(|e| e.name.as_str())
        .collect();
    // Movies in the same folder do not leak in
    assert_eq!(names, ["第1集", "第2集"]);

    // A Blu-ray folder: one whose name carries a disc mark is a movie; the feature is the largest m2ts in BDMV/STREAM, handed to the player (which recognizes M2TS itself)
    let disc = block_on(source::search(&p, services.clone(), "阿凡达", 1)).unwrap();
    assert_eq!(disc.items.len(), 1);
    assert_eq!(
        (disc.items[0].kind, disc.items[0].remarks.as_deref()),
        (Some(crate::domain::SourceKind::Movie), Some("原盘"))
    );
    let disc = block_on(source::detail(&p, services.clone(), &disc.items[0].id))
        .unwrap()
        .unwrap();
    let main: Vec<_> = disc.lines[0]
        .episodes
        .iter()
        .map(|e| (e.name.as_str(), e.url.as_str()))
        .collect();
    assert_eq!(main, [("正片", "fid:x2")]);

    // The playback source resolving its own URL: a signed direct link carrying the rotated cookie, the PC client UA and the Referer, with 4 connections
    let r = block_on(source::resolve(&p, services.clone(), &first.url))
        .unwrap()
        .unwrap();
    assert_eq!(
        r.url,
        "https://dl.pds.quark.cn/e1?Expires=1800000000&sign=1"
    );
    // The direct link's Expires (seconds) is handed to the host and becomes milliseconds
    assert_eq!(
        (r.connections, r.expires_at),
        (Some(4), Some(1_800_000_000_000.0))
    );
    assert_eq!(r.headers["Referer"], "https://pan.quark.cn/");
    assert!(r.headers["User-Agent"].contains("quark-cloud-drive"));
    assert_eq!(r.headers["Cookie"], "__pus=ok; __puus=renewed");
    // External subtitles: `detail` records the paired subtitles and `resolve` turns them into direct links too (their URLs have no extension, so the host's recognized format is used)
    let subtitle = |r: &crate::domain::Resolved| -> Vec<(String, Option<String>, Option<String>)> {
        r.subtitles
            .iter()
            .map(|s| (s.url.clone(), s.name.clone(), s.language.clone()))
            .collect()
    };
    assert_eq!(
        subtitle(&r),
        [(
            "https://dl.pds.quark.cn/u1?Expires=1800000000&sign=1".to_owned(),
            Some("简体中文".to_owned()),
            Some("zh-Hans".to_owned())
        )]
    );
    assert_eq!(serde_json::to_value(r.subtitles[0].format).unwrap(), "srt");
    // "E02.eng.ass" in the Subs folder is paired with episode 2; the transcoded lines carry the subtitles too
    let r2 = block_on(source::resolve(&p, services.clone(), "fid:e2"))
        .unwrap()
        .unwrap();
    assert_eq!(
        (
            r2.subtitles.len(),
            serde_json::to_value(r2.subtitles[0].format).unwrap(),
            r2.subtitles[0].language.as_deref()
        ),
        (1, serde_json::json!("ass"), Some("en"))
    );
    let high = block_on(source::resolve(&p, services.clone(), "play:high:e1"))
        .unwrap()
        .unwrap();
    assert_eq!(subtitle(&high), subtitle(&r));
    // Without paired subtitles or without a cache entry: no subtitles and playback goes on as usual
    let r10 = block_on(source::resolve(&p, services.clone(), "fid:e10"))
        .unwrap()
        .unwrap();
    assert!(r10.subtitles.is_empty());
    // A URL that is not its own is not resolved
    assert!(
        block_on(source::resolve(
            &p,
            services.clone(),
            "https://drive.quark.cn/other"
        ))
        .unwrap()
        .is_none()
    );

    // Quality: the original comes first, then Super HD, HD and SD, the episodes matching one to one (each with its own URL, so the download cache is split by quality)
    let lines: Vec<_> = detail.lines.iter().map(|l| l.name.as_str()).collect();
    assert_eq!(lines, ["原画", "超清", "高清", "标清"]);
    let high = &detail.lines[2].episodes[0];
    assert_eq!(
        (
            high.name.as_str(),
            high.url.as_str(),
            high.resolve,
            high.connections
        ),
        ("第1集", "play:high:e1", true, 1)
    );
    // The wanted level exists: use it (drive-pc's web player API); the m3u8 needs the login cookie and its expiry comes from auth_key
    let r = block_on(source::resolve(&p, services.clone(), "play:normal:e1"))
        .unwrap()
        .unwrap();
    assert_eq!(
        r.url,
        "https://video-play-h-sz.drive.quark.cn/qv/e1/normal/media.m3u8?auth_key=1800000000-31759-10800-sig"
    );
    assert_eq!(r.expires_at, Some(1_800_000_000_000.0));
    assert!(r.headers["Cookie"].starts_with("__pus=ok"));
    assert_eq!(r.headers["Referer"], "https://pan.quark.cn/");
    // Super HD needs membership (accessable is false): fall back to HD
    let r = block_on(source::resolve(&p, services.clone(), "play:super:e1"))
        .unwrap()
        .unwrap();
    assert!(r.url.contains("/high/"), "{}", r.url);
    // Still transcoding: ask again after a while and get it (HD only, so asking for SD gives HD as well)
    let r = block_on(source::resolve(&p, services.clone(), "play:normal:e2"))
        .unwrap()
        .unwrap();
    assert!(r.url.contains("/e2/high/"), "{}", r.url);
    assert_eq!(quark.transcoding.get(), 2);
    // One Quark cannot stream: the reason is reported and the original is asked for
    let e = block_on(source::resolve(&p, services.clone(), "play:high:e10")).unwrap_err();
    assert!(e.to_string().contains("请用原画"), "{e}");
    // A disc only has its original line (Quark does not transcode m2ts discs)
    assert_eq!(disc.lines.len(), 1);
}

#[test]
fn 夸克网盘_剧集文件夹里只有季文件夹时按季展开() {
    let quark = Rc::new(Quark::default());
    let p = plugin(QUARK, &[("COOKIE", "__pus=ok")]);
    let services = Services::with_fetcher(quark.clone());
    // Searching "好搭档": the alphabetical prefix is dropped; season folders with a year and a note are recognized too; each season is a work, its year taken from the folder
    let found = block_on(source::search(&p, services.clone(), "好搭档", 1)).unwrap();
    let items: Vec<_> = found
        .items
        .iter()
        .map(|i| (i.title.as_str(), i.year.as_deref(), i.kind))
        .collect();
    use crate::domain::SourceKind::Tv;
    assert_eq!(
        items,
        [
            ("好搭档 第1季", Some("2024"), Some(Tv)),
            ("好搭档 第2季", Some("2026"), Some(Tv))
        ]
    );
    // The detail of each season lists that season's episodes
    let season = block_on(source::detail(&p, services.clone(), &found.items[0].id))
        .unwrap()
        .unwrap();
    assert_eq!(
        (season.item.title.as_str(), season.item.year.as_deref()),
        ("好搭档 第1季", Some("2024"))
    );
    let names: Vec<_> = season.lines[0]
        .episodes
        .iter()
        .map(|e| e.name.as_str())
        .collect();
    assert_eq!(names, ["第1集", "第2集"]);
    // The episodes have English names: the English title becomes an alias (and is searched with when scraping)
    assert_eq!(season.item.aliases, ["Good Partner"]);
    // Listing this series folder in the library: the two season folders are one season each
    let page = block_on(source::browse(&p, services.clone(), "d/d7/H 好搭档"))
        .unwrap()
        .unwrap();
    assert!(page.folders.is_empty());
    let titles: Vec<_> = page
        .items
        .iter()
        .map(|i| (i.title.as_str(), i.year.as_deref()))
        .collect();
    assert_eq!(
        titles,
        [
            ("好搭档 第1季", Some("2024")),
            ("好搭档 第2季", Some("2026"))
        ]
    );
}

#[test]
fn 夸克网盘_片库按层列目录_认出电影剧集原盘与季() {
    let quark = Rc::new(Quark::default());
    let p = plugin(QUARK, &[("COOKIE", "__pus=ok")]);
    let services = Services::with_fetcher(quark.clone());
    let browse = |path: &str| {
        block_on(source::browse(&p, services.clone(), path))
            .unwrap()
            .unwrap()
    };
    let items = |page: &crate::domain::BrowsePage| -> Vec<(
        String,
        Option<String>,
        Option<crate::domain::SourceKind>,
        String,
    )> {
        page.items
            .iter()
            .map(|i| (i.title.clone(), i.year.clone(), i.kind, i.id.clone()))
            .collect()
    };
    use crate::domain::SourceKind::{Movie, Tv};

    // The root: folders only
    let root = browse("");
    assert!(root.items.is_empty());
    let names: Vec<_> = root
        .folders
        .iter()
        .map(|f| (f.name.as_str(), f.path.as_str()))
        .collect();
    assert_eq!(names, [("影视", "d/d1/影视"), ("剧集", "d/d3/剧集")]);

    // Movies and shows: a video file is a movie and folders are descended into (a series or disc folder is only recognized once it is listed)
    let movies = browse("d/d1/影视");
    assert_eq!(
        items(&movies),
        [(
            "肖申克的救赎".to_owned(),
            Some("1994".to_owned()),
            Some(Movie),
            "w/d1/m:肖申克的救赎:1994/影视".to_owned()
        )]
    );
    assert_eq!(movies.folders.len(), 2);

    // A series folder: it is a show itself; a season folder is one season of it and is not descended into
    let show = browse("d/d2/请回答1988 (2015)");
    assert!(show.folders.is_empty());
    assert_eq!(
        items(&show),
        [
            (
                "请回答1988".to_owned(),
                Some("2015".to_owned()),
                Some(Tv),
                "w/d2/t:请回答1988:0/请回答1988 (2015)".to_owned()
            ),
            (
                "请回答1988 第2季".to_owned(),
                Some("2015".to_owned()),
                Some(Tv),
                "w/d6//请回答1988 第2季 (2015)".to_owned()
            ),
        ]
    );
    // The season's id handed back to `detail` lists its episodes
    let season = block_on(source::detail(&p, services.clone(), &show.items[1].id))
        .unwrap()
        .unwrap();
    assert_eq!(season.lines[0].episodes.len(), 1);

    // Scattered episodes are grouped into one show by the title before the episode number; "WALL·E 2008" is a movie; "H 好搭档" is descended into
    let mixed = browse("d/d4/韩剧");
    assert_eq!(
        items(&mixed),
        [
            (
                "WALL·E".to_owned(),
                Some("2008".to_owned()),
                Some(Movie),
                "w/d4/m:walle:2008/韩剧".to_owned()
            ),
            (
                "机智的医生生活 第1季".to_owned(),
                None,
                Some(Tv),
                "w/d4/t:机智的医生生活:1/韩剧".to_owned()
            ),
        ]
    );
    assert_eq!(mixed.folders.len(), 1);

    // A Blu-ray folder: it is a movie itself and the feature in its detail is the largest m2ts
    let disc = browse("d/d5/阿凡达.2009.UHD.BluRay.2160p");
    assert!(disc.folders.is_empty());
    assert_eq!(disc.items[0].kind, Some(Movie));
    assert_eq!(disc.items[0].remarks.as_deref(), Some("原盘"));
    let detail = block_on(source::detail(&p, services.clone(), &disc.items[0].id))
        .unwrap()
        .unwrap();
    assert_eq!(detail.lines[0].episodes[0].url, "fid:x2");

    // A path that is not a folder: null (the host takes it as an empty level)
    let gone = block_on(source::browse(&p, services.clone(), "f/f1/x.mkv"))
        .unwrap()
        .unwrap();
    assert_eq!(gone, crate::domain::BrowsePage::default());
}

#[test]
fn 没有导出_browse_的播放源不进片库() {
    let p = plugin(
        "// ==NTVPlugin==\n// @id plain\n// @name 资源站\n// @version 1\n// @api 2\n// @provides source\n// ==/NTVPlugin==\nexport const source = { search() { return { items: [], hasMore: false }; }, detail() { return null; } };",
        &[],
    );
    assert!(
        block_on(source::browse(
            &p,
            Services::with_fetcher(Rc::new(Quark::default())),
            ""
        ))
        .unwrap()
        .is_none()
    );
}

#[test]
fn 夸克网盘_接口出错重试() {
    let quark = Rc::new(Quark::default());
    quark.flaky.set(2);
    let p = plugin(QUARK, &[("COOKIE", "__pus=ok")]);
    // 502 twice, then it succeeds
    block_on(runtime::validate(
        &p,
        runtime::Scope::Plugin,
        Services::with_fetcher(quark.clone()),
    ))
    .unwrap();
    assert_eq!(quark.calls.borrow().len(), 3);
    // 502 all the way: an error after 3 attempts
    quark.flaky.set(10);
    let e = block_on(runtime::validate(
        &p,
        runtime::Scope::Plugin,
        Services::with_fetcher(quark.clone()),
    ))
    .unwrap_err();
    assert!(e.to_string().contains("502"), "{e}");
}

#[test]
fn 夸克网盘_扫码登录() {
    use crate::{application::login, domain::LoginStatus};
    let quark = Rc::new(Quark::default());
    let services = || Services::with_fetcher(quark.clone());
    // Scanning works without a filled-in cookie
    let p = plugin(QUARK, &[]);
    let spec = PluginManifest::parse(QUARK).unwrap().login.unwrap();
    // One account per plugin: the credential is a plugin-level config item, scanned in on the plugin page
    assert_eq!(
        (spec.field.as_str(), spec.level),
        ("COOKIE", crate::domain::ConfigLevel::Plugin)
    );
    let start = block_on(login::start(&p, services())).unwrap();
    assert!(
        start
            .qrcode
            .starts_with("https://su.quark.cn/4_eMHBJ?token=tk&client_id=532&ssb=weblogin"),
        "{}",
        start.qrcode
    );
    // Still waiting the first time, confirmed the second: the cookies of both hops are merged into COOKIE
    let waiting = block_on(login::poll(&p, services(), &start.session)).unwrap();
    assert_eq!(waiting.status, LoginStatus::Waiting);
    let done = block_on(login::poll(&p, services(), &start.session)).unwrap();
    assert_eq!(done.status, LoginStatus::Done);
    assert_eq!(done.values["COOKIE"], "__pus=ok; __puus=fresh");
    // The QR code expired
    let expired = block_on(login::poll(&p, services(), "rid other")).unwrap();
    assert_eq!(expired.status, LoginStatus::Expired);
    // Polling reuses the request_id from the start
    let calls = quark.calls.borrow();
    let rid = |u: &str| {
        Url::parse(u)
            .unwrap()
            .query_pairs()
            .find(|(k, _)| k == "request_id")
            .map(|(_, v)| v.into_owned())
    };
    assert_eq!(rid(&calls[0].1), rid(&calls[1].1));
}
