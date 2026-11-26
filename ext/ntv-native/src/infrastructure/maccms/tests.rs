//! The samples come from Liangzi (lz), Feifan (ff), Baofeng (bf), Hongniu (hn), Kankan (kk) and Guangsu (gs).

use super::{ParseError, parse};

fn fixture(name: &str) -> String {
    let path = format!(
        "{}/tests/fixtures/maccms/{name}",
        env!("CARGO_MANIFEST_DIR")
    );
    std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("读取样本 {path} 失败：{e}"))
}

#[test]
fn json_分类列表响应() {
    let r = parse(&fixture("lz-list.json")).unwrap();
    assert_eq!((r.page, r.page_count, r.total), (1, 8266, 165304));
    assert!(parse(&fixture("hn-list.json")).is_ok());
}

#[test]
fn json_数字字段可能是字符串() {
    let r = parse(&fixture("ff-list.json")).unwrap();
    assert_eq!((r.page_count, r.total), (4964, 99268));
    let r = parse(&fixture("ff-detail-page.json")).unwrap();
    assert_eq!(r.page, 1);
    assert!(parse(&fixture("kk-list.json")).is_ok());
}

#[test]
fn json_详情线路_网页线路排后() {
    let r = parse(&fixture("lz-detail-page.json")).unwrap();
    assert_eq!(r.items.len(), 20);
    for v in &r.items {
        assert_eq!(v.lines.len(), 2, "{}", v.item.title);
        assert_eq!(v.lines[0].name, "lzm3u8");
        assert!(v.lines[0].playable);
        assert!(v.lines[0].episodes.iter().all(|e| e.playable));
        assert_eq!(v.lines[1].name, "liangzi");
        assert!(!v.lines[1].playable);
    }
    assert!(r.items[0].item.poster.is_some());
}

#[test]
fn json_play路径的网页线路() {
    // Hongniu: hnyun is a /play/xxx play page, originally before hnm3u8
    let r = parse(&fixture("hn-detail-page.json")).unwrap();
    assert!(!r.items.is_empty());
    for v in r.items.iter().filter(|v| !v.lines.is_empty()) {
        assert_eq!(v.lines[0].name, "hnm3u8", "{}", v.item.title);
        assert!(v.lines[0].playable);
        assert!(v.lines.iter().any(|l| l.name == "hnyun" && !l.playable));
    }
}

#[test]
fn json_单线路与搜索() {
    let r = parse(&fixture("bf-detail-page.json")).unwrap();
    assert!(
        r.items
            .iter()
            .all(|v| v.lines.len() == 1 && v.lines[0].playable)
    );
    let r = parse(&fixture("lz-search.json")).unwrap();
    assert_eq!(r.items.len(), 20);
    assert_eq!((r.total, r.page_count), (272, 14));
}

#[test]
fn xml_列表与分类() {
    let r = parse(&fixture("lz-list-xml.xml")).unwrap();
    assert_eq!(r.items.len(), 20);
    assert_eq!((r.page, r.page_count, r.total), (1, 8266, 165304));
    assert_eq!(r.items[0].item.id, "159833");
    assert_eq!(r.items[0].item.title, "冷淡的佐藤同学只对我撒娇");
    assert_eq!(r.items[0].item.remarks.as_deref(), Some("更新至第08集"));
}

#[test]
fn xml_详情() {
    let r = parse(&fixture("lz-detail-xml.xml")).unwrap();
    assert_eq!(r.items.len(), 1);
    let v = &r.items[0];
    assert_eq!(v.item.id, "159833");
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
fn xmlsea_详情() {
    let r = parse(&fixture("gs-detail-xmlsea.xml")).unwrap();
    assert!(!r.items.is_empty());
    for v in r.items.iter().filter(|v| !v.lines.is_empty()) {
        assert!(v.lines[0].playable, "{}", v.item.title);
    }
}

#[test]
fn 无法识别或出错的响应() {
    assert!(matches!(parse("hello"), Err(ParseError::Unrecognized(_))));
    assert!(matches!(
        parse("<html><body>502</body></html>"),
        Err(ParseError::Unrecognized(_))
    ));
    assert!(matches!(
        parse("{\"code\":1,"),
        Err(ParseError::Malformed(_))
    ));
    assert_eq!(
        parse(r#"{"code":0,"msg":"参数错误"}"#),
        Err(ParseError::Api("参数错误".to_owned()))
    );
    // A BOM and leading spaces are recognized too
    assert!(parse("\u{feff}  {\"code\":1,\"list\":[]}").is_ok());
}

#[test]
fn 网页不当成格式损坏的_xml() {
    let page = "<!DOCTYPE html>
<html><head><title>404 Not Found</title></head><body><hr></body></html>";
    assert!(matches!(parse(page), Err(ParseError::Unrecognized(_))));
    assert!(matches!(
        parse("  <HTML><body>blocked</body></HTML>"),
        Err(ParseError::Unrecognized(_))
    ));
}

#[test]
fn 禁止关键字搜索的站返回接口错误() {
    let r = parse(r#"{"code":1002,"msg":"Current API forbids keyword search."}"#);
    assert_eq!(
        r,
        Err(ParseError::Api(
            "Current API forbids keyword search.".to_owned()
        ))
    );
}

#[test]
fn xml_超长数字_id_与_gbk_解码后的文本() {
    let xml = "<?xml version=\"1.0\" encoding=\"gb2312\"?><rss version=\"5.1\"><list page=\"1\" pagecount=\"1\" pagesize=\"1\" recordcount=\"1\"><video><id>647857611424858373</id><name>凡人修仙传</name><dl><dd flag=\"m3u8\"><![CDATA[第1集$https://a.com/1.m3u8]]></dd></dl></video></list></rss>";
    let bytes = encoding_rs::GBK.encode(xml).0.into_owned();
    let text = crate::infrastructure::charset::decode(&bytes, None);
    let r = parse(&text).unwrap();
    assert_eq!(r.items[0].item.id, "647857611424858373");
    assert_eq!(r.items[0].item.title, "凡人修仙传");
    assert!(r.items[0].lines[0].playable);
}
