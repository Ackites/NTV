//! The built-in SMB plugin (plugins/smb.js) really runs against a fake share: testing the connection (a Windows-style URL), finding videos (a few levels down),
//! details (credentials in the headers, the host's paired subtitles, a disc's feature), listing the library level by level and guests.
//! The fake share answers by the URL ntv-smb parsed, so encoding and decoding the address is covered too.

use std::{cell::RefCell, collections::BTreeMap, rc::Rc};

use crate::{
    application::{
        builtins,
        runtime::{self, PluginRef},
        source,
    },
    domain::{Capability, PluginManifest, SourceKind},
    infrastructure::script::{FetchFuture, Fetcher, Services, ShareFuture, Shares, block_on},
};
use ntv_smb::{Credentials, Entry, SmbAddress, SmbError};

fn script() -> &'static str {
    builtins::script("smb")
}

/// A fake `smb://nas.local/影视`: it serves directories by the path inside the share and records the paths and user names received.
#[derive(Default)]
struct Nas {
    asked: RefCell<Vec<(String, String)>>,
}

fn entry(name: &str, dir: bool, size: u64) -> Entry {
    Entry {
        name: name.to_owned(),
        dir,
        size,
    }
}

impl Shares for Nas {
    fn list(&self, address: SmbAddress, credentials: Credentials) -> ShareFuture {
        self.asked
            .borrow_mut()
            .push((address.path().to_owned(), credentials.user.clone()));
        let entries = match (address.share(), address.path()) {
            ("影视", "") => Some(vec![
                entry("肖申克的救赎 (1994).chs.srt", false, 10),
                entry("肖申克的救赎 (1994).mkv", false, 8 << 30),
                entry("请回答1988", true, 0),
                entry("阿凡达 BluRay", true, 0),
                entry("纪录片", true, 0),
                entry("说明.txt", false, 1),
            ]),
            // A series folder inside a category folder: finding it takes descending a level
            ("影视", "纪录片") => Some(vec![entry("地球脉动 (2006)", true, 0)]),
            ("影视", "纪录片/地球脉动 (2006)") => Some(vec![
                entry("Planet.Earth.S01E01.1080p.mkv", false, 1 << 30),
                entry("Planet.Earth.S01E02.1080p.mkv", false, 1 << 30),
            ]),
            ("影视", "请回答1988") => Some(vec![
                entry("Season 2", true, 0),
                entry("第01集.chs.ass", false, 10),
                entry("第01集.mkv", false, 1 << 30),
                entry("第02集.mkv", false, 1 << 30),
                entry("第10集.mkv", false, 1 << 30),
            ]),
            ("影视", "阿凡达 BluRay") => {
                Some(vec![entry("BDMV", true, 0), entry("CERTIFICATE", true, 0)])
            }
            ("影视", "阿凡达 BluRay/BDMV") => Some(vec![entry("STREAM", true, 0)]),
            ("影视", "阿凡达 BluRay/BDMV/STREAM") => Some(vec![
                entry("00001.m2ts", false, 2_000_000_000),
                entry("00800.m2ts", false, 30_000_000_000),
            ]),
            _ => None,
        };
        let result = entries.ok_or(SmbError::NotFound);
        Box::pin(async move { result })
    }
}

/// HTTP that must not go online (the example uses SMB only).
struct NoHttp;

impl Fetcher for NoHttp {
    fn send(&self, request: crate::infrastructure::http::Request) -> FetchFuture {
        panic!("SMB 示例不应发 HTTP 请求：{}", request.url)
    }
}

fn plugin(config: &[(&str, &str)]) -> PluginRef {
    PluginRef {
        source: script().to_owned(),
        config: config
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect::<BTreeMap<_, _>>(),
        cancel: None,
        language: None,
    }
}

fn services(nas: &Rc<Nas>) -> Services {
    Services {
        shares: nas.clone(),
        ..Services::with_fetcher(Rc::new(NoHttp))
    }
}

