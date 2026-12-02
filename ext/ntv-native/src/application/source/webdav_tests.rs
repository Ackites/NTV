//! The built-in WebDAV plugin (plugins/webdav.js) really runs against a fake WebDAV server: testing the connection and its failure reasons, finding videos (a few levels down),
//! details (auth headers, the connection count, external subtitles, a disc's feature), listing the library level by level, cached listings and public directories carrying no auth.

use std::{cell::RefCell, collections::BTreeMap, rc::Rc};

use url::Url;

use super::{browse, detail, search, validate};
use crate::{
    application::{builtins, runtime::PluginRef},
    domain::SourceKind,
    infrastructure::{
        http::{Reply, Request},
        script::{FetchFuture, Fetcher, Services, block_on},
    },
};

const ROOT: &str = "https://dav.example.com/dav/影视/";

/// How the server authenticates.
#[derive(Default, Clone, Copy, PartialEq)]
enum Auth {
    /// Basic, with the account u / p.
    #[default]
    Basic,
    /// Digest only.
    Digest,
    /// No login.
    Public,
}

/// The fake WebDAV: the root holds category folders (movies, series) and one loose movie; it records the PROPFIND count and the auth headers received.
#[derive(Default)]
struct Dav {
    auth: Auth,
    propfinds: RefCell<usize>,
    authorizations: RefCell<Vec<Option<String>>>,
}

/// A path inside the share → an encoded href (as a real server does it).
fn href(path: &str) -> String {
    Url::parse(ROOT)
        .unwrap()
        .join(path)
        .unwrap()
        .path()
        .to_owned()
}

