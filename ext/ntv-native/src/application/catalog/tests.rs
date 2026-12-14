//! Tests for media library use cases running the built-in Douban plugin on recorded fixtures.

use std::{cell::RefCell, rc::Rc};

use super::{detail, home, list, related, search};
use crate::{
    application::{builtins, runtime::PluginError},
    domain::{BuiltinSection, MediaKind, PluginManifest, SectionLayout},
    infrastructure::{
        http::{Reply, Request},
        script::{FetchFuture, Fetcher, Services, block_on},
    },
    test_support::{builtin, facts_of, fixture, plugin},
};

const API: &str = "https://m.douban.com/rexxar/api/v2";
const HEAD: &str = "// ==NTVPlugin==\n// @id t\n// @name 测试\n// @version 1\n// @api 2\n// @provides catalog\n// ==/NTVPlugin==\n";

#[derive(Default)]
struct Fixtures(RefCell<Vec<String>>);

impl Fetcher for Fixtures {
    fn send(&self, request: Request) -> FetchFuture {
        self.0.borrow_mut().push(request.url.clone());
        assert!(request.headers.iter().any(|(k, _)| k == "Referer"));
        let path = request
            .url
            .strip_prefix(API)
            .unwrap_or(&request.url)
            .split('?')
            .next()
            .unwrap_or("");
        let file = match path {
            "/subject_collection/movie_top250/items" => Some("collection-movie_top250"),
            "/subject_collection/tv_hot/items" => Some("collection-tv_hot"),
            "/subject_collection/movie_showing/items" => Some("collection-movie_showing"),
            "/movie/1292052" => Some("movie-1292052"),
            "/movie/1292052/celebrities" => Some("movie-1292052-celebrities"),
            "/movie/1292052/photos" => Some("movie-1292052-photos"),
            "/movie/1292052/rating" => Some("movie-1292052-rating"),
            "/movie/1292052/awards" => Some("movie-1889243-awards"),
            "/movie/1292052/interests" => Some("movie-1292052-interests"),
            "/tv/35235320" => Some("tv-35235320"),
            "/tv/35235320/seasons" => Some("tv-25853071-seasons"),
            "/movie/recommend" => Some("recommend-movie-scifi"),
            "/tv/recommend" => Some("recommend-tv-domestic"),
            "/search/movie" => Some("search-movie"),
            "/movie/1292052/recommendations" => Some("movie-1292052-recommendations"),
            "/tv/35235320/recommendations" => Some("tv-35235320-recommendations"),
            _ => None,
        };
        let reply = file.map_or_else(
            || Reply {
                status: 404,
                ..Default::default()
            },
            |name| Reply::text(fixture(&format!("douban/{name}.json"))),
        );
        Box::pin(async move { Ok(reply) })
    }
}

fn douban() -> crate::PluginRef {
    builtin("douban", &[])
}

fn custom(body: &str) -> crate::PluginRef {
    plugin(format!("{HEAD}{body}"), &[])
}

fn services() -> (Rc<Fixtures>, Services) {
    let f = Rc::new(Fixtures::default());
    let s = Services::with_fetcher(f.clone());
    (f, s)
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
    let (_, s) = services();
    let sections = block_on(home(&douban(), s)).unwrap();
    assert_eq!(sections.len(), 17);
    assert_eq!(
        (
            sections[0].id.as_str(),
            sections[0].layout,
            sections[0].list.as_deref()
        ),
        (
            "movie_real_time_hotest",
            SectionLayout::Hero,
            Some("movie_real_time_hotest")
        )
    );
    let movie_tiles = &sections[1];
    assert_eq!(
        (
            movie_tiles.title.as_str(),
            movie_tiles.layout,
            movie_tiles.tiles.len()
        ),
        ("电影分类", SectionLayout::Tiles, 8)
    );
    assert_eq!(
        (
            movie_tiles.tiles[0].title.as_str(),
            movie_tiles.tiles[0].icon.as_deref(),
            movie_tiles.tiles[0].list.as_str()
        ),
        ("动作", Some("bolt"), "rec:movie:action")
    );
    let tv_tiles = &sections[4];
    assert_eq!(
        (
            tv_tiles.title.as_str(),
            tv_tiles.layout,
            tv_tiles.tiles.len()
        ),
        ("剧集分类", SectionLayout::Tiles, 8)
    );
    assert_eq!(
        (
            tv_tiles.tiles[0].title.as_str(),
            tv_tiles.tiles[0].icon.as_deref(),
            tv_tiles.tiles[0].list.as_str()
        ),
        ("国产剧", Some("tv"), "rec:tv:domestic")
    );
    assert!(
        sections[2..4]
            .iter()
            .chain(sections[5..].iter())
            .all(|s| s.layout == SectionLayout::Posters && s.list.is_some())
    );
}

