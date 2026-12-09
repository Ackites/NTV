//! Tests for the built-in Apple CMS plugin (plugins/maccms.js): they run on response samples from real resource sites (tests/fixtures/maccms) without going online.
//! The samples come from six resource sites, named by their file prefixes (lz, ff, bf, hn, kk, gs); their host names are replaced
//! with reserved `.example` names.

use std::{
    cell::RefCell,
    collections::{BTreeMap, HashMap},
    rc::Rc,
};

use super::{detail, search, validate};
use crate::{
    application::{builtins, runtime::PluginRef},
    domain::{SourceDetail, SourceKind},
    infrastructure::{
        http::{HttpError, Reply, Request},
        script::{FetchFuture, Fetcher, Services, block_on},
    },
};

fn fixture(name: &str) -> String {
    let path = format!(
        "{}/tests/fixtures/maccms/{name}",
        env!("CARGO_MANIFEST_DIR")
    );
    std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("读取样本 {path} 失败：{e}"))
}

/// One answer of the fake resource site.
#[derive(Clone)]
enum Answer {
    /// 200 with a body (bytes, not necessarily UTF-8).
    Body(Vec<u8>),
    /// The HTTP status code.
    Status(u16),
    /// No answer in time.
    Timeout,
}

fn body(text: &str) -> Answer {
    Answer::Body(text.as_bytes().to_vec())
}

/// The fake resource site: it answers by the `ac` in the query string (an unknown ac gives a 404) and records the URLs requested.
#[derive(Default)]
struct Site {
    routes: HashMap<&'static str, Answer>,
    log: RefCell<Vec<String>>,
}

