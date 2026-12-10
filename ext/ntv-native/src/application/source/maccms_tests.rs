//! Tests for the built-in Apple CMS plugin running on recorded resource-site fixtures.

use std::{cell::RefCell, collections::HashMap, rc::Rc};

use super::{detail, search, validate};
use crate::{
    domain::{SourceDetail, SourceKind},
    infrastructure::{
        http::{HttpError, Reply, Request},
        script::{FetchFuture, Fetcher, Services, block_on},
    },
    test_support::{builtin, fixture},
};

const API: &str = "https://a.com/api.php/provide/vod/";
const LIST: &str = r#"{"code":1,"page":1,"pagecount":1,"total":0,"list":[]}"#;
const ONE: &str = r#"{"code":1,"page":1,"pagecount":3,"list":[{"vod_id":7,"vod_name":"片7","vod_play_from":"m3u8","vod_play_url":"第1集$https://a.com/1.m3u8"}]}"#;

#[derive(Clone)]
enum Answer {
    Body(Vec<u8>),
    Status(u16),
    Timeout,
}

fn body(text: &str) -> Answer {
    Answer::Body(text.as_bytes().to_vec())
}

fn sample(name: &str) -> Answer {
    body(&fixture(&format!("maccms/{name}")))
}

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
            .unwrap_or_default();
        let result = match self.routes.get(ac) {
            Some(Answer::Body(bytes)) => Ok(Reply {
                status: 200,
                headers: Vec::new(),
                body: bytes.clone(),
            }),
            Some(Answer::Status(status)) => Ok(Reply {
                status: *status,
                ..Default::default()
            }),
            Some(Answer::Timeout) => Err(HttpError::Timeout),
            None => Ok(Reply {
                status: 404,
                ..Default::default()
            }),
        };
        Box::pin(async move { result })
    }
}

fn maccms(api: &str) -> crate::PluginRef {
    builtin("maccms", &[("api", api)])
}

fn services(site: &Rc<Site>) -> Services {
    Services::with_fetcher(site.clone())
}

fn every_detail(name: &str) -> Vec<SourceDetail> {
    let site = Site::new(&[("detail", sample(name))]);
    let ids: Vec<String> = block_on(search(&maccms(API), services(&site), "片", 1))
        .unwrap()
        .items
        .into_iter()
        .map(|i| i.id)
        .collect();
    assert!(!ids.is_empty(), "{name}");
    ids.iter()
        .map(|id| {
            block_on(detail(&maccms(API), services(&site), id))
                .unwrap()
                .unwrap_or_else(|| panic!("{name} missing {id}"))
        })
        .collect()
}

#[test]
fn json_search_pagination_and_numeric_strings() {
    let site = Site::new(&[("detail", sample("lz-search.json"))]);
    let page = block_on(search(&maccms(API), services(&site), "凡人 修仙", 1)).unwrap();
    assert_eq!((page.items.len(), page.has_more), (20, true));
    assert_eq!(
        site.log.borrow()[0],
        "https://a.com/api.php/provide/vod/?ac=detail&wd=%E5%87%A1%E4%BA%BA+%E4%BF%AE%E4%BB%99&pg=1"
    );
    for name in [
        "ff-list.json",
        "ff-detail-page.json",
        "kk-list.json",
        "hn-list.json",
    ] {
        let site = Site::new(&[("detail", sample(name))]);
        assert!(
            block_on(search(&maccms(API), services(&site), "片", 1)).is_ok(),
            "{name}"
        );
    }
}

#[test]
fn search_results_carry_match_info() {
    let site = Site::new(&[("detail", sample("ff-search.json"))]);
    let items = block_on(search(&maccms(API), services(&site), "凡人", 1))
        .unwrap()
        .items;
    let by_title = |t: &str| items.iter().find(|i| i.title == t).unwrap();
    let drama = by_title("凡人修仙传(剧版)");
    assert_eq!(
        (drama.kind, drama.ids.get("douban").map(String::as_str)),
        (Some(SourceKind::Tv), Some("35861087"))
    );
    assert_eq!(drama.aliases, ["The Immortal Ascension"]);
    assert!(
        drama.people.contains(&"杨洋".to_owned()),
        "{:?}",
        drama.people
    );
    assert_eq!(by_title("凡人修仙传").kind, None);
    let film = by_title("凡人传之相忘江湖");
    assert_eq!((film.kind, film.ids.len()), (Some(SourceKind::Movie), 0));

    let extras = r#"{"code":1,"page":1,"pagecount":1,"list":[
        {"vod_id":1,"vod_name":"片花絮","type_name":"花絮"},
        {"vod_id":2,"vod_name":"片预告","type_name":"预告片"},
        {"vod_id":3,"vod_name":"片解说","type_name":"电影解说"}]}"#;
    let site = Site::new(&[("detail", body(extras))]);
    let kinds: Vec<_> = block_on(search(&maccms(API), services(&site), "片", 1))
        .unwrap()
        .items
        .into_iter()
        .map(|i| i.kind)
        .collect();
    assert_eq!(kinds, [Some(SourceKind::Extra); 3]);

    let site = Site::new(&[("detail", sample("ff-detail-page.json"))]);
    let items = block_on(search(&maccms(API), services(&site), "片", 1))
        .unwrap()
        .items;
    assert_eq!(
        items[0].aliases,
        [
            "冷淡的佐藤同學只對我撒嬌",
            "Shiotaiou no Satou-san ga Ore ni dake Amai",
            "The Cold Sato-san is Only Sweet to Me",
        ]
    );
}