#[test]
fn recommend_category_list_filters_charts_and_paginates() {
    let (f, s) = services();
    let movies = block_on(list(&douban(), s.clone(), "rec:movie:scifi", 1)).unwrap();
    // Fixture has 5 items: index 0 is a `"chart"` banner and items 1..5 are real movies.
    assert_eq!((movies.items.len(), movies.has_more), (4, true));
    assert!(movies.items.iter().all(|m| m.kind == MediaKind::Movie));
    assert_eq!(movies.items[0].title, "流浪地球");
    assert!(
        movies.items[0]
            .overview
            .as_deref()
            .is_some_and(|o| !o.is_empty())
    );
    assert!(f.0.borrow()[0].contains("/movie/recommend?"));

    let shows = block_on(list(&douban(), s, "rec:tv:domestic", 2)).unwrap();
    assert_eq!((shows.items.len(), shows.has_more), (5, true));
    assert!(shows.items.iter().all(|m| m.kind == MediaKind::Tv));
    assert!(f.0.borrow()[1].contains("/tv/recommend?"));
    assert!(f.0.borrow()[1].contains("start=20&count=20"));
}

#[test]
fn movie_list_pagination() {
    let (f, s) = services();
    let page = block_on(list(&douban(), s.clone(), "movie_top250", 1)).unwrap();
    assert_eq!((page.items.len(), page.has_more), (20, true));
    let first = &page.items[0];
    assert_eq!(
        (
            first.id.as_str(),
            first.kind,
            first.title.as_str(),
            first.rating,
            first.year.as_deref()
        ),
        (
            "movie/1292052",
            MediaKind::Movie,
            "肖申克的救赎",
            Some(9.7),
            Some("1994")
        )
    );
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
    block_on(list(&douban(), s, "movie_top250", 3)).unwrap();
    assert!(f.0.borrow()[1].ends_with("/subject_collection/movie_top250/items?start=40&count=20"));
}

#[test]
fn tv_list_without_score_has_no_rating() {
    let (_, s) = services();
    let page = block_on(list(&douban(), s, "tv_hot", 1)).unwrap();
    let first = &page.items[0];
    assert_eq!(
        (
            first.id.as_str(),
            first.kind,
            first.rating,
            first.subtitle.as_deref()
        ),
        ("tv/35235320", MediaKind::Tv, None, Some("更新至12集"))
    );
}

#[test]
fn list_with_only_cover_has_posters() {
    let (_, s) = services();
    let page = block_on(list(&douban(), s, "movie_showing", 1)).unwrap();
    assert!(!page.items.is_empty());
    assert!(page.items.iter().all(|m| {
        m.poster
            .as_deref()
            .is_some_and(|p| p.contains("/m_ratio_poster/public/p"))
    }));
}

#[test]
fn unknown_list_is_an_error() {
    let (_, s) = services();
    let e = block_on(list(&douban(), s, "nope", 1)).unwrap_err();
    assert!(e.to_string().contains("HTTP 404"), "{e}");
}

#[test]
fn movie_detail() {
    let (_, s) = services();
    let d = block_on(detail(&douban(), s, "movie/1292052"))
        .unwrap()
        .unwrap();
    assert_eq!(
        (
            d.media.title.as_str(),
            d.media.original_title.as_deref(),
            d.runtime.as_deref(),
            d.episode_count
        ),
        (
            "肖申克的救赎",
            Some("The Shawshank Redemption"),
            Some("142分钟"),
            None
        )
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
    assert_eq!(
        (d.directors[0].name.as_str(), d.directors[0].role.as_deref()),
        ("弗兰克·德拉邦特", None)
    );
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
    assert_eq!(d.cast.len(), 10);
    assert_eq!(
        (
            d.cast[0].name.as_str(),
            d.cast[0].role.as_deref(),
            d.cast[0].avatar.is_some()
        ),
        ("蒂姆·罗宾斯", Some("安迪·杜佛兰 Andy Dufresne"), true)
    );
    assert_eq!(d.backdrops.len(), 2);
    assert!(
        d.backdrops
            .iter()
            .all(|u| u.starts_with("https://img3.doubanio.com/view/photo/l/public/p"))
    );
    assert_eq!(d.media.backdrop.as_ref(), d.backdrops.first());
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
            ("awards", None),
            ("collections", None),
            ("comments", None),
            ("stills", Some(BuiltinSection::Stills)),
            ("related", Some(BuiltinSection::Related)),
        ]
    );
    assert_eq!(
        facts_of(&d.sections[2]),
        [
            ("原名", "The Shawshank Redemption"),
            ("评价热度", "336.8 万人评分 · 581.1 万看过 · 52.4 万想看"),
            ("口碑排名", "好于 99% 剧情片 / 好于 99% 犯罪片"),
            ("榜单荣誉", "豆瓣电影Top250 第1名"),
            ("上映日期", "2026-08-28(中国大陆)"),
            ("语言", "英语"),
            (
                "又名",
                "月黑高飞(港) / 刺激1995(台) / 地狱诺言 / 铁窗岁月 / 消香克的救赎"
            ),
            ("标签", "犯罪 / 越狱 / 励志 / 信念"),
        ]
    );
    let awards = &d.sections[3];
    assert_eq!(
        (awards.title.as_str(), awards.layout, awards.facts.len()),
        ("获奖记录", SectionLayout::Facts, 3)
    );
    assert_eq!(awards.facts[0].label, "第87届奥斯卡金像奖");
    assert!(awards.facts[0].value.starts_with("最佳视觉效果（获奖）"));

    let collections = &d.sections[4];
    assert_eq!(
        (
            collections.title.as_str(),
            collections.layout,
            collections.tiles.len()
        ),
        ("所属榜单", SectionLayout::Tiles, 4)
    );
    assert_eq!(collections.tiles[0].list, "movie_top250");
    assert_eq!(collections.tiles[1].list, "film_genre_46");

    let comments = &d.sections[5];
    assert_eq!(
        (
            comments.title.as_str(),
            comments.layout,
            comments.facts.len()
        ),
        ("热门短评", SectionLayout::Facts, 3)
    );
    assert_eq!(comments.facts[0].label, "如小果\n★★★★★");
    assert!(comments.facts[0].value.contains("希望让你重获自由"));
}