impl Site {
    fn new(routes: &[(&'static str, Answer)]) -> Rc<Self> {
        Rc::new(Self {
            routes: routes.iter().cloned().collect(),
            log: RefCell::default(),
        })
    }
}

impl Fetcher for Site {
    fn send(&self, request: Request) -> FetchFuture {
        self.log.borrow_mut().push(request.url.clone());
        let ac = request
            .url
            .split(['?', '&'])
            .find_map(|p| p.strip_prefix("ac="))
            .unwrap_or_default()
            .to_owned();
        let result = match self.routes.get(ac.as_str()) {
            Some(Answer::Body(bytes)) => Ok(Reply {
                status: 200,
                headers: Vec::new(),
                body: bytes.clone(),
            }),
            Some(Answer::Status(status)) => Ok(Reply {
                status: *status,
                ..Reply::default()
            }),
            Some(Answer::Timeout) => Err(HttpError::Timeout),
            None => Ok(Reply {
                status: 404,
                ..Reply::default()
            }),
        };
        Box::pin(async move { result })
    }
}

/// The built-in Apple CMS plugin with `api` as its API URL.
fn plugin(api: &str) -> PluginRef {
    PluginRef {
        source: builtins::script("maccms").to_owned(),
        config: BTreeMap::from([("api".to_owned(), api.to_owned())]),
        cancel: None,
        language: None,
    }
}

const API: &str = "https://a.com/api.php/provide/vod/";

fn services(site: &Rc<Site>) -> Services {
    Services::with_fetcher(site.clone())
}

/// With `ac=detail` returning the sample `name`, every work on the detail page (fetched by id one by one).
fn every_detail(name: &str) -> Vec<SourceDetail> {
    let site = Site::new(&[("detail", body(&fixture(name)))]);
    let ids: Vec<String> = block_on(search(&plugin(API), services(&site), "片", 1))
        .unwrap()
        .items
        .into_iter()
        .map(|i| i.id)
        .collect();
    assert!(!ids.is_empty(), "{name} 没有影片");
    ids.iter()
        .map(|id| {
            block_on(detail(&plugin(API), services(&site), id))
                .unwrap()
                .unwrap_or_else(|| panic!("{name} 取不到 {id}"))
        })
        .collect()
}

#[test]
fn json_search_pagination_and_numeric_strings() {
    let site = Site::new(&[("detail", body(&fixture("lz-search.json")))]);
    let page = block_on(search(&plugin(API), services(&site), "凡人 修仙", 1)).unwrap();
    assert_eq!(page.items.len(), 20);
    assert!(page.has_more);
    // The search is encoded as application/x-www-form-urlencoded
    assert_eq!(
        site.log.borrow()[0],
        "https://a.com/api.php/provide/vod/?ac=detail&wd=%E5%87%A1%E4%BA%BA+%E4%BF%AE%E4%BB%99&pg=1"
    );
    // ff: page and limit are strings
    for name in [
        "ff-list.json",
        "ff-detail-page.json",
        "kk-list.json",
        "hn-list.json",
    ] {
        let site = Site::new(&[("detail", body(&fixture(name)))]);
        assert!(
            block_on(search(&plugin(API), services(&site), "片", 1)).is_ok(),
            "{name}"
        );
    }
}

#[test]
fn search_results_carry_match_info() {
    let site = Site::new(&[("detail", body(&fixture("ff-search.json")))]);
    let items = block_on(search(&plugin(API), services(&site), "凡人", 1))
        .unwrap()
        .items;
    let by_title = |t: &str| items.iter().find(|i| i.title == t).unwrap();
    // A series: the "国产剧" category is a series carrying a Douban id and aliases, with the director before the actors
    let drama = by_title("凡人修仙传(剧版)");
    assert_eq!(drama.kind, Some(SourceKind::Tv));
    assert_eq!(
        drama.ids.get("douban").map(String::as_str),
        Some("35861087")
    );
    assert_eq!(drama.aliases, ["The Immortal Ascension"]);
    assert!(
        drama.people.contains(&"杨洋".to_owned()),
        "{:?}",
        drama.people
    );
    // Anime cannot be told apart as a series or a movie; "爱情片" is a movie; a Douban id of 0 counts as absent
    assert_eq!(by_title("凡人修仙传").kind, None);
    let film = by_title("凡人传之相忘江湖");
    assert_eq!((film.kind, film.ids.len()), (Some(SourceKind::Movie), 0));
    // Categories that are not the feature: extras, trailers and commentary are all `extra` (automatic matching does not pick them)
    let extras = r#"{"code":1,"page":1,"pagecount":1,"list":[
        {"vod_id":1,"vod_name":"片花絮","type_name":"花絮"},
        {"vod_id":2,"vod_name":"片预告","type_name":"预告片"},
        {"vod_id":3,"vod_name":"片解说","type_name":"电影解说"}]}"#;
    let site = Site::new(&[("detail", body(extras))]);
    let kinds: Vec<_> = block_on(search(&plugin(API), services(&site), "片", 1))
        .unwrap()
        .items
        .into_iter()
        .map(|i| i.kind)
        .collect();
    assert_eq!(kinds, [Some(SourceKind::Extra); 3]);
    // The separators between aliases: / and runs of spaces
    let site = Site::new(&[("detail", body(&fixture("ff-detail-page.json")))]);
    let items = block_on(search(&plugin(API), services(&site), "片", 1))
        .unwrap()
        .items;
    assert_eq!(
        items[0].aliases,
        [
            "冷淡的佐藤同學只對我撒嬌",
            "Shiotaiou no Satou-san ga Ore ni dake Amai",
            "The Cold Sato-san is Only Sweet to Me"
        ]
    );
}

#[test]
fn json_detail_puts_web_lines_last() {
    let all = every_detail("lz-detail-page.json");
    assert_eq!(all.len(), 20);
    for v in &all {
        assert_eq!(v.lines.len(), 2, "{}", v.item.title);
        assert_eq!(v.lines[0].name, "lzm3u8");
        assert!(v.lines[0].playable && v.lines[0].episodes.iter().all(|e| e.playable));
        assert_eq!(v.lines[1].name, "liangzi");
        assert!(!v.lines[1].playable);
    }
    assert!(all[0].item.poster.is_some());
}

#[test]
fn json_play_path_web_lines_go_last() {
    // hn: hnyun is a /play/xxx play page, originally before hnm3u8
    for v in every_detail("hn-detail-page.json")
        .iter()
        .filter(|v| !v.lines.is_empty())
    {
        assert_eq!(v.lines[0].name, "hnm3u8", "{}", v.item.title);
        assert!(v.lines[0].playable);
        assert!(v.lines.iter().any(|l| l.name == "hnyun" && !l.playable));
    }
    for v in every_detail("bf-detail-page.json") {
        assert!(
            v.lines.len() == 1 && v.lines[0].playable,
            "{}",
            v.item.title
        );
    }
}

