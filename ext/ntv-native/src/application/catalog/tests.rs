//! Tests for the media library use cases: the built-in Douban plugin runs on real API samples (tests/fixtures/douban) without going online.

use std::{cell::RefCell, collections::BTreeMap, rc::Rc};

use super::{detail, home, list, related, search};
use crate::{
    application::{
        builtins,
        runtime::{PluginError, PluginRef},
    },
    domain::{BuiltinSection, MediaKind, PluginManifest, SectionLayout},
    infrastructure::{
        http::{Reply, Request},
        script::{FetchFuture, Fetcher, Services, block_on},
    },
};

const API: &str = "https://m.douban.com/rexxar/api/v2";

/// A Fetcher returning sample files by URL; a URL without a sample counts as a 404.
#[derive(Default)]
struct Fixtures {
    requests: RefCell<Vec<String>>,
}

impl Fetcher for Fixtures {
    fn send(&self, request: Request) -> FetchFuture {
        let (url, headers) = (request.url.as_str(), &request.headers);
        self.requests.borrow_mut().push(url.to_owned());
        assert!(
            headers.iter().any(|(k, _)| k == "Referer"),
            "豆瓣接口需要 Referer"
        );
        let path = url.strip_prefix(API).unwrap_or(url);
        let path = path.split('?').next().unwrap_or(path);
        let file = match path {
            "/subject_collection/movie_top250/items" => Some("collection-movie_top250"),
            "/subject_collection/tv_hot/items" => Some("collection-tv_hot"),
            "/subject_collection/movie_showing/items" => Some("collection-movie_showing"),
            "/movie/1292052" => Some("movie-1292052"),
            "/movie/1292052/credits" => Some("movie-1292052-credits"),
            "/movie/1292052/photos" => Some("movie-1292052-photos"),
            "/tv/35235320" => Some("tv-35235320"),
            "/search/movie" => Some("search-movie"),
            "/movie/1292052/recommendations" => Some("movie-1292052-recommendations"),
            "/tv/35235320/recommendations" => Some("tv-35235320-recommendations"),
            _ => None,
        };
        let result = match file {
            Some(name) => {
                let path = format!(
                    "{}/tests/fixtures/douban/{name}.json",
                    env!("CARGO_MANIFEST_DIR")
                );
                Ok(Reply::text(std::fs::read_to_string(path).expect("读样本")))
            }
            None => Ok(Reply {
                status: 404,
                ..Reply::default()
            }),
        };
        Box::pin(async move { result })
    }
}

fn douban() -> PluginRef {
    ext(builtins::script("douban"))
}

