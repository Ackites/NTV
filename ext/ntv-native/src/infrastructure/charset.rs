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

/// Like [`decode`] but taking the body: in the most common case ("valid UTF-8 as it is, no BOM") it becomes text directly without a copy
/// and UTF-8 is only checked once (without a declared encoding that check decides between UTF-8 and GB18030).
pub fn decode_owned(body: Vec<u8>, content_type: Option<&str>) -> String {
    match declared(&body, content_type) {
        Some(encoding) if encoding == UTF_8 && Encoding::for_bom(&body).is_none() => {
            String::from_utf8(body)
                .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
        }
        Some(encoding) => encoding.decode(&body).0.into_owned(),
        None => {
            String::from_utf8(body).unwrap_or_else(|e| GB18030.decode(e.as_bytes()).0.into_owned())
        }
    }
}

/// Infers the body's encoding: a declared one is used, otherwise valid UTF-8 means UTF-8 and invalid means GB18030.
fn detect(body: &[u8], content_type: Option<&str>) -> &'static Encoding {
    declared(body, content_type).unwrap_or_else(|| {
        if std::str::from_utf8(body).is_ok() {
            UTF_8
        } else {
            GB18030
        }
    })
}

/// The body's declared encoding: BOM → the `Content-Type` charset → the XML declaration; `None` when there is none (the content has to decide).
fn declared(body: &[u8], content_type: Option<&str>) -> Option<&'static Encoding> {
    Encoding::for_bom(body)
        .map(|(encoding, _)| encoding)
        .or_else(|| content_type.and_then(charset_of))
        .or_else(|| xml_encoding(body))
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
    fn utf8_and_bom() {
        assert_eq!(decode("凡人修仙传".as_bytes(), None), "凡人修仙传");
        let mut bom = vec![0xEF, 0xBB, 0xBF];
        bom.extend_from_slice("{\"a\":1}".as_bytes());
        assert_eq!(decode(&bom, None), "{\"a\":1}");
    }

    #[test]
    fn decodes_gbk_from_header_or_xml_declaration() {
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
    fn owned_decode_matches_copied_decode() {
        let mut bom = vec![0xEF, 0xBB, 0xBF];
        bom.extend_from_slice("影视".as_bytes());
        let cases: [(Vec<u8>, Option<&str>); 5] = [
            ("凡人修仙传".as_bytes().to_vec(), None),
            (bom, None),
            (gbk("<rss>剧集</rss>"), Some("text/xml")),
            // UTF-8 declared but the content is invalid: replacement characters
            (vec![0x61, 0xFF, 0x62], Some("text/plain; charset=utf-8")),
            // Nothing declared and not UTF-8: GB18030
            (gbk("凡人修仙传"), None),
        ];
        for (body, content_type) in cases {
            assert_eq!(
                decode_owned(body.clone(), content_type),
                decode(&body, content_type)
            );
        }
    }

    #[test]
    fn undeclared_non_utf8_falls_back_to_gb18030() {
        assert!(decode(&gbk("<rss>剧集</rss>"), Some("text/xml")).contains("剧集"));
    }

    #[test]
    fn header_charset_wins_over_content() {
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