#[test]
fn tv_detail_survives_failed_optional_endpoints_and_includes_seasons() {
    let (_, s) = services();
    let d = block_on(detail(&douban(), s, "tv/35235320"))
        .unwrap()
        .unwrap();
    assert_eq!(
        (d.media.kind, d.media.title.as_str(), d.episode_count),
        (MediaKind::Tv, "两京十五日", Some(26))
    );
    // Falls back to inline subject directors/actors when `/celebrities` returns 404.
    assert_eq!(d.directors.len(), 1);
    assert_eq!(d.directors[0].name, "张黎");
    assert_eq!(d.cast.len(), 10);
    assert_eq!(d.cast[0].name, "成毅");
    assert!(d.backdrops.is_empty());

    let seasons = d.sections.iter().find(|s| s.id == "seasons").unwrap();
    assert_eq!(
        (seasons.title.as_str(), seasons.layout, seasons.media.len()),
        ("其他季", SectionLayout::Posters, 2)
    );
    assert_eq!(seasons.media[0].id, "tv/34937650");

    let facts = d.sections.iter().find(|s| s.id == "facts").unwrap();
    assert_eq!(
        facts_of(facts),
        [
            ("评价热度", "暂无评分"),
            ("榜单荣誉", "豆瓣2026最值得期待剧集 第8名 / 热门电视 第2名"),
            ("播出进度", "更新至12集"),
            ("单集片长", "45分钟"),
            ("首播", "2026-11-20(中国大陆)"),
            ("语言", "汉语普通话"),
            ("又名", "River of No Return"),
        ]
    );
}

#[test]
fn missing_or_invalid_detail_is_none() {
    for id in ["movie/1", "book/1", "movie/abc"] {
        let (_, s) = services();
        assert!(
            block_on(detail(&douban(), s, id)).unwrap().is_none(),
            "{id}"
        );
    }
}

#[test]
fn search_finds_movies_and_shows() {
    let (f, s) = services();
    let page = block_on(search(&douban(), s, " 霸王别姬 ", 1)).unwrap();
    assert_eq!(
        (
            page.items[0].title.as_str(),
            page.items[0].id.as_str(),
            page.items[1].kind
        ),
        ("霸王别姬", "movie/1291546", MediaKind::Tv)
    );
    assert_eq!(
        page.items[0].poster.as_deref(),
        Some("https://img3.doubanio.com/view/photo/m_ratio_poster/public/p2911205318.jpg")
    );
    assert!(f.0.borrow()[0].contains("q=%E9%9C%B8%E7%8E%8B%E5%88%AB%E5%A7%AC&start=0"));
    let (f, s) = services();
    assert!(
        block_on(search(&douban(), s, "  ", 1))
            .unwrap()
            .items
            .is_empty()
    );
    assert!(f.0.borrow().is_empty());
}

#[test]
fn related_recommendations() {
    let (f, s) = services();
    let items = block_on(related(&douban(), s.clone(), "movie/1292052")).unwrap();
    assert_eq!(items.len(), 20);
    assert!(items.iter().all(|m| {
        m.kind == MediaKind::Movie
            && m.id.starts_with("movie/")
            && m.poster.is_some()
            && m.id != "movie/1292052"
    }));
    assert!(f.0.borrow()[0].ends_with("/movie/1292052/recommendations"));
    let tv = block_on(related(&douban(), s.clone(), "tv/35235320")).unwrap();
    assert!(!tv.is_empty() && tv.iter().all(|m| m.kind == MediaKind::Tv));
    for id in ["tv/1", "book/1"] {
        assert!(
            block_on(related(&douban(), s.clone(), id))
                .unwrap()
                .is_empty()
        );
    }
}