/// A script plugin from `source`, without config items.
fn ext(source: &str) -> PluginRef {
    PluginRef {
        source: source.to_owned(),
        config: BTreeMap::new(),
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
fn builtin_douban_manifest() {
    let m = PluginManifest::parse(builtins::script("douban")).unwrap();
    assert_eq!((m.id.as_str(), m.name.as_str()), ("douban", "豆瓣"));
    assert_eq!(m.hosts, ["m.douban.com"]);
    assert_eq!(m.image_referer.as_deref(), Some("https://m.douban.com/"));
}

#[test]
fn home_sections_are_listed() {
    let sections = block_on(home(&douban(), services(&fixtures()))).unwrap();
    // A hero, category tiles and 8 poster rows
    assert_eq!(sections.len(), 10);
    let first = &sections[0];
    assert_eq!(
        (first.id.as_str(), first.layout, first.list.as_deref()),
        (
            "movie_real_time_hotest",
            SectionLayout::Hero,
            Some("movie_real_time_hotest")
        )
    );
    let tiles = &sections[1];
    assert_eq!(
        (tiles.title.as_str(), tiles.layout),
        ("分类", SectionLayout::Tiles)
    );
    let first_tile = &tiles.tiles[0];
    assert_eq!(
        (
            first_tile.title.as_str(),
            first_tile.icon.as_deref(),
            first_tile.list.as_str()
        ),
        ("国产剧", Some("tv"), "tv_domestic")
    );
    assert_eq!(tiles.tiles.len(), 6);
    assert!(
        sections[2..]
            .iter()
            .all(|s| s.layout == SectionLayout::Posters && s.list.is_some())
    );
}

#[test]
fn movie_list_pagination() {
    let f = fixtures();
    let page = block_on(list(&douban(), services(&f), "movie_top250", 1)).unwrap();
    assert_eq!(page.items.len(), 20);
    assert!(page.has_more);
    let first = &page.items[0];
    assert_eq!(
        (first.id.as_str(), first.kind, first.title.as_str()),
        ("movie/1292052", MediaKind::Movie, "肖申克的救赎")
    );
    assert_eq!(first.rating, Some(9.7));
    assert_eq!(first.year.as_deref(), Some("1994"));
    assert!(
        first
            .poster
            .as_deref()
            .unwrap()
            .contains("/view/photo/m_ratio_poster/public/")
    );
    assert!(
        first
            .backdrop
            .as_deref()
            .unwrap()
            .contains("/view/photo/l/public/")
    );
    block_on(list(&douban(), services(&f), "movie_top250", 3)).unwrap();
    assert!(
        f.requests.borrow()[1]
            .ends_with("/subject_collection/movie_top250/items?start=40&count=20")
    );
}

#[test]
fn tv_list_without_score_has_no_rating() {
    let page = block_on(list(&douban(), services(&fixtures()), "tv_hot", 1)).unwrap();
    let first = &page.items[0];
    assert_eq!(
        (first.id.as_str(), first.kind),
        ("tv/35235320", MediaKind::Tv)
    );
    assert_eq!(first.rating, None);
    assert_eq!(first.subtitle.as_deref(), Some("更新至12集"));
}

#[test]
fn list_with_only_cover_has_posters() {
    // The entries of "in theaters" and "Douban popular" have no pic, their posters being in cover.url
    let page = block_on(list(&douban(), services(&fixtures()), "movie_showing", 1)).unwrap();
    assert!(!page.items.is_empty());
    assert!(page.items.iter().all(|m| {
        m.poster
            .as_deref()
            .is_some_and(|p| p.contains("/m_ratio_poster/public/p"))
    }));
}

#[test]
fn unknown_list_is_an_error() {
    let e = block_on(list(&douban(), services(&fixtures()), "nope", 1)).unwrap_err();
    assert!(e.to_string().contains("HTTP 404"), "{e}");
}

#[test]
fn movie_detail() {
    let d = block_on(detail(&douban(), services(&fixtures()), "movie/1292052"))
        .unwrap()
        .unwrap();
    assert_eq!(d.media.title, "肖申克的救赎");
    assert_eq!(
        d.media.original_title.as_deref(),
        Some("The Shawshank Redemption")
    );
    assert!(
        d.media
            .overview
            .as_deref()
            .unwrap()
            .starts_with("一场谋杀案")
    );
    assert_eq!(d.genres, ["剧情", "犯罪"]);
    assert_eq!(d.countries, ["美国"]);
    assert_eq!(d.runtime.as_deref(), Some("142分钟"));
    assert_eq!(d.episode_count, None);
    assert_eq!(d.directors[0].name, "弗兰克·德拉邦特");
    assert_eq!(d.directors[0].role, None);
    // For matching playback sources: the aliases lose their region tags and the Douban id is there
    assert_eq!(
        d.aliases,
        [
            "月黑高飞",
            "刺激1995",
            "地狱诺言",
            "铁窗岁月",
            "消香克的救赎"
        ]
    );
    assert_eq!(d.ids.get("douban").map(String::as_str), Some("1292052"));
    assert_eq!(d.cast[0].name, "蒂姆·罗宾斯");
    assert_eq!(d.cast[0].role.as_deref(), Some("安迪·杜佛兰 Andy Dufresne"));
    assert!(d.cast[0].avatar.is_some());
    // Only landscape images are kept and a signed small one is rewritten into the normal large URL
    assert_eq!(d.backdrops.len(), 2);
    assert!(
        d.backdrops
            .iter()
            .all(|u| u.starts_with("https://img3.doubanio.com/view/photo/l/public/p"))
    );
    assert_eq!(d.media.backdrop.as_ref(), d.backdrops.first());
    // The detail body: a "facts" group inserted between the built-in sections
    let order: Vec<_> = d
        .sections
        .iter()
        .map(|s| (s.id.as_str(), s.builtin))
        .collect();
    assert_eq!(
        order,
        [
            ("overview", Some(BuiltinSection::Overview)),
            ("people", Some(BuiltinSection::People)),
            ("facts", None),
            ("stills", Some(BuiltinSection::Stills)),
            ("related", Some(BuiltinSection::Related)),
        ]
    );
    let facts: Vec<_> = d.sections[2]
        .facts
        .iter()
        .map(|f| (f.label.as_str(), f.value.as_str()))
        .collect();
    assert_eq!(
        facts,
        [
            ("又名", "月黑高飞(港) / 刺激1995(台) / 地狱诺言"),
            ("上映日期", "2026-08-28(中国大陆)"),
            ("语言", "英语")
        ]
    );
}

#[test]
fn tv_detail_survives_failed_credits_and_photos() {
    let d = block_on(detail(&douban(), services(&fixtures()), "tv/35235320"))
        .unwrap()
        .unwrap();
    assert_eq!(
        (d.media.kind, d.media.title.as_str()),
        (MediaKind::Tv, "两京十五日")
    );
    assert_eq!(d.episode_count, Some(26));
    assert!(d.cast.is_empty() && d.backdrops.is_empty());
    assert_eq!(d.sections[2].facts[1].label, "首播");
}

#[test]
fn missing_or_invalid_detail_is_none() {
    assert!(
        block_on(detail(&douban(), services(&fixtures()), "movie/1"))
            .unwrap()
            .is_none()
    );
    assert!(
        block_on(detail(&douban(), services(&fixtures()), "book/1"))
            .unwrap()
            .is_none()
    );
    assert!(
        block_on(detail(&douban(), services(&fixtures()), "movie/abc"))
            .unwrap()
            .is_none()
    );
}

#[test]
fn search_finds_movies_and_shows() {
    let f = fixtures();
    let page = block_on(search(&douban(), services(&f), " 霸王别姬 ", 1)).unwrap();
    assert_eq!(page.items[0].title, "霸王别姬");
    assert_eq!(page.items[0].id, "movie/1291546");
    assert_eq!(page.items[1].kind, MediaKind::Tv);
    assert_eq!(
        page.items[0].poster.as_deref(),
        Some("https://img3.doubanio.com/view/photo/m_ratio_poster/public/p2911205318.jpg")
    );
    assert!(f.requests.borrow()[0].contains("q=%E9%9C%B8%E7%8E%8B%E5%88%AB%E5%A7%AC&start=0"));
    // An empty keyword does not call the plugin
    let f = fixtures();
    assert!(
        block_on(search(&douban(), services(&f), "  ", 1))
            .unwrap()
            .items
            .is_empty()
    );
    assert!(f.requests.borrow().is_empty());
}

#[test]
fn related_recommendations() {
    let f = fixtures();
    let items = block_on(related(&douban(), services(&f), "movie/1292052")).unwrap();
    assert_eq!(items.len(), 20);
    assert!(
        items
            .iter()
            .all(|m| m.kind == MediaKind::Movie && m.id.starts_with("movie/"))
    );
    assert!(items.iter().all(|m| m.poster.is_some()));
    assert!(items.iter().all(|m| m.id != "movie/1292052"));
    assert!(f.requests.borrow()[0].ends_with("/movie/1292052/recommendations"));
    let tv = block_on(related(&douban(), services(&f), "tv/35235320")).unwrap();
    assert!(!tv.is_empty() && tv.iter().all(|m| m.kind == MediaKind::Tv));
    // No recommendations (404) and an invalid id: empty, without an error
    assert!(
        block_on(related(&douban(), services(&f), "tv/1"))
            .unwrap()
            .is_empty()
    );
    assert!(
        block_on(related(&douban(), services(&f), "book/1"))
            .unwrap()
            .is_empty()
    );
}

#[test]
fn plugin_without_related_export_recommends_nothing() {
    let src = custom("export const catalog = { home() { return []; } };");
    assert!(
        block_on(related(&ext(&src), services(&fixtures()), "x"))
            .unwrap()
            .is_empty()
    );
    // Exported but returning something other than an array: an error
    let src = custom("export const catalog = { related() { return {}; } };");
    assert!(block_on(related(&ext(&src), services(&fixtures()), "x")).is_err());
}

const HEAD: &str = "// ==NTVPlugin==\n// @id t\n// @name 测试\n// @version 1\n// @api 2\n// @provides catalog\n// ==/NTVPlugin==\n";

fn custom(body: &str) -> String {
    format!("{HEAD}{body}")
}

#[test]
fn plugin_items_are_normalized_leniently() {
    let src = custom(
        r#"export const catalog = { list() { return { hasMore: true, items: [
            { id: 1, kind: "Movie", title: " 片 ", year: 2020, rating: 0, poster: "", originalTitle: "片" },
            { id: "2", kind: "anime", title: "类型不认识" },
            { id: "3", kind: "tv" },
            "不是对象",
            { id: "4", kind: "tv", title: "剧", rating: 8.5 },
        ] }; } };"#,
    );
    let page = block_on(list(&ext(&src), services(&fixtures()), "x", 1)).unwrap();
    assert!(page.has_more);
    let ids: Vec<_> = page.items.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(ids, ["1", "4"]);
    let m = &page.items[0];
    assert_eq!(
        (m.kind, m.title.as_str(), m.year.as_deref()),
        (MediaKind::Movie, "片", Some("2020"))
    );
    assert_eq!(
        (m.rating, m.poster.as_deref(), m.original_title.as_deref()),
        (None, None, None)
    );
}