#[test]
fn xml_list_and_detail() {
    let site = Site::new(&[("detail", body(&fixture("lz-list-xml.xml")))]);
    let page = block_on(search(&plugin(API), services(&site), "片", 1)).unwrap();
    assert_eq!(page.items.len(), 20);
    assert!(page.has_more);
    let first = &page.items[0];
    assert_eq!(
        (
            first.id.as_str(),
            first.title.as_str(),
            first.remarks.as_deref()
        ),
        ("159833", "冷淡的佐藤同学只对我撒娇", Some("更新至第08集"))
    );
    let site = Site::new(&[("detail", body(&fixture("lz-detail-xml.xml")))]);
    let v = block_on(detail(&plugin(API), services(&site), "159833"))
        .unwrap()
        .unwrap();
    assert!(
        v.item
            .poster
            .as_deref()
            .is_some_and(|p| p.ends_with(".webp"))
    );
    assert_eq!(v.lines[0].name, "lzm3u8");
    assert!(v.lines[0].playable);
    assert_eq!(v.lines[0].episodes.len(), 8);
    assert_eq!(v.lines[0].episodes[0].name, "第01集");
    assert_eq!(v.lines[1].name, "liangzi");
    assert!(!v.lines[1].playable);
}

#[test]
fn xmlsea_detail() {
    // gs (Ocean CMS): the episode names end with the line name
    for v in every_detail("gs-detail-xmlsea.xml")
        .iter()
        .filter(|v| !v.lines.is_empty())
    {
        assert!(v.lines[0].playable, "{}", v.item.title);
    }
}

#[test]
fn tolerates_messy_play_strings() {
    let page = r#"{"code":1,"page":1,"pagecount":1,"list":[{"vod_id":7,"vod_name":"片","vod_year":"0",
        "vod_play_from":"a$$$",
        "vod_play_url":" https://a.com/1.m3u8 ## $https://a.com/2.m3u8 #第3集$ $$$第1集$https://b.com/1.mp4#$$$HD$国语$//cdn.a.com/1.m3u8$gsm3u8"}]}"#;
    let site = Site::new(&[("detail", body(page))]);
    let v = block_on(detail(&plugin(API), services(&site), "7"))
        .unwrap()
        .unwrap();
    assert_eq!(v.item.year, None);
    let lines: Vec<_> = v
        .lines
        .iter()
        .map(|l| {
            let eps: Vec<_> = l
                .episodes
                .iter()
                .map(|e| (e.name.as_str(), e.url.as_str()))
                .collect();
            (l.name.as_str(), eps)
        })
        .collect();
    assert_eq!(
        lines,
        [
            (
                "a",
                vec![
                    ("第1集", "https://a.com/1.m3u8"),
                    ("第2集", "https://a.com/2.m3u8")
                ]
            ),
            ("线路2", vec![("第1集", "https://b.com/1.mp4")]),
            // The episode name holds a $, ends with the line name and omits the scheme
            ("线路3", vec![("HD$国语", "https://cdn.a.com/1.m3u8")]),
        ]
    );
}

#[test]
fn gbk_xml_and_long_numeric_ids() {
    // Huge numbers: snowflake ids; an old site's XML is GBK (the host's `http` decodes it by the XML declaration)
    let xml = "<?xml version=\"1.0\" encoding=\"gb2312\"?><rss version=\"5.1\"><list page=\"1\" pagecount=\"1\" pagesize=\"1\" recordcount=\"1\"><video><id>647857611424858373</id><name>凡人修仙传</name><dl><dd flag=\"m3u8\"><![CDATA[第1集$https://a.com/1.m3u8]]></dd></dl></video></list></rss>";
    let gbk = encoding_rs::GBK.encode(xml).0.into_owned();
    let site = Site::new(&[("detail", Answer::Body(gbk))]);
    let v = block_on(detail(&plugin(API), services(&site), "647857611424858373"))
        .unwrap()
        .unwrap();
    assert_eq!(v.item.title, "凡人修仙传");
    assert!(v.lines[0].playable);
    // A snowflake id written as a number in JSON keeps its precision too
    let json = r#"{"code":1,"page":1,"pagecount":1,"list":[{"vod_id":647857611424858373,"vod_name":"凡人修仙传","vod_play_url":"https://a.com/1.m3u8"}]}"#;
    let site = Site::new(&[("detail", body(json))]);
    let page = block_on(search(&plugin(API), services(&site), "凡人", 1)).unwrap();
    assert_eq!(page.items[0].id, "647857611424858373");
}