#[test]
fn json_detail_puts_web_lines_last() {
    let all = every_detail("lz-detail-page.json");
    assert_eq!(all.len(), 20);
    for v in &all {
        assert_eq!(v.lines.len(), 2, "{}", v.item.title);
        assert_eq!(
            (v.lines[0].name.as_str(), v.lines[1].name.as_str()),
            ("lzm3u8", "liangzi")
        );
        assert!(v.lines[0].playable && v.lines[0].episodes.iter().all(|e| e.playable));
        assert!(!v.lines[1].playable);
    }
    assert!(all[0].item.poster.is_some());
}

#[test]
fn json_play_path_web_lines_go_last() {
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
    let site = Site::new(&[("detail", sample("lz-list-xml.xml"))]);
    let page = block_on(search(&maccms(API), services(&site), "片", 1)).unwrap();
    assert_eq!((page.items.len(), page.has_more), (20, true));
    let first = &page.items[0];
    assert_eq!(
        (
            first.id.as_str(),
            first.title.as_str(),
            first.remarks.as_deref()
        ),
        ("159833", "冷淡的佐藤同学只对我撒娇", Some("更新至第08集"))
    );
    let site = Site::new(&[("detail", sample("lz-detail-xml.xml"))]);
    let v = block_on(detail(&maccms(API), services(&site), "159833"))
        .unwrap()
        .unwrap();
    assert!(
        v.item
            .poster
            .as_deref()
            .is_some_and(|p| p.ends_with(".webp"))
    );
    assert_eq!(
        (
            v.lines[0].name.as_str(),
            v.lines[0].playable,
            v.lines[0].episodes.len()
        ),
        ("lzm3u8", true, 8)
    );
    assert_eq!(v.lines[0].episodes[0].name, "第01集");
    assert_eq!(
        (v.lines[1].name.as_str(), v.lines[1].playable),
        ("liangzi", false)
    );
}

#[test]
fn xmlsea_detail() {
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
    let v = block_on(detail(&maccms(API), services(&site), "7"))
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
            ("线路3", vec![("HD$国语", "https://cdn.a.com/1.m3u8")]),
        ]
    );
}

#[test]
fn gbk_xml_and_long_numeric_ids() {
    let xml = "<?xml version=\"1.0\" encoding=\"gb2312\"?><rss version=\"5.1\"><list page=\"1\" pagecount=\"1\" pagesize=\"1\" recordcount=\"1\"><video><id>647857611424858373</id><name>凡人修仙传</name><dl><dd flag=\"m3u8\"><![CDATA[第1集$https://a.com/1.m3u8]]></dd></dl></video></list></rss>";
    let gbk = encoding_rs::GBK.encode(xml).0.into_owned();
    let site = Site::new(&[("detail", Answer::Body(gbk))]);
    let v = block_on(detail(&maccms(API), services(&site), "647857611424858373"))
        .unwrap()
        .unwrap();
    assert_eq!(
        (v.item.title.as_str(), v.lines[0].playable),
        ("凡人修仙传", true)
    );
    let json = r#"{"code":1,"page":1,"pagecount":1,"list":[{"vod_id":647857611424858373,"vod_name":"凡人修仙传","vod_play_url":"https://a.com/1.m3u8"}]}"#;
    let site = Site::new(&[("detail", body(json))]);
    let page = block_on(search(&maccms(API), services(&site), "凡人", 1)).unwrap();
    assert_eq!(page.items[0].id, "647857611424858373");
}