#[test]
fn plugin_home_sections_are_normalized_leniently() {
    let src = custom(
        r#"export const catalog = { home() { return [
            { id: 1, title: " 热门 ", layout: "hero", list: "hot" },
            { id: " ", title: "没有 id", list: "x" },
            { id: "x", title: "", list: "x" },
            { id: "y", title: "分类", layout: "tiles", items: [{ title: "剧", icon: " tv ", list: "tv" }] },
            { id: "z", title: "排布不认识", layout: "carousel", list: "z" },
        ]; } };"#,
    );
    let sections = block_on(home(&ext(&src), services(&fixtures()))).unwrap();
    let got: Vec<_> = sections
        .iter()
        .map(|s| (s.id.as_str(), s.title.as_str(), s.layout))
        .collect();
    assert_eq!(
        got,
        [
            ("1", "热门", SectionLayout::Hero),
            ("y", "分类", SectionLayout::Tiles),
            ("z", "排布不认识", SectionLayout::Posters),
        ]
    );
    assert_eq!(sections[1].tiles[0].icon.as_deref(), Some("tv"));
}

#[test]
fn detail_sections_default_when_missing_or_not_array() {
    for sections in ["", "sections: 3,"] {
        let src = custom(&format!(
            r#"export const catalog = {{ detail(id) {{ return {{ id, kind: "movie", title: "片", {sections} }}; }} }};"#
        ));
        let d = block_on(detail(&ext(&src), services(&fixtures()), "1"))
            .unwrap()
            .unwrap();
        let ids: Vec<_> = d.sections.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(
            ids,
            ["overview", "people", "stills", "related"],
            "{sections}"
        );
    }
    // An empty array written: the body has no sections
    let src = custom(
        r#"export const catalog = { detail(id) { return { id, kind: "movie", title: "片", sections: [] }; } };"#,
    );
    let d = block_on(detail(&ext(&src), services(&fixtures()), "1"))
        .unwrap()
        .unwrap();
    assert!(d.sections.is_empty());
}

