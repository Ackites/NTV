
use std::{cell::RefCell, rc::Rc};

use serde_json::{Value, json};

use super::{BUILTINS, ExtensionInput, detail, list, lists, search};
use crate::{
    domain::ExtensionManifest,
    infrastructure::{
        http::Reply,
        script::{FetchFuture, Fetcher, block_on},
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
    fn get(&self, url: &str, headers: Vec<(String, String)>) -> FetchFuture {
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
            _ => None,
        };
        let result = match (self.status, file) {
            (Some(status), _) => Err(format!("服务器返回 HTTP {status}")),
            (None, Some(name)) => {
                let path = format!(
                    "{}/tests/fixtures/tmdb/{name}.json",
                    env!("CARGO_MANIFEST_DIR")
                );
                Ok(Reply::Text(std::fs::read_to_string(path).expect("读样本")))
            }
            (None, None) => Err("服务器返回 HTTP 404".to_owned()),
        };
        Box::pin(async move { result })
    }
}

fn source() -> &'static str {
    BUILTINS
        .iter()
        .find(|s| ExtensionManifest::parse(s).is_ok_and(|m| m.id == "tmdb"))
        .expect("内置 TMDB 扩展")
}

fn env() -> Value {
    json!({ "TMDB_TOKEN": TOKEN })
}

fn fixtures() -> Rc<Fixtures> {
    Rc::new(Fixtures::default())
}

#[test]
fn 清单声明令牌配置项() {
    let m = ExtensionManifest::parse(source()).unwrap();
    assert_eq!((m.id.as_str(), m.name.as_str()), ("tmdb", "TMDB"));
    assert_eq!(m.hosts, ["api.themoviedb.org"]);
    assert_eq!(m.image_referer, None);
    assert_eq!(m.env.len(), 1);
    assert_eq!(m.env[0].name, "TMDB_TOKEN");
}

#[test]
fn 榜单分组() {
    let env = env();
    let ext = ExtensionInput {
        source: source(),
        env: &env,
    };
    let lists = block_on(lists(&ext, fixtures())).unwrap();
    assert_eq!(lists[0].id, "trending_day");
    assert_eq!(lists[0].group.as_deref(), Some("热门"));
    assert!(
        lists
            .iter()
            .filter(|l| l.group.as_deref() == Some("分类"))
            .count()
            >= 4
    );
}

#[test]
fn 今日热门混合电影与剧集() {
    let env = env();
    let ext = ExtensionInput {
        source: source(),
        env: &env,
    };
    let f = fixtures();
    let page = block_on(list(&ext, f.clone(), "trending_day", 1)).unwrap();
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
    let env = env();
    let ext = ExtensionInput {
        source: source(),
        env: &env,
    };
    let f = fixtures();
    let page = block_on(list(&ext, f.clone(), "movie_popular", 2)).unwrap();
    assert_eq!(page.items.len(), 20);
    assert!(page.items.iter().all(|m| m.kind == "movie"));
    assert!(f.requests.borrow()[0].contains("page=2"));
}

#[test]
fn 电影详情() {
    let env = env();
    let ext = ExtensionInput {
        source: source(),
        env: &env,
    };
    let d = block_on(detail(&ext, fixtures(), "movie/278"))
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
    let env = env();
    let ext = ExtensionInput {
        source: source(),
        env: &env,
    };
    let d = block_on(detail(&ext, fixtures(), "tv/1399"))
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
    let env = env();
    let ext = ExtensionInput {
        source: source(),
        env: &env,
    };
    let d = block_on(detail(&ext, fixtures(), "tv/171802"))
        .unwrap()
        .unwrap();
    assert_eq!(d.media.title, "银翼杀手 2099");
    assert_eq!(d.media.original_title.as_deref(), Some("Blade Runner 2099"));
    assert_eq!(d.genres, ["科幻奇幻"]);
}

#[test]
fn 搜索() {
    let env = env();
    let ext = ExtensionInput {
        source: source(),
        env: &env,
    };
    let page = block_on(search(&ext, fixtures(), "肖申克", 1)).unwrap();
    assert_eq!(page.items[0].title, "肖申克的救赎");
    assert_eq!(page.items[0].id, "movie/278");
}

#[test]
fn 没有令牌时不发请求并提示填写() {
    let env = Value::Null;
    let ext = ExtensionInput {
        source: source(),
        env: &env,
    };
    let f = fixtures();
    let e = block_on(list(&ext, f.clone(), "trending_day", 1))
        .unwrap_err()
        .to_string();
    assert!(e.contains("填写读访问令牌"), "{e}");
    assert!(f.requests.borrow().is_empty());
}

#[test]
fn 令牌无效时说明原因() {
    let env = env();
    let ext = ExtensionInput {
        source: source(),
        env: &env,
    };
    let f = Rc::new(Fixtures {
        status: Some(401),
        ..Fixtures::default()
    });
    let e = block_on(list(&ext, f, "trending_day", 1))
        .unwrap_err()
        .to_string();
    assert!(e.contains("令牌无效"), "{e}");
}

#[test]
fn 无效的条目与榜单() {
    let env = env();
    let ext = ExtensionInput {
        source: source(),
        env: &env,
    };
    assert_eq!(
        block_on(detail(&ext, fixtures(), "person/1")).unwrap(),
        None
    );
    assert_eq!(
        block_on(detail(&ext, fixtures(), "movie/999")).unwrap(),
        None
    );
    assert!(block_on(list(&ext, fixtures(), "nope", 1)).is_err());
}
