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
fn json_两级分类() {
    let r = parse(&fixture("lz-list.json")).unwrap();
    assert_eq!(r.categories.len(), 40);
    let movie = r.categories.iter().find(|c| c.id == "1").unwrap();
    assert_eq!(movie.name, "电影片");
    assert_eq!(movie.parent_id, None);
    assert!(
        r.categories
            .iter()
            .any(|c| c.parent_id.as_deref() == Some("1"))
    );
    assert_eq!((r.page, r.page_count, r.total), (1, 8266, 165304));
}

#[test]
fn json_平铺分类() {
    let r = parse(&fixture("hn-list.json")).unwrap();
    assert_eq!(r.categories.len(), 44);
    assert!(r.categories.iter().all(|c| c.parent_id.is_none()));
}

#[test]
fn json_数字字段可能是字符串() {
    let r = parse(&fixture("ff-list.json")).unwrap();
    assert_eq!((r.page_count, r.total), (4964, 99268));
    let r = parse(&fixture("ff-detail-page.json")).unwrap();
    assert_eq!(r.page, 1);
    let r = parse(&fixture("kk-list.json")).unwrap();
    assert_eq!(r.categories.len(), 18);
}

#[test]
fn json_详情线路_网页线路排后() {
    let r = parse(&fixture("lz-detail-page.json")).unwrap();
    assert_eq!(r.items.len(), 20);
    for v in &r.items {
        assert_eq!(v.lines.len(), 2, "{}", v.summary.name);
        assert_eq!(v.lines[0].name, "lzm3u8");
        assert!(v.lines[0].playable);
        assert!(v.lines[0].episodes.iter().all(|e| e.playable));
        assert_eq!(v.lines[1].name, "liangzi");
        assert!(!v.lines[1].playable);
    }
    let first = &r.items[0];
    assert!(first.summary.pic.is_some());
    assert!(
        first
            .content
            .as_deref()
            .is_some_and(|c| !c.contains('<') && !c.contains("&nbsp;"))
    );
}

#[test]
fn json_play路径的网页线路() {
    // Hongniu: hnyun is a /play/xxx play page, originally before hnm3u8
    let r = parse(&fixture("hn-detail-page.json")).unwrap();
    assert!(!r.items.is_empty());
    for v in r.items.iter().filter(|v| !v.lines.is_empty()) {
        assert_eq!(v.lines[0].name, "hnm3u8", "{}", v.summary.name);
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
    assert_eq!(r.total, 272);
    let page = r.into_page();
    assert_eq!(page.items.len(), 20);
    assert_eq!(page.page_count, 14);
}

#[test]
fn xml_列表与分类() {
    let r = parse(&fixture("lz-list-xml.xml")).unwrap();
    assert_eq!(r.items.len(), 20);
    assert_eq!((r.page, r.page_count, r.total), (1, 8266, 165304));
    assert_eq!(r.items[0].summary.id, "159833");
    assert_eq!(r.items[0].summary.name, "冷淡的佐藤同学只对我撒娇");
    assert_eq!(r.items[0].summary.remarks.as_deref(), Some("更新至第08集"));
    let movie = r.categories.iter().find(|c| c.id == "1").unwrap();
    assert_eq!(movie.name, "电影片");
}

#[test]
fn xml_详情() {
    let r = parse(&fixture("lz-detail-xml.xml")).unwrap();
    assert_eq!(r.items.len(), 1);
    let v = &r.items[0];
    assert_eq!(v.summary.id, "159833");
    assert_eq!(v.summary.area.as_deref(), Some("日本"));
    assert!(
        v.summary
            .pic
            .as_deref()
            .is_some_and(|p| p.ends_with(".webp"))
    );
    assert_eq!(v.lines[0].name, "lzm3u8");
    assert!(v.lines[0].playable);
    assert_eq!(v.lines[0].episodes.len(), 8);
    assert_eq!(v.lines[0].episodes[0].name, "第01集");
    assert_eq!(v.lines[1].name, "liangzi");
    assert!(!v.lines[1].playable);
    assert!(
        v.content
            .as_deref()
            .is_some_and(|c| c.starts_with("班级中的高岭之花") && !c.contains("&nbsp;"))
    );
}

#[test]
fn xmlsea_详情() {
    let r = parse(&fixture("gs-detail-xmlsea.xml")).unwrap();
    assert!(!r.items.is_empty());
    for v in r.items.iter().filter(|v| !v.lines.is_empty()) {
        assert!(v.lines[0].playable, "{}", v.summary.name);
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