#[test]
fn smb_share_search_detail_disc_and_library() {
    let manifest = PluginManifest::parse(script()).unwrap();
    assert!(manifest.provides(Capability::Source));
    let fields: Vec<_> = manifest.fields.iter().map(|f| f.name.as_str()).collect();
    assert_eq!(fields, ["url", "username", "password"]);

    let nas = Rc::new(Nas::default());
    let s = services(&nas);
    let p = plugin(&[
        ("url", "smb://nas.local/影视"),
        ("username", "u"),
        ("password", "p"),
    ]);

    // Adding tests the connection and normalizes the URL to end with /; a badly written URL fails without going online
    let config = block_on(source::validate(&p, s.clone())).unwrap().unwrap();
    assert_eq!(config["url"], "smb://nas.local/影视/");
    let wrong = plugin(&[
        ("url", "smb://nas.local"),
        ("username", ""),
        ("password", ""),
    ]);
    let e = block_on(source::validate(&wrong, s.clone())).unwrap_err();
    assert!(e.to_string().contains("smb://主机/共享名"), "{e}");
    // The Windows form (\\host\share\dir) is normalized into smb://
    let unc = plugin(&[
        ("url", r"\\nas.local\影视"),
        ("username", "u"),
        ("password", "p"),
    ]);
    let config = block_on(source::validate(&unc, s.clone()))
        .unwrap()
        .unwrap();
    assert_eq!(config["url"], "smb://nas.local/影视/");
    let p = plugin(&[
        ("url", "smb://nas.local/影视/"),
        ("username", "u"),
        ("password", "p"),
    ]);

    // Finding videos: movie files and series folders; note files do not count
    let movie = block_on(source::search(&p, s.clone(), "肖申克", 1)).unwrap();
    assert_eq!(movie.items.len(), 1);
    assert_eq!(
        (
            movie.items[0].title.as_str(),
            movie.items[0].year.as_deref()
        ),
        ("肖申克的救赎", Some("1994"))
    );

    // A movie detail: the URL is smb:// (with the Chinese encoded), the account sits in Authorization and a same-name-prefix subtitle becomes an external one
    let detail = block_on(source::detail(&p, s.clone(), &movie.items[0].id))
        .unwrap()
        .unwrap();
    let ep = &detail.lines[0].episodes[0];
    assert_eq!(
        ep.url,
        "smb://nas.local/影视/%E8%82%96%E7%94%B3%E5%85%8B%E7%9A%84%E6%95%91%E8%B5%8E%20(1994).mkv"
    );
    assert!(ep.playable);
    assert_eq!(ep.headers["Authorization"], "Basic dTpw");
    assert_eq!(ep.subtitles.len(), 1);
    assert_eq!(
        (
            ep.subtitles[0].name.as_deref(),
            ep.subtitles[0].language.as_deref()
        ),
        (Some("简体中文"), Some("zh-Hans"))
    );
    assert!(
        SmbAddress::parse(&ep.url)
            .unwrap()
            .path()
            .ends_with("(1994).mkv")
    );

    // A series: ordered by episode number (episode 2 before episode 10) with episode 1 carrying a subtitle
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

    // A show inside a category folder: root → 纪录片 → 地球脉动 (expanded and classified)
    let docs = block_on(source::search(&p, s.clone(), "地球脉动", 1)).unwrap();
    assert_eq!(
        (
            docs.items.len(),
            docs.items[0].title.as_str(),
            docs.items[0].year.as_deref()
        ),
        (1, "地球脉动 第1季", Some("2006"))
    );

    // A disc folder: the feature is the largest m2ts in BDMV/STREAM
    let disc = block_on(source::search(&p, s.clone(), "阿凡达", 1)).unwrap();
    let disc = block_on(source::detail(&p, s.clone(), &disc.items[0].id))
        .unwrap()
        .unwrap();
    assert!(
        disc.lines[0].episodes[0]
            .url
            .ends_with("/STREAM/00800.m2ts"),
        "{}",
        disc.lines[0].episodes[0].url
    );

    // The library: the movies of the root and the folders to descend into; a series folder is a show itself and a season folder is one season
    let browse = |path: &str| {
        block_on(source::browse(&p, s.clone(), path))
            .unwrap()
            .unwrap()
    };
    let root = browse("");
    assert_eq!(root.items.len(), 1);
    assert_eq!(root.folders.len(), 3);
    let folder = root
        .folders
        .iter()
        .find(|f| f.name == "请回答1988")
        .unwrap();
    let show = browse(&folder.path);
    assert!(show.folders.is_empty());
    let titles: Vec<_> = show
        .items
        .iter()
        .map(|i| (i.title.as_str(), i.kind))
        .collect();
    assert_eq!(
        titles,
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

    // The user name is always the filled-in one; listings come from the cache (one directory is listed once)
    let asked = nas.asked.borrow();
    assert!(asked.iter().all(|(_, user)| user == "u"));
    let roots = asked.iter().filter(|(path, _)| path.is_empty()).count();
    assert_eq!(
        roots, 3,
        "根目录：两次测试连接各一次，之后走缓存：{asked:?}"
    );
}

/// The same share added under two accounts (the plugin description suggests this; both instances share the plugin's
/// `cache`): accounts have different permissions, so each one must list the directory itself.
#[test]
fn smb_listing_cache_is_per_account() {
    let nas = Rc::new(Nas::default());
    let s = services(&nas);
    let user = |name: &str| {
        plugin(&[
            ("url", "smb://nas.local/影视/"),
            ("username", name),
            ("password", "p"),
        ])
    };
    block_on(source::search(&user("u"), s.clone(), "肖申克", 1)).unwrap();
    block_on(source::search(&user("v"), s.clone(), "肖申克", 1)).unwrap();
    let guest = plugin(&[
        ("url", "smb://nas.local/影视/"),
        ("username", ""),
        ("password", ""),
    ]);
    block_on(source::search(&guest, s.clone(), "肖申克", 1)).unwrap();
    let roots: Vec<String> = nas
        .asked
        .borrow()
        .iter()
        .filter(|(path, _)| path.is_empty())
        .map(|(_, user)| user.clone())
        .collect();
    assert_eq!(roots, ["u", "v", "guest"], "每个账号都要自己列根目录");
    // The same account still hits the cache
    let before = nas.asked.borrow().len();
    block_on(source::search(&user("u"), s.clone(), "肖申克", 1)).unwrap();
    assert_eq!(nas.asked.borrow().len(), before, "同一个账号应走缓存");
}

#[test]
fn smb_guest_sends_no_credentials() {
    let nas = Rc::new(Nas::default());
    let s = services(&nas);
    let p = plugin(&[
        ("url", "smb://nas.local/影视/"),
        ("username", ""),
        ("password", ""),
    ]);
    let movie = block_on(source::search(&p, s.clone(), "肖申克", 1)).unwrap();
    let detail = block_on(source::detail(&p, s.clone(), &movie.items[0].id))
        .unwrap()
        .unwrap();
    assert!(detail.lines[0].episodes[0].headers.is_empty());
    assert_eq!(nas.asked.borrow()[0].1, "guest");
    // Nothing to test at plugin level: there is no @setting
    assert!(
        block_on(runtime::validate(&p, runtime::Scope::Plugin, s.clone()))
            .unwrap()
            .is_none()
    );
}
