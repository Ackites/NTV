//! Tests for the built-in TMDB plugin: they run on real API samples (tests/fixtures/tmdb) without going online.

use std::{cell::RefCell, collections::BTreeMap, rc::Rc};

use super::{detail, list, lists, related, search};
use crate::{
    application::{builtins, runtime::PluginRef},
    domain::{FieldKind, ListLayout, PluginManifest},
    infrastructure::{
        http::{Reply, Request},
        script::{FetchFuture, Fetcher, Services, block_on},
    },
};

const API: &str = "https://api.themoviedb.org/3";
const TOKEN: &str = "test-token";

/// Returns samples by path and records the requested URLs. When `status` is set every request fails with that HTTP status.
#[derive(Default)]
struct Fixtures {
    requests: RefCell<Vec<String>>,
    status: Option<u16>,
}

impl Fetcher for Fixtures {
    fn send(&self, request: Request) -> FetchFuture {
        let (url, headers) = (request.url.as_str(), &request.headers);
        self.requests.borrow_mut().push(url.to_owned());
        assert!(
            headers
                .iter()
                .any(|(k, v)| k == "Authorization" && v == &format!("Bearer {TOKEN}")),
            "TMDB 请求要带 Bearer 令牌"
        );
        let path = url.strip_prefix(API).unwrap_or(url);
        let path = path.split('?').next().unwrap_or(path);
        let file = match path {
            "/trending/all/day" => Some("trending-all-day"),
            "/movie/popular" => Some("movie-popular"),
            "/movie/278" => Some("movie-278"),
            "/tv/1399" => Some("tv-1399"),
            "/tv/171802" => Some("tv-171802"),
            "/search/multi" => Some("search-multi"),
            "/movie/278/recommendations" => Some("movie-278-recommendations"),
            "/tv/1399/recommendations" => Some("tv-1399-recommendations"),
            "/tv/1399/similar" => Some("tv-1399-similar"),
            _ => None,
        };
        let result = match (self.status, file) {
            (Some(status), _) => Err(format!("服务器返回 HTTP {status}")),
            (None, Some(name)) => {
                let path = format!(
                    "{}/tests/fixtures/tmdb/{name}.json",
                    env!("CARGO_MANIFEST_DIR")
                );
                Ok(Reply::text(std::fs::read_to_string(path).expect("读样本")))
            }
            (None, None) => Err("服务器返回 HTTP 404".to_owned()),
        };
        Box::pin(async move { result })
    }
}

fn source() -> &'static str {
    builtins::script("tmdb")
}

/// The TMDB plugin with its token filled in.
fn tmdb() -> PluginRef {
    PluginRef {
        id: "tmdb".to_owned(),
        source: Some(source().to_owned()),
        config: BTreeMap::from([("TMDB_TOKEN".to_owned(), TOKEN.to_owned())]),
    }
}

fn fixtures() -> Rc<Fixtures> {
    Rc::new(Fixtures::default())
}

/// The host services using this fake network.
fn services(f: &Rc<Fixtures>) -> Services {
    Services::with_fetcher(f.clone())
}

#[test]
fn 清单声明令牌配置项() {
    let m = PluginManifest::parse(source()).unwrap();
    assert_eq!((m.id.as_str(), m.name.as_str()), ("tmdb", "TMDB"));
    assert_eq!(m.hosts, ["api.themoviedb.org"]);
    assert_eq!(m.image_referer, None);
    assert_eq!(m.settings.len(), 1);
    assert_eq!(
        (m.settings[0].name.as_str(), m.settings[0].kind),
        ("TMDB_TOKEN", FieldKind::Secret)
    );
}

#[test]
fn 榜单排布与图标() {
    let ext = tmdb();
    let lists = block_on(lists(&ext, services(&fixtures()))).unwrap();
    assert_eq!(lists[0].id, "trending_day");
    assert_eq!(lists[0].layout, ListLayout::Hero);
    let tiles: Vec<_> = lists
        .iter()
        .filter(|l| l.layout == ListLayout::Tiles)
        .collect();
    assert_eq!(tiles.len(), 6);
    assert!(tiles.iter().all(|l| l.icon.is_some()));
}

#[test]
fn 今日热门混合电影与剧集() {
    let ext = tmdb();
    let f = fixtures();
    let page = block_on(list(&ext, services(&f), "trending_day", 1)).unwrap();
    assert!(!page.items.is_empty());
    assert!(page.has_more);
    for m in &page.items {
        assert!(m.id.starts_with(&format!("{}/", m.kind)), "{}", m.id);
        assert!(
            m.poster
                .as_deref()
                .is_some_and(|p| p.starts_with("https://image.tmdb.org/t/p/w500/"))
        );
    }
    // The language and the page number are in the query string
    let url = &f.requests.borrow()[0];
    assert!(
        url.contains("page=1") && url.contains("language=zh-CN"),
        "{url}"
    );
}