#[test]
fn malformed_return_value_is_an_error() {
    let e = block_on(list(
        &ext(&custom("export const catalog = { list() { return []; } };")),
        services(&fixtures()),
        "x",
        1,
    ))
    .unwrap_err();
    assert_eq!(
        e,
        PluginError::Invalid("list 应返回 { items, hasMore }".to_owned())
    );
    let e = block_on(home(
        &ext(&custom("export const catalog = { home() { return {}; } };")),
        services(&fixtures()),
    ))
    .unwrap_err();
    assert!(e.to_string().contains("home 应返回数组"));
    let e = block_on(detail(
        &ext(&custom(
            "export const catalog = { detail() { return { id: 1 }; } };",
        )),
        services(&fixtures()),
        "1",
    ))
    .unwrap_err();
    assert!(e.to_string().starts_with("插件返回的数据无效"), "{e}");
    let e = block_on(home(
        &ext("export const catalog = { home() {} };"),
        services(&fixtures()),
    ))
    .unwrap_err();
    assert!(matches!(e, PluginError::Manifest(_)));
}

#[test]
fn hosts_outside_the_manifest_are_refused() {
    let src = custom(
        r#"export const catalog = { async home() { await http.get("https://m.douban.com/x"); return []; } };"#,
    );
    let f = fixtures();
    let e = block_on(home(&ext(&src), services(&f))).unwrap_err();
    assert!(e.to_string().contains("不在插件声明的域名内"));
    assert!(f.requests.borrow().is_empty());
}

#[test]
fn only_declared_config_is_passed() {
    let src = "// ==NTVPlugin==
// @id t
// @name 测试
// @version 1
// @api 2
// @provides catalog
// @setting TOKEN secret 令牌
// @setting EMPTY text?
// @setting FLAG bool 开关
// @setting MODE select 模式
// @option MODE a
// @option MODE b
// ==/NTVPlugin==
        export const catalog = { home() { return [{ id: \"a\", list: \"a\", title: [config.TOKEN, config.EMPTY ?? \"-\", config.OTHER ?? \"-\", config.FLAG, config.MODE].join(\"|\") }]; } };";
    let mut plugin = ext(src);
    plugin.config = BTreeMap::from(
        [
            ("TOKEN", " k "),
            ("EMPTY", "  "),
            ("OTHER", "x"),
            ("MODE", "b"),
        ]
        .map(|(k, v)| (k.to_owned(), v.to_owned())),
    );
    let sections = block_on(home(&plugin, services(&fixtures()))).unwrap();
    // An unfilled switch is false; choices follow the stored value
    assert_eq!(sections[0].title, "k|-|-|false|b");
}
