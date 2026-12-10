//! Tests for the built-in TMDB plugin running on recorded API fixtures.

use std::{cell::RefCell, rc::Rc};

use super::{detail, home, list, related, search};
use crate::{
    application::builtins,
    domain::{FieldKind, MediaKind, PluginManifest, SectionLayout},
    infrastructure::{
        http::{Reply, Request},
        script::{FetchFuture, Fetcher, Services, block_on},
    },
    test_support::{builtin, facts_of, fixture},
};

const API: &str = "https://api.themoviedb.org/3";
const TOKEN: &str = "test-token";
const COLLECTION: &str = r#"{"id":10,"name":"示例系列","parts":[
    {"id":2,"title":"续集","release_date":"2003-05-01","poster_path":"/b.jpg","vote_average":7.5,"vote_count":50},
    {"id":1,"title":"第一部","release_date":"1999-03-31","poster_path":"/a.jpg","vote_average":8.7,"vote_count":100},
    {"id":3,"title":"未定档","release_date":"","poster_path":null,"vote_average":0,"vote_count":0}
]}"#;

#[derive(Default)]
struct Fixtures {
    requests: RefCell<Vec<String>>,
    status: Option<u16>,
}

impl Fetcher for Fixtures {
    fn send(&self, request: Request) -> FetchFuture {
        self.requests.borrow_mut().push(request.url.clone());
        assert!(
            request
                .headers
                .iter()
                .any(|(k, v)| k == "Authorization" && v == &format!("Bearer {TOKEN}"))
        );
        let path = request
            .url
            .strip_prefix(API)
            .unwrap_or(&request.url)
            .split('?')
            .next()
            .unwrap_or("");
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
        let reply = match (self.status, file) {
            (Some(status), _) => Reply {
                status,
                ..Default::default()
            },
            (None, None) if path == "/collection/10" => Reply::text(COLLECTION),
            (None, Some(name)) => Reply::text(fixture(&format!("tmdb/{name}.json"))),
            (None, None) => Reply {
                status: 404,
                ..Default::default()
            },
        };
        Box::pin(async move { Ok(reply) })
    }
}

fn tmdb() -> crate::PluginRef {
    builtin("tmdb", &[("TMDB_TOKEN", TOKEN)])
}

fn services() -> (Rc<Fixtures>, Services) {
    let f = Rc::new(Fixtures::default());
    let s = Services::with_fetcher(f.clone());
    (f, s)
}

#[test]
fn manifest_declares_token_setting() {
    let m = PluginManifest::parse(builtins::script("tmdb")).unwrap();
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
    let (_, s) = services();
    let sections = block_on(home(&tmdb(), s)).unwrap();
    assert_eq!(
        (sections[0].id.as_str(), sections[0].layout),
        ("trending_day", SectionLayout::Hero)
    );
    let tiles = &sections[1];
    assert_eq!((tiles.layout, tiles.tiles.len()), (SectionLayout::Tiles, 6));
    assert!(
        tiles
            .tiles
            .iter()
            .all(|t| t.icon.is_some() && t.list.starts_with("genre_"))
    );
    assert!(
        sections[2..]
            .iter()
            .all(|s| s.layout == SectionLayout::Posters && s.list.is_some())
    );
}

#[test]
fn trending_today_mixes_movies_and_tv() {
    let (f, s) = services();
    let page = block_on(list(&tmdb(), s, "trending_day", 1)).unwrap();
    assert!(!page.items.is_empty() && page.has_more);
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
    let url = &f.requests.borrow()[0];
    assert!(
        url.contains("page=1") && url.contains("language=zh-CN"),
        "{url}"
    );
}

#[test]
fn list_pagination() {
    let (f, s) = services();
    let page = block_on(list(&tmdb(), s, "movie_popular", 2)).unwrap();
    assert_eq!(page.items.len(), 20);
    assert!(page.items.iter().all(|m| m.kind == MediaKind::Movie));
    assert!(f.requests.borrow()[0].contains("page=2"));
}

