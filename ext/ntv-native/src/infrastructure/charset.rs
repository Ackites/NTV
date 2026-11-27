//! Response body decoding: resource sites do not all use UTF-8 (old MaxCMS and Apple CMS V8 sites often serve GBK / GB2312 XML).
//!
//! The order: BOM → the `Content-Type` `charset` → the XML declaration's `encoding` → valid UTF-8 as it is → GB18030 (a superset of GBK).
//! The decoded text carries no BOM; the XML declaration's `encoding` is kept as it is (roxmltree only takes UTF-8 text and ignores that attribute).

use encoding_rs::{Encoding, GB18030, UTF_8};

/// Decodes a body into text with the inferred encoding (undecodable bytes become U+FFFD).
pub fn decode(body: &[u8], content_type: Option<&str>) -> String {
    // decode recognizes and drops the BOM
    detect(body, content_type).decode(body).0.into_owned()
}

pub fn decode_owned(body: Vec<u8>, content_type: Option<&str>) -> String {
    let encoding = detect(&body, content_type);
    if encoding == UTF_8 && Encoding::for_bom(&body).is_none() {
        return match String::from_utf8(body) {
            Ok(text) => text,
            Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
        };
    }
    encoding.decode(&body).0.into_owned()
}

fn detect(body: &[u8], content_type: Option<&str>) -> &'static Encoding {
    Encoding::for_bom(body)
        .map(|(encoding, _)| encoding)
        .or_else(|| content_type.and_then(charset_of))
        .or_else(|| xml_encoding(body))
        .unwrap_or_else(|| {
            if std::str::from_utf8(body).is_ok() {
                UTF_8
            } else {
                GB18030
            }
        })
}

/// The encoding in `text/xml; charset=gbk`.
fn charset_of(content_type: &str) -> Option<&'static Encoding> {
    content_type.split(';').skip(1).find_map(|param| {
        let (key, value) = param.split_once('=')?;
        key.trim()
            .eq_ignore_ascii_case("charset")
            .then(|| Encoding::for_label(value.trim().trim_matches('"').as_bytes()))
            .flatten()
    })
}

/// The encoding in `<?xml version="1.0" encoding="gb2312"?>` (only the first 200 bytes are read, since the declaration is always at the very front).
fn xml_encoding(body: &[u8]) -> Option<&'static Encoding> {
    let head = &body[..body.len().min(200)];
    let head = String::from_utf8_lossy(head);
    let decl = head.trim_start().strip_prefix("<?xml")?;
    let decl = &decl[..decl.find("?>")?];
    let rest = &decl[decl.find("encoding")? + "encoding".len()..];
    let rest = rest.trim_start().strip_prefix('=')?.trim_start();
    let quote = rest.chars().next().filter(|c| *c == '"' || *c == '\'')?;
    let value = &rest[1..];
    let value = &value[..value.find(quote)?];
    Encoding::for_label(value.trim().as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gbk(text: &str) -> Vec<u8> {
        GB18030.encode(text).0.into_owned()
    }

    #[test]
    fn utf8_与_bom() {
        assert_eq!(decode("凡人修仙传".as_bytes(), None), "凡人修仙传");
        let mut bom = vec![0xEF, 0xBB, 0xBF];
        bom.extend_from_slice("{\"a\":1}".as_bytes());
        assert_eq!(decode(&bom, None), "{\"a\":1}");
    }

    #[test]
    fn 按响应头或_xml_声明解码_gbk() {
        let body = gbk("<rss><name>凡人修仙传</name></rss>");
        assert!(decode(&body, Some("text/xml; charset=GBK")).contains("凡人修仙传"));
        let declared = [
            b"<?xml version=\"1.0\" encoding='gb2312'?>".as_slice(),
            &body,
        ]
        .concat();
        assert!(decode(&declared, None).contains("凡人修仙传"));
    }

    #[test]
    fn 拿走正文的解码与复制的一致() {
        let mut bom = vec![0xEF, 0xBB, 0xBF];
        bom.extend_from_slice("影视".as_bytes());
        let cases: [(Vec<u8>, Option<&str>); 4] = [
            ("凡人修仙传".as_bytes().to_vec(), None),
            (bom, None),
            (gbk("<rss>剧集</rss>"), Some("text/xml")),
            // UTF-8 declared but the content is invalid: replacement characters
            (vec![0x61, 0xFF, 0x62], Some("text/plain; charset=utf-8")),
        ];
        for (body, content_type) in cases {
            assert_eq!(
                decode_owned(body.clone(), content_type),
                decode(&body, content_type)
            );
        }
    }

    #[test]
    fn 没有声明且不是_utf8_时按_gb18030() {
        assert!(decode(&gbk("<rss>剧集</rss>"), Some("text/xml")).contains("剧集"));
    }

    #[test]
    fn 响应头的编码优先于内容() {
        // A declared UTF-8 is taken as UTF-8 without guessing
        assert_eq!(
            decode("影视".as_bytes(), Some("application/json;charset=utf-8")),
            "影视"
        );
        assert_eq!(
            charset_of("text/html; Charset=\"gb2312\""),
            Some(encoding_rs::GBK)
        );
        assert_eq!(charset_of("text/html"), None);
    }
}
