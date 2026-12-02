//! Tests for the built-in TMDB plugin: they run on real API samples (tests/fixtures/tmdb) without going online.

use std::{cell::RefCell, collections::BTreeMap, rc::Rc};

use super::{detail, home, list, related, search};
use crate::{
    application::{builtins, runtime::PluginRef},
    domain::{FieldKind, MediaKind, PluginManifest, SectionLayout},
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
            (Some(status), _) => Ok(Reply {
                status,
                ..Reply::default()
            }),
            // A collection: a minimal sample built after the TMDB /collection API's format (not a recorded real response)
            (None, None) if path == "/collection/10" => Ok(Reply::text(COLLECTION.to_owned())),
            (None, Some(name)) => {
                let path = format!(
                    "{}/tests/fixtures/tmdb/{name}.json",
                    env!("CARGO_MANIFEST_DIR")
                );
                Ok(Reply::text(std::fs::read_to_string(path).expect("读样本")))
            }
            (None, None) => Ok(Reply {
                status: 404,
                ..Reply::default()
            }),
        };
        Box::pin(async move { result })
    }
}

const COLLECTION: &str = r#"{"id":10,"name":"示例系列","parts":[
    {"id":2,"title":"续集","release_date":"2003-05-01","poster_path":"/b.jpg","vote_average":7.5,"vote_count":50},
    {"id":1,"title":"第一部","release_date":"1999-03-31","poster_path":"/a.jpg","vote_average":8.7,"vote_count":100},
    {"id":3,"title":"未定档","release_date":"","poster_path":null,"vote_average":0,"vote_count":0}
]}"#;

fn source() -> &'static str {
    builtins::script("tmdb")
}

