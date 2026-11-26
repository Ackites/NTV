//! The global `util`: the tools plugins often need that the JS standard library lacks (or that are too slow in the interpreter), all done in Rust.
//!
//! | Function | Description |
//! |---|---|
//! | `resolveUrl(base, ref)` | Joins a relative URL by the WHATWG URL standard |
//! | `sleep(ms)` | Waits (a Promise) for at most 10 seconds: for polling a transcoding state and the like |

use std::{cell::RefCell, time::Duration};

use base64::Engine;
use boa_engine::{
    Context, JsResult, JsString, JsValue, NativeFunction, js_string, object::ObjectInitializer,
    property::Attribute,
};
use hmac::{Hmac, KeyInit, Mac};
use serde_json::{Map, Value, json};
use sha2::Digest;

use super::{js_error, string_arg};

/// The `sleep` limit.
const MAX_SLEEP: Duration = Duration::from_secs(10);

pub(super) fn install(context: &mut Context) -> JsResult<()> {
    let util = ObjectInitializer::new(context)
        .function(
            NativeFunction::from_fn_ptr(base64_encode),
            js_string!("base64Encode"),
            1,
        )
        .function(
            NativeFunction::from_fn_ptr(base64_decode),
            js_string!("base64Decode"),
            1,
        )
        .function(NativeFunction::from_fn_ptr(hash), js_string!("hash"), 2)
        .function(NativeFunction::from_fn_ptr(hmac), js_string!("hmac"), 3)
        .function(
            NativeFunction::from_fn_ptr(parse_xml),
            js_string!("parseXml"),
            1,
        )
        .function(
            NativeFunction::from_fn_ptr(resolve_url),
            js_string!("resolveUrl"),
            2,
        )
        .function(NativeFunction::from_async_fn(sleep), js_string!("sleep"), 1)
        .build();
    context.register_global_property(js_string!("util"), util, Attribute::all())
}

fn text(value: impl AsRef<str>) -> JsValue {
    JsString::from(value.as_ref()).into()
}

fn base64_encode(_: &JsValue, args: &[JsValue], context: &mut Context) -> JsResult<JsValue> {
    let input = string_arg(args, 0, context)?;
    Ok(text(
        base64::engine::general_purpose::STANDARD.encode(input),
    ))
}

fn base64_decode(_: &JsValue, args: &[JsValue], context: &mut Context) -> JsResult<JsValue> {
    let input = string_arg(args, 0, context)?;
    let cleaned: String = input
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
        .map_err(|e| js_error(format!("不是有效的 Base64：{e}")))?;
    Ok(text(String::from_utf8_lossy(&bytes)))
}

fn hash(_: &JsValue, args: &[JsValue], context: &mut Context) -> JsResult<JsValue> {
    let algorithm = string_arg(args, 0, context)?;
    let input = string_arg(args, 1, context)?;
    digest(&algorithm, input.as_bytes()).map(text)
}

pub(crate) fn digest(algorithm: &str, input: &[u8]) -> JsResult<String> {
    Ok(match algorithm {
        "md5" => hex::encode(md5::Md5::digest(input)),
        "sha1" => hex::encode(sha1::Sha1::digest(input)),
        "sha256" => hex::encode(sha2::Sha256::digest(input)),
        other => {
            return Err(js_error(format!(
                "不支持的摘要算法：{other}（可用 md5、sha1、sha256）"
            )));
        }
    })
}

fn hmac(_: &JsValue, args: &[JsValue], context: &mut Context) -> JsResult<JsValue> {
    let algorithm = string_arg(args, 0, context)?;
    let key = string_arg(args, 1, context)?;
    let input = string_arg(args, 2, context)?;
    sign(&algorithm, key.as_bytes(), input.as_bytes()).map(text)
}

pub(crate) fn sign(algorithm: &str, key: &[u8], input: &[u8]) -> JsResult<String> {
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
            return Err(js_error(format!(
                "不支持的 HMAC 算法：{other}（可用 md5、sha1、sha256）"
            )));
        }
    })
}

fn resolve_url(_: &JsValue, args: &[JsValue], context: &mut Context) -> JsResult<JsValue> {
    let base = string_arg(args, 0, context)?;
    let reference = string_arg(args, 1, context)?;
    let joined = url::Url::parse(base.trim())
        .and_then(|b| b.join(reference.trim()))
        .map_err(|e| js_error(format!("无法拼接地址 {base} + {reference}：{e}")))?;
    Ok(text(joined.as_str()))
}

fn parse_xml(_: &JsValue, args: &[JsValue], context: &mut Context) -> JsResult<JsValue> {
    let input = string_arg(args, 0, context)?;
    let tree = xml_tree(&input).map_err(js_error)?;
    JsValue::from_json(&tree, context)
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

async fn sleep(
    _: &JsValue,
    args: &[JsValue],
    context: &RefCell<&mut Context>,
) -> JsResult<JsValue> {
    let ms = args
        .first()
        .map(|v| v.to_number(&mut context.borrow_mut()))
        .transpose()?
        .unwrap_or(0.0);
    let duration = Duration::from_millis(ms.clamp(0.0, MAX_SLEEP.as_millis() as f64) as u64);
    nsh_core::prelude::timer(duration).await;
    Ok(JsValue::undefined())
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
