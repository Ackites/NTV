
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
        (QUARK, Capability::Resolver),
    ];
    for (source, capability) in cases {
        let m = PluginManifest::parse(source).unwrap_or_else(|e| panic!("{e}"));
        assert!(m.provides(capability), "{}", m.id);
    }
    let m = PluginManifest::parse(WEBDAV).unwrap();
    let fields: Vec<_> = m.fields.iter().map(|f| f.name.as_str()).collect();
    assert_eq!(fields, ["url", "username", "password"]);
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
    let responses: String = entries
        .iter()
        .map(|(href, dir)| {
            let kind = if *dir { "<d:collection/>" } else { "" };
            format!("<d:response><d:href>{href}</d:href><d:propstat><d:prop><d:resourcetype>{kind}</d:resourcetype></d:prop></d:propstat></d:response>")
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
            ])
        } else if path == href("请回答1988/") {
            multistatus(&[
                (href("请回答1988/"), true),
                (href("请回答1988/第02集.mp4"), false),
                (href("请回答1988/第01集.mp4"), false),
                (href("请回答1988/说明.txt"), false),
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
    assert_eq!(*dav.propfinds.borrow(), before, "根目录列表应来自缓存");
    assert_eq!(show.items[0].remarks.as_deref(), Some("文件夹"));

    let detail = block_on(source::detail(&p, services.clone(), &show.items[0].id))
        .unwrap()
        .unwrap();
    let episodes: Vec<_> = detail.lines[0]
        .episodes
        .iter()
        .map(|e| e.name.as_str())
        .collect();
    assert_eq!(episodes, ["第01集", "第02集"]);
    let first = &detail.lines[0].episodes[0];
    assert!(first.playable);
    assert_eq!(first.headers["Authorization"], "Basic dTpw");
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

#[derive(Default)]
struct Quark {
    /// The requests received: method and URL.
    calls: RefCell<Vec<(String, String)>>,
}

impl Quark {
    fn sort(files: serde_json::Value) -> String {
        let total = files.as_array().map_or(0, Vec::len);
        serde_json::json!({ "status": 200, "code": 0, "message": "ok", "data": { "list": files }, "metadata": { "_total": total } })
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
        assert!(
            header("User-Agent").contains("quark-cloud-drive"),
            "要用夸克 PC 客户端的 UA"
        );
        let url = Url::parse(&request.url).unwrap();
        let query: BTreeMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(
            (query["pr"].as_str(), query["fr"].as_str()),
            ("ucpro", "pc")
        );
        let (status, headers, body) = if !cookie.contains("__pus=ok") {
            (
                401,
                vec![],
                json!({ "status": 401, "code": 31001, "message": "require login" }).to_string(),
            )
        } else if url.path() == "/1/clouddrive/file/sort" {
            let files = match query["pdir_fid"].as_str() {
                "0" => {
                    json!([{ "fid": "d1", "file_name": "影视", "file": false, "dir": true, "category": 0 }])
                }
                "d1" => json!([
                    { "fid": "d2", "file_name": "请回答1988 (2015)", "file": false, "dir": true, "category": 0 },
                    { "fid": "f1", "file_name": "肖申克的救赎.1994.2160p.REMUX.mkv", "file": true, "dir": false, "category": 1 },
                    { "fid": "t1", "file_name": "说明 &amp; 目录.txt", "file": true, "dir": false, "category": 4 },
                ]),
                "d2" => json!([
                    { "fid": "e2", "file_name": "第02集.mkv", "file": true, "dir": false, "category": 1 },
                    { "fid": "e1", "file_name": "第01集.mkv", "file": true, "dir": false, "category": 1 },
                ]),
                _ => json!([]),
            };
            (200, vec![], Self::sort(files))
        } else if url.path() == "/1/clouddrive/file/download" && request.method == "POST" {
            let body: serde_json::Value =
                serde_json::from_slice(request.body.as_deref().unwrap_or_default()).unwrap();
            let fid = body["fids"][0].as_str().unwrap().to_owned();
            (
                200,
                vec![("set-cookie".to_owned(), "__puus=renewed; Path=/; HttpOnly".to_owned())],
                json!({ "status": 200, "code": 0, "data": [{ "fid": fid, "download_url": format!("https://dl.pds.quark.cn/{fid}?sign=1") }] })
                    .to_string(),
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
fn 夸克网盘_播放源与地址解析() {
    let quark = Rc::new(Quark::default());
    let services = Services::with_fetcher(quark.clone());
    let cookie = "__pus=ok; __puus=old";
    let p = plugin(QUARK, &[("COOKIE", cookie), ("folder", " 影视/ ")]);

    block_on(runtime::validate(
        &p,
        runtime::Scope::Plugin,
        services.clone(),
    ))
    .unwrap();
    let config = block_on(source::validate(&p, services.clone()))
        .unwrap()
        .unwrap();
    assert_eq!(config["folder"], "/影视");
    let missing = plugin(QUARK, &[("COOKIE", cookie), ("folder", "/没有")]);
    let e = block_on(source::validate(&missing, services.clone())).unwrap_err();
    assert!(e.to_string().contains("没有目录"), "{e}");
    let bad = plugin(QUARK, &[("COOKIE", "__pus=expired")]);
    let e = block_on(runtime::validate(
        &bad,
        runtime::Scope::Plugin,
        Services::with_fetcher(quark.clone()),
    ))
    .unwrap_err();
    assert!(e.to_string().contains("Cookie 已失效"), "{e}");

    let movie = block_on(source::search(&p, services.clone(), "肖申克的救赎", 1)).unwrap();
    assert_eq!(movie.items.len(), 1);
    assert_eq!(
        (
            movie.items[0].title.as_str(),
            movie.items[0].year.as_deref()
        ),
        ("肖申克的救赎", Some("1994"))
    );
    assert!(
        block_on(source::search(&p, services.clone(), "说明", 1))
            .unwrap()
            .items
            .is_empty()
    );
    let before = quark.calls.borrow().len();
    let show = block_on(source::search(&p, services.clone(), "请回答", 1)).unwrap();
    assert_eq!(quark.calls.borrow().len(), before, "目录列表应来自缓存");
    assert_eq!(show.items[0].title, "请回答1988");

    let detail = block_on(source::detail(&p, services.clone(), &show.items[0].id))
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
            ("第01集", "https://drive.quark.cn/ntv/play?fid=e1"),
            ("第02集", "https://drive.quark.cn/ntv/play?fid=e2")
        ]
    );
    let first = &detail.lines[0].episodes[0];
    assert_eq!(
        (first.playable, first.connections, first.key.as_deref()),
        (false, 4, None)
    );
    let m = PluginManifest::parse(QUARK).unwrap();
    assert!(crate::infrastructure::script::allowed_url(&first.url, &m.matches).is_some());

    let r = block_on(resolver::resolve(&p, services.clone(), &first.url))
        .unwrap()
        .unwrap();
    assert_eq!(r.url, "https://dl.pds.quark.cn/e1?sign=1");
    assert_eq!(r.connections, Some(4));
    assert_eq!(r.headers["Referer"], "https://pan.quark.cn/");
    assert!(r.headers["User-Agent"].contains("quark-cloud-drive"));
    assert_eq!(r.headers["Cookie"], "__pus=ok; __puus=renewed");
    block_on(resolver::resolve(&p, services.clone(), &first.url)).unwrap();
    assert!(
        block_on(resolver::resolve(
            &p,
            services.clone(),
            "https://drive.quark.cn/other"
        ))
        .unwrap()
        .is_none()
    );
}