#[test]
fn unrecognized_or_error_responses() {
    for (text, expected) in [
        ("hello", "不是苹果 CMS 接口的响应：hello"),
        ("<html><body>502</body></html>", "不是苹果 CMS 接口的响应"),
        (
            "<!DOCTYPE html>\n<html><head><title>404</title></head></html>",
            "不是苹果 CMS 接口的响应",
        ),
        ("{\"code\":1,", "响应格式错误"),
        ("<rss><list>", "响应格式错误"),
        (r#"{"code":0,"msg":"参数错误"}"#, "资源站返回错误：参数错误"),
    ] {
        let site = Site::new(&[("detail", body(text)), ("videolist", body(text))]);
        let e = block_on(search(&maccms(API), services(&site), "片", 1))
            .unwrap_err()
            .to_string();
        assert!(e.contains(expected), "{text} -> {e}");
    }
    let site = Site::new(&[("detail", body("\u{feff}  {\"code\":1,\"list\":[]}"))]);
    assert!(
        block_on(search(&maccms(API), services(&site), "片", 1))
            .unwrap()
            .items
            .is_empty()
    );
}

#[test]
fn validate_normalizes_url_and_refuses_sites_without_search() {
    let site = Site::new(&[("list", body(LIST)), ("detail", body(ONE))]);
    let cfg = block_on(validate(
        &maccms(" a.com/api.php/provide/vod/at/xml?ac=list "),
        services(&site),
    ))
    .unwrap()
    .unwrap();
    assert_eq!(cfg["api"], "http://a.com/api.php/provide/vod/");
    assert_eq!(
        site.log.borrow()[0],
        "http://a.com/api.php/provide/vod/?ac=list"
    );
    let forbid = r#"{"code":1002,"msg":"Current API forbids keyword search."}"#;
    let site = Site::new(&[("list", body(LIST)), ("detail", body(forbid))]);
    let e = block_on(validate(&maccms(API), services(&site)))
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
        block_on(validate(&maccms(input), services(&site)))
            .map(|c| c.unwrap()["api"].clone())
            .map_err(|e| e.to_string())
    };
    for (input, expected) in [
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
    ] {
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
    for first in [body("<html>首页</html>"), Answer::Status(500)] {
        let site = Site::new(&[("detail", first), ("videolist", body(ONE))]);
        let v = block_on(detail(&maccms(API), services(&site), "7"))
            .unwrap()
            .unwrap();
        assert_eq!((v.item.id.as_str(), site.log.borrow().len()), ("7", 2));
    }
    for first in [Answer::Timeout, body(r#"{"code":0,"msg":"维护中"}"#)] {
        let site = Site::new(&[("detail", first), ("videolist", body(ONE))]);
        assert!(block_on(detail(&maccms(API), services(&site), "7")).is_err());
        assert_eq!(site.log.borrow().len(), 1);
    }
}

#[test]
fn detail_picks_only_the_requested_work() {
    let got = |ids: &[&str]| {
        let list: Vec<String> = ids
            .iter()
            .map(|id| format!(r#"{{"vod_id":"{id}","vod_name":"片{id}","vod_play_url":"https://a.com/{id}.m3u8"}}"#))
            .collect();
        let site = Site::new(&[(
            "detail",
            body(&format!(r#"{{"code":1,"list":[{}]}}"#, list.join(","))),
        )]);
        block_on(detail(&maccms(API), services(&site), "7"))
            .unwrap()
            .map(|v| v.item.id)
    };
    for (ids, expected) in [
        (&["7"][..], Some("7")),
        (&["07"][..], Some("07")),
        (&["1", "7", "9"][..], Some("7")),
        (&["1", "9"][..], None),
        (&[][..], None),
    ] {
        assert_eq!(got(ids).as_deref(), expected);
    }
}

#[test]
fn missing_api_url() {
    let site = Site::new(&[]);
    let e = block_on(search(&builtin("maccms", &[]), services(&site), "片", 1))
        .unwrap_err()
        .to_string();
    assert!(e.contains("请填写接口地址"), "{e}");
}

#[test]
fn detail_after_search_with_lines_sends_no_request() {
    let site = Site::new(&[("detail", sample("lz-search.json"))]);
    let shared = services(&site);
    let id = block_on(search(&maccms(API), shared.clone(), "片", 1))
        .unwrap()
        .items[0]
        .id
        .clone();
    let cached = block_on(detail(&maccms(API), shared.clone(), &id))
        .unwrap()
        .unwrap();
    assert_eq!(site.log.borrow().len(), 1);
    assert!(!cached.lines.is_empty());
    let fresh = block_on(detail(&maccms(API), services(&site), &id))
        .unwrap()
        .unwrap();
    assert_eq!((cached, site.log.borrow().len()), (fresh, 2));
    block_on(detail(
        &maccms("https://b.com/api.php/provide/vod/"),
        shared,
        &id,
    ))
    .unwrap();
    assert_eq!(site.log.borrow().len(), 3);
}

#[test]
fn v8_site_caches_videolist_preference() {
    let site = Site::new(&[("videolist", body(ONE))]);
    let shared = services(&site);
    assert_eq!(
        block_on(search(&maccms(API), shared.clone(), "甲", 1))
            .unwrap()
            .items
            .len(),
        1
    );
    assert_eq!(site.log.borrow().len(), 2);
    assert_eq!(
        block_on(search(&maccms(API), shared, "乙", 1))
            .unwrap()
            .items
            .len(),
        1
    );
    assert_eq!(site.log.borrow().len(), 3);
    assert!(site.log.borrow()[2].contains("ac=videolist"));
}
