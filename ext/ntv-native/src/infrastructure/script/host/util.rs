//! The global `util`: the tools plugins often need that the JS standard library lacks (or that are too slow in the interpreter), all done in Rust.
//!
//! | Function | Description |
//! |---|---|
//! | `base64Encode(text)` / `base64Decode(text)` | UTF-8 text to Base64 and back (decoding tolerates the URL-safe alphabet and missing padding; a result that is not UTF-8 becomes replacement characters) |
//! | `parseXml(text)` | XML → an element tree of `{ tag, attrs, text, children }` (`text` is the direct text, CDATA included; `tag` has no namespace prefix) |
//! | `resolveUrl(base, ref)` | Joins a relative URL by the WHATWG URL standard |
//! | `sleep(ms)` | Waits (a Promise) for at most 10 seconds: for polling a transcoding state and the like |
//!
//! Arguments are converted to strings by JS's rules (numbers work too).

use std::time::Duration;

use base64::Engine;
use hmac::{Hmac, KeyInit, Mac};
use rquickjs::{
    Coerced, Ctx, Function, Object, Value as JsValue,
    function::{Async, Opt},
};
use serde_json::{Map, Value, json};
use sha2::Digest;

use super::js_error;
use crate::infrastructure::script::to_js;

/// The `sleep` limit.
const MAX_SLEEP: Duration = Duration::from_secs(10);

pub(super) fn install<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<()> {
    let util = Object::new(ctx.clone())?;
    util.set("base64Encode", Function::new(ctx.clone(), base64_encode)?)?;
    util.set("base64Decode", Function::new(ctx.clone(), base64_decode)?)?;
    util.set("hash", Function::new(ctx.clone(), hash)?)?;
    util.set("hmac", Function::new(ctx.clone(), hmac)?)?;
    util.set("parseXml", Function::new(ctx.clone(), parse_xml)?)?;
    util.set("resolveUrl", Function::new(ctx.clone(), resolve_url)?)?;
    util.set("sleep", Function::new(ctx.clone(), Async(sleep))?)?;
    ctx.globals().set("util", util)
}

fn base64_encode(text: Coerced<String>) -> String {
    base64::engine::general_purpose::STANDARD.encode(text.0)
}

fn base64_decode(ctx: Ctx<'_>, text: Coerced<String>) -> rquickjs::Result<String> {
    let cleaned: String = text
        .0
        .trim()
        .chars()
        .map(|c| match c {
            '-' => '+',
            '_' => '/',
            c => c,
        })
        .filter(|c| *c != '=' && !c.is_whitespace())
        .collect();
    let bytes = base64::engine::general_purpose::STANDARD_NO_PAD
        .decode(cleaned)
        .map_err(|e| js_error(&ctx, format!("不是有效的 Base64：{e}")))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn hash(
    ctx: Ctx<'_>,
    algorithm: Coerced<String>,
    text: Coerced<String>,
) -> rquickjs::Result<String> {
    digest(&algorithm.0, text.0.as_bytes()).map_err(|e| js_error(&ctx, e))
}

fn hmac(
    ctx: Ctx<'_>,
    algorithm: Coerced<String>,
    key: Coerced<String>,
    text: Coerced<String>,
) -> rquickjs::Result<String> {
    sign(&algorithm.0, key.0.as_bytes(), text.0.as_bytes()).map_err(|e| js_error(&ctx, e))
}

fn resolve_url(
    ctx: Ctx<'_>,
    base: Coerced<String>,
    reference: Coerced<String>,
) -> rquickjs::Result<String> {
    url::Url::parse(base.0.trim())
        .and_then(|b| b.join(reference.0.trim()))
        .map(|joined| joined.to_string())
        .map_err(|e| {
            js_error(
                &ctx,
                format!("无法拼接地址 {} + {}：{e}", base.0, reference.0),
            )
        })
}

fn parse_xml<'js>(ctx: Ctx<'js>, text: Coerced<String>) -> rquickjs::Result<JsValue<'js>> {
    let tree = xml_tree(&text.0).map_err(|e| js_error(&ctx, e))?;
    to_js(&ctx, &tree)
}