#[test]
fn 榜单翻页() {
    let ext = tmdb();
    let f = fixtures();
    let page = block_on(list(&ext, services(&f), "movie_popular", 2)).unwrap();
    assert_eq!(page.items.len(), 20);
    assert!(page.items.iter().all(|m| m.kind == "movie"));
    assert!(f.requests.borrow()[0].contains("page=2"));
}

#[test]
fn 电影详情() {
    let ext = tmdb();
    let d = block_on(detail(&ext, services(&fixtures()), "movie/278"))
        .unwrap()
        .unwrap();
    assert_eq!(d.media.title, "肖申克的救赎");
    assert_eq!(d.media.year.as_deref(), Some("1994"));
    assert_eq!(d.genres, ["剧情", "犯罪"]);
    assert!(d.countries.contains(&"美国".to_owned()));
    assert_eq!(d.runtime.as_deref(), Some("142分钟"));
    assert_eq!(d.episode_count, None);
    assert_eq!(d.directors[0].name, "弗兰克·德拉邦特");
    assert_eq!(d.directors[0].role.as_deref(), Some("导演"));
    assert_eq!(d.cast[0].role.as_deref(), Some("Andy Dufresne"));
    assert!(d.media.overview.is_some());
    // A Chinese logo wins; backdrops must be textless, at most 12, the first being the main one
    assert!(
        d.media
            .logo
            .as_deref()
            .is_some_and(|l| l.contains("/w500/"))
    );
    assert!(!d.backdrops.is_empty() && d.backdrops.len() <= 12);
    assert_eq!(d.media.backdrop.as_deref(), Some(d.backdrops[0].as_str()));
}

#[test]
fn 剧集详情() {
    let ext = tmdb();
    let d = block_on(detail(&ext, services(&fixtures()), "tv/1399"))
        .unwrap()
        .unwrap();
    assert_eq!(d.media.kind, "tv");
    assert_eq!(d.media.title, "权力的游戏");
    assert_eq!(d.episode_count, Some(73));
    assert_eq!(d.countries, ["美国"]);
    assert!(
        d.directors
            .iter()
            .all(|p| p.role.as_deref() == Some("主创"))
    );
    assert!(d.media.logo.is_some());
}

#[test]
fn 没有简体译名时用其他地区的中文名() {
    // Blade Runner 2099: the zh-CN title is empty (the API falls back to the English original) while Singapore has a Simplified title; "Sci-Fi & Fantasy" has no Chinese
    let ext = tmdb();
    let d = block_on(detail(&ext, services(&fixtures()), "tv/171802"))
        .unwrap()
        .unwrap();
    assert_eq!(d.media.title, "银翼杀手 2099");
    assert_eq!(d.media.original_title.as_deref(), Some("Blade Runner 2099"));
    assert_eq!(d.genres, ["科幻奇幻"]);
}

#[test]
fn 搜索() {
    let ext = tmdb();
    let page = block_on(search(&ext, services(&fixtures()), "肖申克", 1)).unwrap();
    assert_eq!(page.items[0].title, "肖申克的救赎");
    assert_eq!(page.items[0].id, "movie/278");
}

#[test]
fn 没有令牌时不发请求并提示填写() {
    let ext = PluginRef {
        config: BTreeMap::new(),
        ..tmdb()
    };
    let f = fixtures();
    let e = block_on(list(&ext, services(&f), "trending_day", 1))
        .unwrap_err()
        .to_string();
    assert!(e.contains("填写读访问令牌"), "{e}");
    assert!(f.requests.borrow().is_empty());
}

#[test]
fn 令牌无效时说明原因() {
    let ext = tmdb();
    let f = Rc::new(Fixtures {
        status: Some(401),
        ..Fixtures::default()
    });
    let e = block_on(list(&ext, services(&f), "trending_day", 1))
        .unwrap_err()
        .to_string();
    assert!(e.contains("令牌无效"), "{e}");
}

#[test]
fn 无效的条目与榜单() {
    let ext = tmdb();
    assert_eq!(
        block_on(detail(&ext, services(&fixtures()), "person/1")).unwrap(),
        None
    );
    assert_eq!(
        block_on(detail(&ext, services(&fixtures()), "movie/999")).unwrap(),
        None
    );
    assert!(block_on(list(&ext, services(&fixtures()), "nope", 1)).is_err());
}

#[test]
fn 相关推荐_去掉自己_没有推荐时退回相似() {
    let f = fixtures();
    let items = block_on(related(&tmdb(), services(&f), "movie/278")).unwrap();
    assert_eq!(items.len(), 7, "样本里第 8 条是它自己");
    assert!(
        items
            .iter()
            .all(|m| m.kind == "movie" && m.id != "movie/278")
    );
    assert_eq!(items[0].title, "繁殖者");
    let tv = block_on(related(&tmdb(), services(&f), "tv/1399")).unwrap();
    assert_eq!(tv.len(), 5);
    assert!(tv.iter().all(|m| m.kind == "tv"));
    let requests = f.requests.borrow();
    assert!(requests.iter().any(|r| r.contains("/tv/1399/similar")));
}