#[test]
fn unrecognized_or_error_responses() {
    let error = |text: &str| {
        let site = Site::new(&[("detail", body(text)), ("videolist", body(text))]);
        block_on(search(&plugin(API), services(&site), "片", 1))
            .unwrap_err()
            .to_string()
    };
    assert!(error("hello").contains("不是苹果 CMS 接口的响应：hello"));
    assert!(error("<html><body>502</body></html>").contains("不是苹果 CMS 接口的响应"));
    assert!(
        error("<!DOCTYPE html>\n<html><head><title>404</title></head></html>")
            .contains("不是苹果 CMS 接口的响应")
    );
    assert!(error("{\"code\":1,").contains("响应格式错误"));
    assert!(error("<rss><list>").contains("响应格式错误"));
    assert!(error(r#"{"code":0,"msg":"参数错误"}"#).contains("资源站返回错误：参数错误"));
    // A BOM and leading spaces are recognized too
    let site = Site::new(&[("detail", body("\u{feff}  {\"code\":1,\"list\":[]}"))]);
    assert!(
        block_on(search(&plugin(API), services(&site), "片", 1))
            .unwrap()
            .items
            .is_empty()
    );
}

const LIST: &str = r#"{"code":1,"page":1,"pagecount":1,"total":0,"list":[]}"#;
const ONE: &str = r#"{"code":1,"page":1,"pagecount":3,"list":[{"vod_id":7,"vod_name":"片7","vod_play_from":"m3u8","vod_play_url":"第1集$https://a.com/1.m3u8"}]}"#;

#[test]
fn validate_normalizes_url_and_refuses_sites_without_search() {
    let site = Site::new(&[("list", body(LIST)), ("detail", body(ONE))]);
    let config = block_on(validate(
        &plugin(" a.com/api.php/provide/vod/at/xml?ac=list "),
        services(&site),
    ))
    .unwrap()
    .unwrap();
    assert_eq!(config["api"], "http://a.com/api.php/provide/vod/");
    assert_eq!(
        site.log.borrow()[0],
        "http://a.com/api.php/provide/vod/?ac=list"
    );
    // Maotai: keyword search explicitly forbidden
    let forbid = r#"{"code":1002,"msg":"Current API forbids keyword search."}"#;
    let site = Site::new(&[("list", body(LIST)), ("detail", body(forbid))]);
    let e = block_on(validate(&plugin(API), services(&site)))
        .unwrap_err()
        .to_string();
    assert!(
        e.contains("资源站不支持按片名搜索（Current API forbids keyword search.）"),
        "{e}"
    );
}

#[test]
fn api_url_normalization() {
    let normalized = |input: &str| {
        let site = Site::new(&[("list", body(LIST)), ("detail", body(ONE))]);
        block_on(validate(&plugin(input), services(&site)))
            .map(|c| c.unwrap()["api"].clone())
            .map_err(|e| e.to_string())
    };
    let cases = [
        (
            "https://caiji.site62.example/api.php/provide/vod/at/josn/",
            "https://caiji.site62.example/api.php/provide/vod/",
        ),
        (
            "https://site69.example/api.php/provide/vod/at/xmlsea/",
            "https://site69.example/api.php/provide/vod/",
        ),
        (
            "https://site40.example/api.php/provide/vod/from/hhm3u8/at/xml",
            "https://site40.example/api.php/provide/vod/from/hhm3u8/",
        ),
        (
            "  https://cj.site66.example/api.php/provide/vod/?ac=list  ",
            "https://cj.site66.example/api.php/provide/vod/",
        ),
        (
            "https://site68.example/api.php/provide/vod",
            "https://site68.example/api.php/provide/vod/",
        ),
        (
            "HTTPS://site42.example/provide/vod/",
            "https://site42.example/provide/vod/",
        ),
    ];
    for (input, expected) in cases {
        assert_eq!(normalized(input).as_deref(), Ok(expected), "{input}");
    }
    for (input, message) in [
        ("ftp://a.com/vod/", "必须以 http:// 或 https:// 开头"),
        ("https:///api.php", "缺少域名"),
        ("https://a b.com/", "缺少域名"),
    ] {
        let e = normalized(input).unwrap_err();
        assert!(e.contains(message), "{input} -> {e}");
    }
}

#[test]
fn falls_back_to_videolist_without_detail() {
    // Web pages and HTTP errors both fall back to videolist
    for first in [body("<html>首页</html>"), Answer::Status(500)] {
        let site = Site::new(&[("detail", first), ("videolist", body(ONE))]);
        let v = block_on(detail(&plugin(API), services(&site), "7"))
            .unwrap()
            .unwrap();
        assert_eq!(v.item.id, "7");
        assert_eq!(site.log.borrow().len(), 2);
    }
    // Network failures, timeouts and errors the API states explicitly are not retried
    for first in [Answer::Timeout, body(r#"{"code":0,"msg":"维护中"}"#)] {
        let site = Site::new(&[("detail", first), ("videolist", body(ONE))]);
        assert!(block_on(detail(&plugin(API), services(&site), "7")).is_err());
        assert_eq!(site.log.borrow().len(), 1);
    }
}

#[test]
fn detail_picks_only_the_requested_work() {
    let page = |ids: &[&str]| {
        let list: Vec<String> = ids
            .iter()
            .map(|id| format!(r#"{{"vod_id":"{id}","vod_name":"片{id}","vod_play_url":"https://a.com/{id}.m3u8"}}"#))
            .collect();
        format!(r#"{{"code":1,"list":[{}]}}"#, list.join(","))
    };
    let got = |ids: &[&str]| {
        let site = Site::new(&[("detail", body(&page(ids)))]);
        block_on(detail(&plugin(API), services(&site), "7"))
            .unwrap()
            .map(|v| v.item.id)
    };
    assert_eq!(got(&["7"]).as_deref(), Some("7"));
    // A single returned work is taken (a few sites write ids differently, with a leading zero)
    assert_eq!(got(&["07"]).as_deref(), Some("07"));
    // `ids` ignored and a whole page returned: the one with the same id is taken; without one no other video stands in
    assert_eq!(got(&["1", "7", "9"]).as_deref(), Some("7"));
    assert_eq!(got(&["1", "9"]), None);
    assert_eq!(got(&[]), None);
}

#[test]
fn missing_api_url() {
    let site = Site::new(&[]);
    let p = PluginRef {
        config: BTreeMap::new(),
        ..plugin(API)
    };
    let e = block_on(search(&p, services(&site), "片", 1))
        .unwrap_err()
        .to_string();
    assert!(e.contains("请填写接口地址"), "{e}");
}

#[test]
fn detail_after_search_with_lines_sends_no_request() {
    let site = Site::new(&[("detail", body(&fixture("lz-search.json")))]);
    let services = services(&site);
    let page = block_on(search(&plugin(API), services.clone(), "片", 1)).unwrap();
    let id = page.items[0].id.clone();
    let cached = block_on(detail(&plugin(API), services.clone(), &id))
        .unwrap()
        .unwrap();
    assert_eq!(site.log.borrow().len(), 1, "只有搜索那一次请求");
    assert!(!cached.lines.is_empty());
    // The same as fetching the detail for real
    let fresh = block_on(detail(&plugin(API), self::services(&site), &id))
        .unwrap()
        .unwrap();
    assert_eq!(cached, fresh);
    assert_eq!(site.log.borrow().len(), 2);
    // Another resource site of the same plugin is not mixed in
    let other = PluginRef {
        config: BTreeMap::from([(
            "api".to_owned(),
            "https://b.com/api.php/provide/vod/".to_owned(),
        )]),
        ..plugin(API)
    };
    block_on(detail(&other, services, &id)).unwrap();
    assert_eq!(site.log.borrow().len(), 3);
}

#[test]
fn v8_site_caches_videolist_preference() {
    let site = Site::new(&[("videolist", body(ONE))]);
    let shared = services(&site);
    // First search tries ac=detail (404), falls back to ac=videolist (200), and remembers V8.
    let first = block_on(search(&plugin(API), shared.clone(), "甲", 1)).unwrap();
    assert_eq!(first.items.len(), 1);
    assert_eq!(site.log.borrow().len(), 2);
    // Subsequent search skips ac=detail and goes straight to ac=videolist (1 request).
    let second = block_on(search(&plugin(API), shared, "乙", 1)).unwrap();
    assert_eq!(second.items.len(), 1);
    assert_eq!(site.log.borrow().len(), 3);
    assert!(site.log.borrow()[2].contains("ac=videolist"));
}