/// The TMDB plugin with its token filled in.
fn tmdb() -> PluginRef {
    PluginRef {
        source: source().to_owned(),
        config: BTreeMap::from([("TMDB_TOKEN".to_owned(), TOKEN.to_owned())]),
        cancel: None,
        language: None,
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
fn manifest_declares_token_setting() {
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
fn home_sections_are_listed() {
    let ext = tmdb();
    let sections = block_on(home(&ext, services(&fixtures()))).unwrap();
    assert_eq!(
        (sections[0].id.as_str(), sections[0].layout),
        ("trending_day", SectionLayout::Hero)
    );
    let tiles = &sections[1];
    assert_eq!(tiles.layout, SectionLayout::Tiles);
    assert_eq!(tiles.tiles.len(), 6);
    assert!(
        tiles
            .tiles
            .iter()
            .all(|t| t.icon.is_some() && t.list.starts_with("genre_"))
    );
    // The home page goes online for nothing: entries come from `list`, which the host calls on demand
    assert!(
        sections[2..]
            .iter()
            .all(|s| s.layout == SectionLayout::Posters && s.list.is_some())
    );
}

#[test]
fn trending_today_mixes_movies_and_tv() {
    let ext = tmdb();
    let f = fixtures();
    let page = block_on(list(&ext, services(&f), "trending_day", 1)).unwrap();
    assert!(!page.items.is_empty());
    assert!(page.has_more);
    for m in &page.items {
        let prefix = if m.kind == MediaKind::Movie {
            "movie/"
        } else {
            "tv/"
        };
        assert!(m.id.starts_with(prefix), "{}", m.id);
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
fn list_pagination() {
    let ext = tmdb();
    let f = fixtures();
    let page = block_on(list(&ext, services(&f), "movie_popular", 2)).unwrap();
    assert_eq!(page.items.len(), 20);
    assert!(page.items.iter().all(|m| m.kind == MediaKind::Movie));
    assert!(f.requests.borrow()[0].contains("page=2"));
}

#[test]
fn movie_detail() {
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
    // External ids: tmdb and the imdb id the movie itself carries
    assert_eq!(d.ids.get("tmdb").map(String::as_str), Some("278"));
    assert_eq!(d.ids.get("imdb").map(String::as_str), Some("tt0111161"));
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
    // Not part of a collection: no "series works"; the facts are written in Chinese
    let ids: Vec<_> = d.sections.iter().map(|s| s.id.as_str()).collect();
    assert_eq!(ids, ["overview", "people", "facts", "stills", "related"]);
    let facts: Vec<_> = d.sections[2]
        .facts
        .iter()
        .map(|f| (f.label.as_str(), f.value.as_str()))
        .collect();
    assert_eq!(
        facts,
        [
            ("上映日期", "1994-09-23"),
            ("状态", "已上映"),
            ("原始语言", "英语"),
            ("出品公司", "Castle Rock Entertainment"),
            ("预算", "2500 万美元"),
            ("票房", "2834 万美元"),
        ]
    );
}

#[test]
fn english_asks_tmdb_in_english_and_labels_in_it() {
    let fixtures = fixtures();
    let ext = tmdb();
    let (sections, d) = ntv_i18n::with_language(ntv_i18n::Language::En, || {
        let sections = block_on(home(&ext, services(&fixtures))).unwrap();
        let d = block_on(detail(&ext, services(&fixtures), "movie/278"))
            .unwrap()
            .unwrap();
        (sections, d)
    });
    assert_eq!(
        (sections[0].title.as_str(), sections[1].title.as_str()),
        ("Trending today", "Categories")
    );
    assert!(
        fixtures
            .requests
            .borrow()
            .iter()
            .all(|u| u.contains("language=en-US")),
        "{:?}",
        fixtures.requests.borrow()
    );
    // The API's own names stay (the samples were recorded in Chinese) and the Chinese tables are left out
    assert_eq!(d.runtime.as_deref(), Some("142 min"));
    assert_eq!(d.directors[0].role.as_deref(), Some("Director"));
    let facts: Vec<_> = d.sections[2]
        .facts
        .iter()
        .map(|f| (f.label.as_str(), f.value.as_str()))
        .collect();
    assert_eq!(
        facts,
        [
            ("Release date", "1994-09-23"),
            ("Status", "Released"),
            ("Original language", "English"),
            ("Production companies", "Castle Rock Entertainment"),
            ("Budget", "$25.0 million"),
            ("Box office", "$28.3 million"),
        ]
    );
}

#[test]
fn tv_detail() {
    let ext = tmdb();
    let d = block_on(detail(&ext, services(&fixtures()), "tv/1399"))
        .unwrap()
        .unwrap();
    assert_eq!(d.media.kind, MediaKind::Tv);
    assert_eq!(d.media.title, "权力的游戏");
    assert_eq!(d.episode_count, Some(73));
    // The seasons: specials (season 0) are not listed, and each carries its name, year, episode count and poster
    assert_eq!(d.seasons.len(), 8);
    let s = &d.seasons[1];
    assert_eq!(
        (
            s.number,
            s.title.as_deref(),
            s.year.as_deref(),
            s.episode_count
        ),
        (2, Some("第 2 季"), Some("2012"), Some(10))
    );
    assert!(s.poster.as_deref().is_some_and(|p| p.contains("/w500/")));
    assert_eq!(d.countries, ["美国"]);
    assert!(
        d.directors
            .iter()
            .all(|p| p.role.as_deref() == Some("主创"))
    );
    assert!(d.media.logo.is_some());
    let facts: Vec<_> = d.sections[2]
        .facts
        .iter()
        .map(|f| (f.label.as_str(), f.value.as_str()))
        .collect();
    assert_eq!(
        facts,
        [
            ("首播", "2011-04-17"),
            ("状态", "已完结"),
            ("原始语言", "英语"),
            ("季数", "8 季"),
            ("电视网", "HBO")
        ]
    );
}

#[test]
fn falls_back_to_other_chinese_titles() {
    // Blade Runner 2099: the zh-CN title is empty (the API falls back to the English original) while Singapore has a Simplified title; "Sci-Fi & Fantasy" has no Chinese
    let ext = tmdb();
    let d = block_on(detail(&ext, services(&fixtures()), "tv/171802"))
        .unwrap()
        .unwrap();
    assert_eq!(d.media.title, "银翼杀手 2099");
    assert_eq!(d.media.original_title.as_deref(), Some("Blade Runner 2099"));
    assert_eq!(d.genres, ["科幻奇幻"]);
    // Chinese titles from other regions become aliases (a Traditional one differing from the title) and are used to match playback sources
    assert_eq!(d.aliases, ["銀翼殺手2099"]);
    assert_eq!(d.ids.get("tmdb").map(String::as_str), Some("171802"));
}

#[test]
fn search_finds_the_movie() {
    let ext = tmdb();
    let page = block_on(search(&ext, services(&fixtures()), "肖申克", 1)).unwrap();
    assert_eq!(page.items[0].title, "肖申克的救赎");
    assert_eq!(page.items[0].id, "movie/278");
}

#[test]
fn missing_token_sends_nothing_and_asks_for_it() {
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
fn invalid_token_explains_why() {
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
fn invalid_items_and_lists() {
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
fn related_excludes_self_and_falls_back_to_similar() {
    let f = fixtures();
    let items = block_on(related(&tmdb(), services(&f), "movie/278")).unwrap();
    assert_eq!(items.len(), 7, "样本里第 8 条是它自己");
    assert!(
        items
            .iter()
            .all(|m| m.kind == MediaKind::Movie && m.id != "movie/278")
    );
    assert_eq!(items[0].title, "繁殖者");
    let tv = block_on(related(&tmdb(), services(&f), "tv/1399")).unwrap();
    assert_eq!(tv.len(), 5);
    assert!(tv.iter().all(|m| m.kind == MediaKind::Tv));
    let requests = f.requests.borrow();
    assert!(requests.iter().any(|r| r.contains("/tv/1399/similar")));
}

#[test]
fn collection_sorted_by_release_date() {
    let ext = tmdb();
    let page = block_on(list(&ext, services(&fixtures()), "collection/10", 1)).unwrap();
    let titles: Vec<_> = page
        .items
        .iter()
        .map(|m| (m.id.as_str(), m.title.as_str()))
        .collect();
    assert_eq!(
        titles,
        [
            ("movie/1", "第一部"),
            ("movie/2", "续集"),
            ("movie/3", "未定档")
        ]
    );
    assert!(!page.has_more);
    // All at once: the second page is empty and nothing more is requested
    let f = fixtures();
    assert!(
        block_on(list(&ext, services(&f), "collection/10", 2))
            .unwrap()
            .items
            .is_empty()
    );
    assert!(f.requests.borrow().is_empty());
}