#[test]
fn movie_detail() {
    let (_, s) = services();
    let d = block_on(detail(&tmdb(), s, "movie/278")).unwrap().unwrap();
    assert_eq!(
        (
            d.media.title.as_str(),
            d.media.year.as_deref(),
            d.runtime.as_deref(),
            d.episode_count
        ),
        ("肖申克的救赎", Some("1994"), Some("142分钟"), None)
    );
    assert_eq!(d.genres, ["剧情", "犯罪"]);
    assert!(d.countries.contains(&"美国".to_owned()));
    assert_eq!(
        (d.directors[0].name.as_str(), d.directors[0].role.as_deref()),
        ("弗兰克·德拉邦特", Some("导演"))
    );
    assert_eq!(d.cast[0].role.as_deref(), Some("Andy Dufresne"));
    assert_eq!(
        (
            d.ids.get("tmdb").map(String::as_str),
            d.ids.get("imdb").map(String::as_str)
        ),
        (Some("278"), Some("tt0111161"))
    );
    assert!(d.media.overview.is_some());
    assert!(
        d.media
            .logo
            .as_deref()
            .is_some_and(|l| l.contains("/w500/"))
    );
    assert!(!d.backdrops.is_empty() && d.backdrops.len() <= 12);
    assert_eq!(d.media.backdrop.as_deref(), Some(d.backdrops[0].as_str()));
    assert_eq!(
        d.sections.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
        ["overview", "people", "facts", "stills", "related"]
    );
    assert_eq!(
        facts_of(&d.sections[2]),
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
    let (f, s) = services();
    let ext = tmdb();
    let (sections, d) = ntv_i18n::with_language(ntv_i18n::Language::En, || {
        (
            block_on(home(&ext, s.clone())).unwrap(),
            block_on(detail(&ext, s.clone(), "movie/278"))
                .unwrap()
                .unwrap(),
        )
    });
    assert_eq!(
        (sections[0].title.as_str(), sections[1].title.as_str()),
        ("Trending today", "Categories")
    );
    assert!(
        f.requests
            .borrow()
            .iter()
            .all(|u| u.contains("language=en-US")),
        "{:?}",
        f.requests.borrow()
    );
    assert_eq!(
        (d.runtime.as_deref(), d.directors[0].role.as_deref()),
        (Some("142 min"), Some("Director"))
    );
    assert_eq!(
        facts_of(&d.sections[2]),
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
    let (_, s) = services();
    let d = block_on(detail(&tmdb(), s, "tv/1399")).unwrap().unwrap();
    assert_eq!(
        (
            d.media.kind,
            d.media.title.as_str(),
            d.episode_count,
            d.seasons.len()
        ),
        (MediaKind::Tv, "权力的游戏", Some(73), 8)
    );
    let s2 = &d.seasons[1];
    assert_eq!(
        (
            s2.number,
            s2.title.as_deref(),
            s2.year.as_deref(),
            s2.episode_count
        ),
        (2, Some("第 2 季"), Some("2012"), Some(10))
    );
    assert!(s2.poster.as_deref().is_some_and(|p| p.contains("/w500/")));
    assert_eq!(d.countries, ["美国"]);
    assert!(
        d.directors
            .iter()
            .all(|p| p.role.as_deref() == Some("主创"))
    );
    assert!(d.media.logo.is_some());
    assert_eq!(
        facts_of(&d.sections[2]),
        [
            ("首播", "2011-04-17"),
            ("状态", "已完结"),
            ("原始语言", "英语"),
            ("季数", "8 季"),
            ("电视网", "HBO"),
        ]
    );
}

#[test]
fn falls_back_to_other_chinese_titles() {
    let (_, s) = services();
    let d = block_on(detail(&tmdb(), s, "tv/171802")).unwrap().unwrap();
    assert_eq!(
        (d.media.title.as_str(), d.media.original_title.as_deref()),
        ("银翼杀手 2099", Some("Blade Runner 2099"))
    );
    assert_eq!(d.genres, ["科幻奇幻"]);
    assert_eq!(d.aliases, ["銀翼殺手2099"]);
    assert_eq!(d.ids.get("tmdb").map(String::as_str), Some("171802"));
}

#[test]
fn search_finds_the_movie() {
    let (_, s) = services();
    let page = block_on(search(&tmdb(), s, "肖申克", 1)).unwrap();
    assert_eq!(
        (page.items[0].title.as_str(), page.items[0].id.as_str()),
        ("肖申克的救赎", "movie/278")
    );
}

#[test]
fn missing_token_sends_nothing_and_asks_for_it() {
    let (f, s) = services();
    let e = block_on(list(&builtin("tmdb", &[]), s, "trending_day", 1))
        .unwrap_err()
        .to_string();
    assert!(e.contains("填写读访问令牌"), "{e}");
    assert!(f.requests.borrow().is_empty());
}

#[test]
fn invalid_token_explains_why() {
    let f = Rc::new(Fixtures {
        status: Some(401),
        ..Default::default()
    });
    let e = block_on(list(&tmdb(), Services::with_fetcher(f), "trending_day", 1))
        .unwrap_err()
        .to_string();
    assert!(e.contains("令牌无效"), "{e}");
}

#[test]
fn invalid_items_and_lists() {
    let (_, s) = services();
    assert_eq!(
        block_on(detail(&tmdb(), s.clone(), "person/1")).unwrap(),
        None
    );
    assert_eq!(
        block_on(detail(&tmdb(), s.clone(), "movie/999")).unwrap(),
        None
    );
    assert!(block_on(list(&tmdb(), s, "nope", 1)).is_err());
}

#[test]
fn related_excludes_self_and_falls_back_to_similar() {
    let (f, s) = services();
    let items = block_on(related(&tmdb(), s.clone(), "movie/278")).unwrap();
    assert_eq!(items.len(), 7);
    assert!(
        items
            .iter()
            .all(|m| m.kind == MediaKind::Movie && m.id != "movie/278")
    );
    assert_eq!(items[0].title, "繁殖者");
    let tv = block_on(related(&tmdb(), s, "tv/1399")).unwrap();
    assert_eq!(tv.len(), 5);
    assert!(tv.iter().all(|m| m.kind == MediaKind::Tv));
    assert!(
        f.requests
            .borrow()
            .iter()
            .any(|r| r.contains("/tv/1399/similar"))
    );
}

#[test]
fn collection_sorted_by_release_date() {
    let (_, s) = services();
    let page = block_on(list(&tmdb(), s, "collection/10", 1)).unwrap();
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
    let (f, s) = services();
    assert!(
        block_on(list(&tmdb(), s, "collection/10", 2))
            .unwrap()
            .items
            .is_empty()
    );
    assert!(f.requests.borrow().is_empty());
}