async fn sleep(ms: Opt<f64>) -> rquickjs::Result<()> {
    let ms = ms.0.unwrap_or(0.0);
    let duration = Duration::from_millis(ms.clamp(0.0, MAX_SLEEP.as_millis() as f64) as u64);
    nsh_core::prelude::timer(duration).await;
    Ok(())
}

pub(crate) fn digest(algorithm: &str, input: &[u8]) -> Result<String, String> {
    Ok(match algorithm {
        "md5" => hex::encode(md5::Md5::digest(input)),
        "sha1" => hex::encode(sha1::Sha1::digest(input)),
        "sha256" => hex::encode(sha2::Sha256::digest(input)),
        other => {
            return Err(format!(
                "不支持的摘要算法：{other}（可用 md5、sha1、sha256）"
            ));
        }
    })
}

pub(crate) fn sign(algorithm: &str, key: &[u8], input: &[u8]) -> Result<String, String> {
    fn mac<M: Mac + KeyInit>(key: &[u8], input: &[u8]) -> String {
        let mut mac = <M as KeyInit>::new_from_slice(key).expect("HMAC 接受任意长度的密钥");
        mac.update(input);
        hex::encode(mac.finalize().into_bytes())
    }
    Ok(match algorithm {
        "md5" => mac::<Hmac<md5::Md5>>(key, input),
        "sha1" => mac::<Hmac<sha1::Sha1>>(key, input),
        "sha256" => mac::<Hmac<sha2::Sha256>>(key, input),
        other => {
            return Err(format!(
                "不支持的 HMAC 算法：{other}（可用 md5、sha1、sha256）"
            ));
        }
    })
}

pub(crate) fn xml_tree(input: &str) -> Result<Value, String> {
    let options = roxmltree::ParsingOptions {
        allow_dtd: true,
        ..roxmltree::ParsingOptions::default()
    };
    let doc =
        roxmltree::Document::parse_with_options(input.trim_start_matches('\u{feff}'), options)
            .map_err(|e| format!("XML 格式错误：{e}"))?;
    Ok(element(doc.root_element()))
}

fn element(node: roxmltree::Node<'_, '_>) -> Value {
    let attrs: Map<String, Value> = node
        .attributes()
        .map(|a| (a.name().to_owned(), Value::String(a.value().to_owned())))
        .collect();
    let text: String = node
        .children()
        .filter(|c| c.is_text())
        .filter_map(|c| c.text())
        .collect();
    let children: Vec<Value> = node
        .children()
        .filter(|c| c.is_element())
        .map(element)
        .collect();
    json!({
        "tag": node.tag_name().name(),
        "attrs": attrs,
        "text": text.trim(),
        "children": children,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 摘要与_hmac() {
        assert_eq!(
            digest("md5", b"abc").unwrap(),
            "900150983cd24fb0d6963f7d28e17f72"
        );
        assert_eq!(
            digest("sha1", b"abc").unwrap(),
            "a9993e364706816aba3e25717850c26c9cd0d89d"
        );
        assert_eq!(
            digest("sha256", b"abc").unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert!(digest("sha3", b"abc").is_err());
        // RFC 4231 test case 2
        assert_eq!(
            sign("sha256", b"Jefe", b"what do ya want for nothing?").unwrap(),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    #[test]
    fn 解析_xml() {
        let tree = xml_tree(
            r#"<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/a.mp4</d:href><d:propstat><d:prop><d:getcontentlength>12</d:getcontentlength></d:prop></d:propstat></d:response><x n="1"><![CDATA[ 片 ]]></x></d:multistatus>"#,
        )
        .unwrap();
        assert_eq!(tree["tag"], "multistatus");
        assert_eq!(tree["children"][0]["children"][0]["text"], "/a.mp4");
        assert_eq!(tree["children"][1]["attrs"]["n"], "1");
        assert_eq!(tree["children"][1]["text"], "片");
        assert!(xml_tree("<a>").is_err());
    }
}