#[test]
fn plugin_without_related_export_recommends_nothing() {
    let p = custom("export const catalog = { home() { return []; } };");
    assert!(
        block_on(related(&p, Services::offline(), "x"))
            .unwrap()
            .is_empty()
    );
    let bad = custom("export const catalog = { related() { return {}; } };");
    assert!(block_on(related(&bad, Services::offline(), "x")).is_err());
}

#[test]
fn plugin_items_are_normalized_leniently() {
    let p = custom(
        r#"export const catalog = { list() { return { hasMore: true, items: [
            { id: 1, kind: "Movie", title: " 片 ", year: 2020, rating: 0, poster: "", originalTitle: "片" },
            { id: "2", kind: "anime", title: "类型不认识" },
            { id: "3", kind: "tv" },
            "不是对象",
            { id: "4", kind: "tv", title: "剧", rating: 8.5 },
        ] }; } };"#,
    );
    let page = block_on(list(&p, Services::offline(), "x", 1)).unwrap();
    assert!(page.has_more);
    assert_eq!(
        page.items.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        ["1", "4"]
    );
    let m = &page.items[0];
    assert_eq!(
        (
            m.kind,
            m.title.as_str(),
            m.year.as_deref(),
            m.rating,
            m.poster.as_deref(),
            m.original_title.as_deref()
        ),
        (MediaKind::Movie, "片", Some("2020"), None, None, None)
    );
}

#[test]
fn plugin_home_sections_are_normalized_leniently() {
    let p = custom(
        r#"export const catalog = { home() { return [
            { id: 1, title: " 热门 ", layout: "hero", list: "hot" },
            { id: " ", title: "没有 id", list: "x" },
            { id: "x", title: "", list: "x" },
            { id: "y", title: "分类", layout: "tiles", items: [{ title: "剧", icon: " tv ", list: "tv" }] },
            { id: "z", title: "排布不认识", layout: "carousel", list: "z" },
        ]; } };"#,
    );
    let sections = block_on(home(&p, Services::offline())).unwrap();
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
        let p = custom(&format!(
            r#"export const catalog = {{ detail(id) {{ return {{ id, kind: "movie", title: "片", {sections} }}; }} }};"#
        ));
        let d = block_on(detail(&p, Services::offline(), "1"))
            .unwrap()
            .unwrap();
        let ids: Vec<_> = d.sections.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(
            ids,
            ["overview", "people", "stills", "related"],
            "{sections}"
        );
    }
    let p = custom(
        r#"export const catalog = { detail(id) { return { id, kind: "movie", title: "片", sections: [] }; } };"#,
    );
    assert!(
        block_on(detail(&p, Services::offline(), "1"))
            .unwrap()
            .unwrap()
            .sections
            .is_empty()
    );
}

#[test]
fn malformed_return_value_is_an_error() {
    let e = block_on(list(
        &custom("export const catalog = { list() { return []; } };"),
        Services::offline(),
        "x",
        1,
    ))
    .unwrap_err();
    assert_eq!(
        e,
        PluginError::Invalid("list 应返回 { items, hasMore }".to_owned())
    );
    let e = block_on(home(
        &custom("export const catalog = { home() { return {}; } };"),
        Services::offline(),
    ))
    .unwrap_err();
    assert!(e.to_string().contains("home 应返回数组"));
    let e = block_on(detail(
        &custom("export const catalog = { detail() { return { id: 1 }; } };"),
        Services::offline(),
        "1",
    ))
    .unwrap_err();
    assert!(e.to_string().starts_with("插件返回的数据无效"), "{e}");
    let e = block_on(home(
        &plugin("export const catalog = { home() {} };", &[]),
        Services::offline(),
    ))
    .unwrap_err();
    assert!(matches!(e, PluginError::Manifest(_)));
}

#[test]
fn hosts_outside_the_manifest_are_refused() {
    let p = custom(
        r#"export const catalog = { async home() { await http.get("https://m.douban.com/x"); return []; } };"#,
    );
    let (f, s) = services();
    let e = block_on(home(&p, s)).unwrap_err();
    assert!(e.to_string().contains("不在插件声明的域名内"));
    assert!(f.0.borrow().is_empty());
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
    let p = plugin(
        src,
        &[
            ("TOKEN", " k "),
            ("EMPTY", "  "),
            ("OTHER", "x"),
            ("MODE", "b"),
        ],
    );
    let sections = block_on(home(&p, Services::offline())).unwrap();
    assert_eq!(sections[0].title, "k|-|-|false|b");
}