/// A 207 listing: (href, is a directory, size).
fn multistatus(entries: &[(String, bool, u64)]) -> String {
    let responses: String = entries
        .iter()
        .map(|(href, dir, size)| {
            let kind = if *dir { "<d:collection/>" } else { "" };
            format!("<d:response><d:href>{href}</d:href><d:propstat><d:prop><d:resourcetype>{kind}</d:resourcetype><d:getcontentlength>{size}</d:getcontentlength></d:prop></d:propstat></d:response>")
        })
        .collect();
    format!(r#"<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">{responses}</d:multistatus>"#)
}

/// A directory on the server (a path relative to ROOT).
const FOLDERS: &[&str] = &[
    "",
    "电影/",
    "电影/阿凡达 BluRay/",
    "电影/阿凡达 BluRay/BDMV/",
    "电影/阿凡达 BluRay/BDMV/STREAM/",
    "剧集/",
    "剧集/请回答1988/",
    "剧集/请回答1988/字幕/",
];

fn listing(path: &str) -> Option<String> {
    let d = |p: &str| (href(p), true, 0);
    let f = |p: &str, size: u64| (href(p), false, size);
    let entries = match path {
        // The directory's own href is unencoded (some servers do that) while the rest is encoded: it recognizes itself by the decoded path
        "" => vec![
            ("/dav/影视/".to_owned(), true, 0),
            f("肖申克的救赎 (1994).mkv", 8 << 30),
            d("电影/"),
            d("剧集/"),
        ],
        "电影/" => vec![d("电影/"), d("电影/阿凡达 BluRay/")],
        "电影/阿凡达 BluRay/" => vec![
            d("电影/阿凡达 BluRay/"),
            d("电影/阿凡达 BluRay/BDMV/"),
            d("电影/阿凡达 BluRay/CERTIFICATE/"),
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
        "剧集/" => vec![d("剧集/"), d("剧集/请回答1988/")],
        "剧集/请回答1988/" => vec![
            d("剧集/请回答1988/"),
            f("剧集/请回答1988/第02集.mp4", 1 << 30),
            f("剧集/请回答1988/第01集.mp4", 1 << 30),
            f("剧集/请回答1988/第01集.chs.srt", 10),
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
        let authorization = request
            .headers
            .iter()
            .find(|(k, _)| k == "Authorization")
            .map(|(_, v)| v.clone());
        self.authorizations.borrow_mut().push(authorization.clone());
        // Basic dTpw = "u:p"
        let authorized = match self.auth {
            Auth::Basic => authorization.as_deref() == Some("Basic dTpw"),
            Auth::Digest => false,
            Auth::Public => true,
        };
        let path = Url::parse(&request.url).unwrap().path().to_owned();
        let body = FOLDERS
            .iter()
            .find(|f| href(f) == path)
            .and_then(|f| listing(f));
        let (status, headers, body) = match (authorized, body) {
            (false, _) => {
                let challenge = if self.auth == Auth::Digest {
                    "Digest realm=\"dav\", qop=\"auth\""
                } else {
                    "Basic realm=\"dav\""
                };
                (
                    401,
                    vec![("www-authenticate".to_owned(), challenge.to_owned())],
                    String::new(),
                )
            }
            (true, None) => (404, vec![], String::new()),
            (true, Some(body)) => (207, vec![], body),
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

fn plugin(config: &[(&str, &str)]) -> PluginRef {
    PluginRef {
        source: builtins::script("webdav").to_owned(),
        config: config
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect::<BTreeMap<_, _>>(),
        cancel: None,
        language: None,
    }
}

fn account() -> PluginRef {
    plugin(&[("url", ROOT), ("username", "u"), ("password", "p")])
}

#[test]
fn validate_normalizes_url_and_explains_failures() {
    let dav = Rc::new(Dav::default());
    let services = || Services::with_fetcher(dav.clone());
    let p = plugin(&[
        ("url", "https://dav.example.com/dav/影视"),
        ("username", "u"),
        ("password", "p"),
    ]);
    let config = block_on(validate(&p, services())).unwrap().unwrap();
    assert_eq!(config["url"], ROOT);
    let fails = |config: &[(&str, &str)]| {
        block_on(validate(&plugin(config), services()))
            .unwrap_err()
            .to_string()
    };
    assert!(
        fails(&[("url", ROOT), ("username", "u"), ("password", "x")]).contains("用户名或密码不对")
    );
    assert!(fails(&[("url", ROOT)]).contains("要登录"));
    assert!(
        fails(&[
            ("url", "https://dav.example.com/dav/影视/没有/"),
            ("username", "u"),
            ("password", "p")
        ])
        .contains("找不到这个目录")
    );
    assert!(fails(&[("url", "dav.example.com/dav/")]).contains("http://"));
    // A Digest-only server: say so instead of "wrong password"
    let digest = Rc::new(Dav {
        auth: Auth::Digest,
        ..Dav::default()
    });
    let e = block_on(validate(&account(), Services::with_fetcher(digest))).unwrap_err();
    assert!(e.to_string().contains("Digest"), "{e}");
}

#[test]
fn search_descends_and_expands_matching_folders() {
    let dav = Rc::new(Dav::default());
    let services = Services::with_fetcher(dav.clone());
    let p = account();
    let find = |keyword: &str| {
        block_on(search(&p, services.clone(), keyword, 1))
            .unwrap()
            .items
    };

    // The loose movie in the root
    let movie = find("肖申克的救赎");
    assert_eq!(movie.len(), 1);
    assert_eq!(
        (movie[0].title.as_str(), movie[0].year.as_deref()),
        ("肖申克的救赎", Some("1994"))
    );
    // A series folder inside a category folder: root → 剧集 → 请回答1988 (expanded and classified)
    let show = find("请回答");
    assert_eq!(show.len(), 1);
    assert_eq!(
        (
            show[0].title.as_str(),
            show[0].kind,
            show[0].remarks.as_deref()
        ),
        ("请回答1988", Some(SourceKind::Tv), Some("2 集"))
    );
    // The disc folder is under "电影"
    let disc = find("阿凡达");
    assert_eq!(disc[0].remarks.as_deref(), Some("原盘"));
    // Listings come from the cache: searching again sends no request
    let before = *dav.propfinds.borrow();
    find("请回答");
    assert_eq!(*dav.propfinds.borrow(), before);
    // Finding nothing is not an error
    assert!(find("不存在的片").is_empty());
}

#[test]
fn detail_headers_connections_subtitles_and_disc() {
    let dav = Rc::new(Dav::default());
    let services = Services::with_fetcher(dav.clone());
    let p = account();
    let show = block_on(search(&p, services.clone(), "请回答", 1))
        .unwrap()
        .items;
    let d = block_on(detail(&p, services.clone(), &show[0].id))
        .unwrap()
        .unwrap();
    let names: Vec<_> = d.lines[0]
        .episodes
        .iter()
        .map(|e| e.name.as_str())
        .collect();
    assert_eq!(names, ["第1集", "第2集"]);
    let first = &d.lines[0].episodes[0];
    assert!(first.playable);
    assert_eq!(first.headers["Authorization"], "Basic dTpw");
    // An unset connection count means the first choice: 1
    assert_eq!(first.connections, 1);
    // External subtitles: same-name-prefix ones on this level and the ones in a subtitle folder paired by episode number; a subtitle URL is fetched with the episode's auth headers
    let subtitles: Vec<_> = d.lines[0]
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
        d.lines[0].episodes[1].subtitles[0]
            .url
            .contains("/%E5%AD%97%E5%B9%95/")
    );

    // With 4 connections chosen: every episode has 4
    let four = plugin(&[
        ("url", ROOT),
        ("username", "u"),
        ("password", "p"),
        ("connections", "4"),
    ]);
    let d = block_on(detail(&four, services.clone(), &show[0].id))
        .unwrap()
        .unwrap();
    assert!(d.lines[0].episodes.iter().all(|e| e.connections == 4));

    // A disc: the feature is the largest m2ts in BDMV/STREAM
    let disc = block_on(search(&p, services.clone(), "阿凡达", 1))
        .unwrap()
        .items;
    let disc = block_on(detail(&p, services.clone(), &disc[0].id))
        .unwrap()
        .unwrap();
    let main = &disc.lines[0].episodes;
    assert_eq!((main.len(), main[0].name.as_str()), (1, "正片"));
    assert!(
        main[0].url.ends_with("/STREAM/00800.m2ts"),
        "{}",
        main[0].url
    );
}

#[test]
fn library_lists_layers_with_show_and_disc_folders_as_works() {
    let dav = Rc::new(Dav::default());
    let services = Services::with_fetcher(dav.clone());
    let p = account();
    let layer = |path: &str| {
        block_on(browse(&p, services.clone(), path))
            .unwrap()
            .unwrap()
    };
    let root = layer("");
    assert_eq!(root.items.len(), 1);
    let folders: Vec<_> = root.folders.iter().map(|f| f.name.as_str()).collect();
    assert_eq!(folders, ["电影", "剧集"]);
    let shows = layer(&root.folders[1].path);
    let show = layer(&shows.folders[0].path);
    // A subtitle folder is not descended into
    assert!(show.folders.is_empty());
    assert_eq!(
        (show.items[0].title.as_str(), show.items[0].kind),
        ("请回答1988", Some(SourceKind::Tv))
    );
    let d = block_on(detail(&p, services.clone(), &show.items[0].id))
        .unwrap()
        .unwrap();
    assert_eq!(d.lines[0].episodes.len(), 2);
    let movies = layer(&root.folders[0].path);
    let disc = layer(&movies.folders[0].path);
    assert_eq!(disc.items[0].remarks.as_deref(), Some("原盘"));
    let before = *dav.propfinds.borrow();
    layer("");
    assert_eq!(*dav.propfinds.borrow(), before, "列表应来自缓存");
}

/// The same address added under two accounts (both instances share the plugin's `cache`): a listing fetched with one
/// account must not be served to another, or an instance with no login, a wrong password or fewer permissions would
/// list videos it cannot open and only fail on playback.
#[test]
fn listing_cache_is_not_shared_between_accounts() {
    let dav = Rc::new(Dav::default());
    let services = Services::with_fetcher(dav.clone());
    let found = block_on(search(&account(), services.clone(), "肖申克", 1)).unwrap();
    assert_eq!(found.items.len(), 1);
    // Same address, no account: the server requires a login, so this must fail instead of reusing the cached listing
    let anonymous = block_on(search(
        &plugin(&[("url", ROOT)]),
        services.clone(),
        "肖申克",
        1,
    ));
    assert!(
        anonymous
            .as_ref()
            .is_err_and(|e| e.to_string().contains("要登录")),
        "{anonymous:?}"
    );
    // Same for a wrong password
    let wrong = plugin(&[("url", ROOT), ("username", "u"), ("password", "x")]);
    let wrong = block_on(search(&wrong, services.clone(), "肖申克", 1));
    assert!(
        wrong
            .as_ref()
            .is_err_and(|e| e.to_string().contains("用户名或密码不对")),
        "{wrong:?}"
    );
    // The same account still hits the cache
    let before = *dav.propfinds.borrow();
    block_on(search(&account(), services.clone(), "肖申克", 1)).unwrap();
    assert_eq!(*dav.propfinds.borrow(), before, "同一个账号应走缓存");
}

#[test]
fn public_directory_sends_no_auth_header() {
    let dav = Rc::new(Dav {
        auth: Auth::Public,
        ..Dav::default()
    });
    let services = Services::with_fetcher(dav.clone());
    let p = plugin(&[("url", ROOT)]);
    block_on(validate(&p, services.clone())).unwrap();
    let movie = block_on(search(&p, services.clone(), "肖申克", 1))
        .unwrap()
        .items;
    let d = block_on(detail(&p, services.clone(), &movie[0].id))
        .unwrap()
        .unwrap();
    assert!(d.lines[0].episodes[0].headers.is_empty());
    assert!(dav.authorizations.borrow().iter().all(Option::is_none));
}
