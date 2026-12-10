//! Global `util`: helpers plugins need that JS lacks or runs too slowly in the interpreter.
//!
//! - `base64Encode` / `base64Decode`: UTF-8 <-> Base64 (decoding tolerates URL-safe alphabet and missing padding).
//! - `hash` / `hmac`: `md5`, `sha1`, `sha256`, `sha384`, `sha512` with configurable `crypto` encodings.
//! - `parseJson`: like `JSON.parse`, preserving integers outside JS's `±2^53` safe range as strings
//!   (resource sites frequently emit 18-digit snowflake IDs).
//! - `parseXml`: parses XML into `{ tag, attrs, text, children }` without namespace prefixes.
//! - `resolveUrl`: WHATWG URL join.
//! - `sleep`: bounded async wait (up to [`MAX_SLEEP`]).

use std::time::Duration;

use base64::Engine;
use hmac::{Hmac, KeyInit, Mac};
use rquickjs::{
    Atom, Coerced, Ctx, Function, Object, Value as JsValue,
    function::{Async, Opt},
};
use serde_json::Value;
use sha2::Digest;

use super::{JsStr, crypto::Encoding, js_error, opt_str, plain_object};
use crate::i18n::tr;

/// Maximum `util.sleep` duration.
const MAX_SLEEP: Duration = Duration::from_secs(10);
/// Maximum XML input size accepted by `util.parseXml`.
const MAX_XML_INPUT: usize = 8 * 1024 * 1024;
/// Maximum XML nodes: more could not fit in JS memory anyway, keeping `roxmltree`'s tree bounded.
const MAX_XML_NODES: u32 = 500_000;
/// Maximum attributes per XML element: `roxmltree` deduplicates attributes quadratically against
/// earlier ones on the same tag (~40k attrs take ~1s; 8 MiB of attrs take minutes).
const MAX_XML_ATTRIBUTES: usize = 256;
/// Largest integer JS represents exactly (`Number.MAX_SAFE_INTEGER`, 2^53 - 1).
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

pub(super) fn install<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<()> {
    let util = Object::new(ctx.clone())?;
    util.set("base64Encode", Function::new(ctx.clone(), base64_encode)?)?;
    util.set("base64Decode", Function::new(ctx.clone(), base64_decode)?)?;
    util.set("hash", Function::new(ctx.clone(), hash)?)?;
    util.set("hmac", Function::new(ctx.clone(), hmac)?)?;
    util.set("parseJson", Function::new(ctx.clone(), parse_json)?)?;
    util.set("parseXml", Function::new(ctx.clone(), parse_xml)?)?;
    util.set("resolveUrl", Function::new(ctx.clone(), resolve_url)?)?;
    util.set("sleep", Function::new(ctx.clone(), Async(sleep))?)?;
    ctx.globals().set("util", util)
}

/// Parses JSON while converting integers outside JS's safe range (`±2^53`) into decimal strings.
///
/// Fast path: when there is no 16+ digit unquoted run, there can be no unsafe integer (18-digit
/// snowflake IDs etc.), so we go straight to QuickJS's native C `JSON.parse` in one pass.
fn parse_json<'js>(ctx: Ctx<'js>, text: Coerced<String>) -> rquickjs::Result<JsValue<'js>> {
    let text = text.0.trim_start_matches('\u{feff}');
    let invalid = |detail: String| js_error(&ctx, tr!("host.json", reason = detail));
    if !has_long_digits(text) {
        return match ctx.json_parse(text) {
            Err(rquickjs::Error::Exception) => {
                let message = rquickjs::Exception::from_value(ctx.catch())
                    .ok()
                    .and_then(|e| e.message())
                    .unwrap_or_default();
                Err(invalid(message))
            }
            other => other,
        };
    }
    let mut value: Value = serde_json::from_str(text).map_err(|e| invalid(e.to_string()))?;
    big_integers_to_strings(&mut value);
    super::super::to_js(&ctx, &value)
}

/// Checks for any run of 16+ digits outside JSON string literals (any integer beyond `2^53 - 1`
/// has at least 16 digits; long timestamps/IDs inside strings are already safe strings).
fn has_long_digits(text: &str) -> bool {
    let (mut in_string, mut escaped, mut run) = (false, false, 0);
    for b in text.bytes() {
        if in_string {
            match b {
                _ if escaped => escaped = false,
                b'\\' => escaped = true,
                b'"' => in_string = false,
                _ => {}
            }
        } else {
            match b {
                b'"' => (in_string, run) = (true, 0),
                b'0'..=b'9' => {
                    run += 1;
                    if run >= 16 {
                        return true;
                    }
                }
                _ => run = 0,
            }
        }
    }
    false
}

fn big_integers_to_strings(value: &mut Value) {
    match value {
        Value::Number(n)
            if n.as_u64().is_some_and(|v| v > MAX_SAFE_INTEGER)
                || n.as_i64()
                    .is_some_and(|v| v.unsigned_abs() > MAX_SAFE_INTEGER) =>
        {
            *value = Value::String(n.to_string());
        }
        Value::Array(items) => items.iter_mut().for_each(big_integers_to_strings),
        Value::Object(map) => map.values_mut().for_each(big_integers_to_strings),
        _ => {}
    }
}

fn base64_encode(text: Coerced<String>) -> String {
    base64::engine::general_purpose::STANDARD.encode(text.0)
}

fn base64_decode(ctx: Ctx<'_>, text: Coerced<String>) -> rquickjs::Result<String> {
    let bytes = Encoding::Base64
        .decode(&text.0)
        .map_err(|e| js_error(&ctx, e))?;
    Ok(Encoding::Utf8.encode(&bytes))
}

fn hash<'js>(
    ctx: Ctx<'js>,
    algorithm: JsValue<'js>,
    text: JsValue<'js>,
    options: Opt<JsValue<'js>>,
) -> rquickjs::Result<String> {
    let algorithm = JsStr::from_value(&ctx, algorithm)?;
    let text = JsStr::from_value(&ctx, text)?;
    let run = || -> Result<String, String> {
        let obj = options.0.and_then(plain_object);
        let input = opt_encoding(obj.as_ref(), "input", Encoding::Utf8)?;
        let output = opt_encoding(obj.as_ref(), "output", Encoding::Hex)?;
        let raw = if input == Encoding::Utf8 {
            digest(algorithm.as_str(), text.as_str().as_bytes())?
        } else {
            digest(algorithm.as_str(), &input.decode(text.as_str())?)?
        };
        Ok(output.encode(&raw))
    };
    run().map_err(|e| js_error(&ctx, e))
}

fn hmac<'js>(
    ctx: Ctx<'js>,
    algorithm: JsValue<'js>,
    key: JsValue<'js>,
    text: JsValue<'js>,
    options: Opt<JsValue<'js>>,
) -> rquickjs::Result<String> {
    let algorithm = JsStr::from_value(&ctx, algorithm)?;
    let key = JsStr::from_value(&ctx, key)?;
    let text = JsStr::from_value(&ctx, text)?;
    let run = || -> Result<String, String> {
        let obj = options.0.and_then(plain_object);
        let key_enc = opt_encoding(obj.as_ref(), "key", Encoding::Utf8)?;
        let input = opt_encoding(obj.as_ref(), "input", Encoding::Utf8)?;
        let output = opt_encoding(obj.as_ref(), "output", Encoding::Hex)?;
        let mac = match (key_enc, input) {
            (Encoding::Utf8, Encoding::Utf8) => sign(
                algorithm.as_str(),
                key.as_str().as_bytes(),
                text.as_str().as_bytes(),
            )?,
            _ => sign(
                algorithm.as_str(),
                &key_enc.decode(key.as_str())?,
                &input.decode(text.as_str())?,
            )?,
        };
        Ok(output.encode(&mac))
    };
    run().map_err(|e| js_error(&ctx, e))
}

fn opt_encoding(
    options: Option<&Object<'_>>,
    name: &str,
    default: Encoding,
) -> Result<Encoding, String> {
    options
        .and_then(|o| opt_str(o, name))
        .map_or(Ok(default), |n| Encoding::parse(&n))
}

fn resolve_url(
    ctx: Ctx<'_>,
    base: Coerced<String>,
    reference: Coerced<String>,
) -> rquickjs::Result<String> {
    url::Url::parse(base.0.trim())
        .and_then(|b| b.join(reference.0.trim()))
        .map(String::from)
        .map_err(|e| {
            js_error(
                &ctx,
                tr!(
                    "host.join_url",
                    base = base.0,
                    reference = reference.0,
                    reason = e
                ),
            )
        })
}

fn parse_xml<'js>(ctx: Ctx<'js>, text: JsValue<'js>) -> rquickjs::Result<JsValue<'js>> {
    let input = JsStr::from_value(&ctx, text)?;
    let text = input.as_str().trim_start_matches('\u{feff}');
    check_xml(text).map_err(|e| js_error(&ctx, e))?;
    let options = roxmltree::ParsingOptions {
        allow_dtd: true,
        nodes_limit: MAX_XML_NODES,
        ..Default::default()
    };
    let doc = roxmltree::Document::parse_with_options(text, options).map_err(|e| {
        js_error(
            &ctx,
            match e {
                roxmltree::Error::NodesLimitReached => tr!("host.xml_nodes", max = MAX_XML_NODES),
                e => tr!("host.xml_malformed", reason = e),
            },
        )
    })?;
    Ok(js_tree(&ctx, doc.root_element())?.into_value())
}

/// Rejects oversized XML, entity declarations (billion-laughs expansion: a few KB can expand to
/// gigabytes; `roxmltree` only limits nested entity depth), and excessive per-tag attributes.
fn check_xml(text: &str) -> Result<(), String> {
    if text.len() > MAX_XML_INPUT {
        return Err(tr!("host.xml_size", max = MAX_XML_INPUT / 1024 / 1024));
    }
    // Block DTD entity definitions while still allowing `<!DOCTYPE html>` error pages.
    if text.contains("<!ENTITY") {
        return Err(tr!("host.xml_entity"));
    }
    // Guard against `roxmltree`'s O(n^2) per-element attribute deduplication.
    if most_attributes(text) > MAX_XML_ATTRIBUTES {
        return Err(tr!("host.xml_attributes", max = MAX_XML_ATTRIBUTES));
    }
    Ok(())
}

/// Computes the maximum attribute count on any tag while skipping comments, CDATA, PIs, and declarations.
fn most_attributes(text: &str) -> usize {
    const SKIPS: &[(&str, &str)] = &[
        ("<!--", "-->"),
        ("<![CDATA[", "]]>"),
        ("<?", "?>"),
        ("<!", ">"),
    ];
    let mut most = 0;
    let mut rest = text;
    while let Some(start) = rest.find('<') {
        rest = &rest[start..];
        if let Some((open, close)) = SKIPS.iter().find(|(o, _)| rest.starts_with(o)) {
            let Some(end) = rest[open.len()..].find(close) else {
                break;
            };
            rest = &rest[open.len() + end + close.len()..];
            continue;
        }
        let (mut count, mut quote, mut end) = (0, None, rest.len());
        for (i, &b) in rest.as_bytes().iter().enumerate().skip(1) {
            match quote {
                Some(q) if b == q => quote = None,
                Some(_) => {}
                None => match b {
                    b'"' | b'\'' => quote = Some(b),
                    b'=' => count += 1,
                    b'>' => {
                        end = i + 1;
                        break;
                    }
                    _ => {}
                },
            }
        }
        most = most.max(count);
        rest = &rest[end..];
    }
    most
}

/// Builds `{ tag, attrs, text, children }` iteratively so deeply nested XML cannot overflow the stack.
fn js_tree<'js>(ctx: &Ctx<'js>, root: roxmltree::Node<'_, '_>) -> rquickjs::Result<Object<'js>> {
    let atoms = (
        Atom::from_str(ctx.clone(), "tag")?,
        Atom::from_str(ctx.clone(), "attrs")?,
        Atom::from_str(ctx.clone(), "text")?,
        Atom::from_str(ctx.clone(), "children")?,
    );
    let top = js_element(ctx, root, &atoms)?;
    let mut pending = vec![(root, top.clone())];
    while let Some((node, object)) = pending.pop() {
        let children = rquickjs::Array::new(ctx.clone())?;
        for (i, child) in node.children().filter(|c| c.is_element()).enumerate() {
            let child_obj = js_element(ctx, child, &atoms)?;
            children.set(i, child_obj.clone())?;
            pending.push((child, child_obj));
        }
        object.set(atoms.3.clone(), children)?;
    }
    Ok(top)
}

fn js_element<'js>(
    ctx: &Ctx<'js>,
    node: roxmltree::Node<'_, '_>,
    (a_tag, a_attrs, a_text, _): &(Atom<'js>, Atom<'js>, Atom<'js>, Atom<'js>),
) -> rquickjs::Result<Object<'js>> {
    let object = Object::new(ctx.clone())?;
    object.set(a_tag.clone(), node.tag_name().name())?;
    let attrs = Object::new(ctx.clone())?;
    for attr in node.attributes() {
        attrs.set(attr.name(), attr.value())?;
    }
    object.set(a_attrs.clone(), attrs)?;
    let mut texts = node
        .children()
        .filter(|c| c.is_text())
        .filter_map(|c| c.text());
    match (texts.next(), texts.next()) {
        (None, _) => object.set(a_text.clone(), "")?,
        (Some(only), None) => object.set(a_text.clone(), only.trim())?,
        (Some(first), Some(second)) => {
            let combined: String = [first, second].into_iter().chain(texts).collect();
            object.set(a_text.clone(), combined.trim())?;
        }
    }
    Ok(object)
}

async fn sleep<'js>(ctx: Ctx<'js>, ms: Opt<f64>) -> rquickjs::Result<()> {
    let duration =
        Duration::from_millis(ms.0.unwrap_or(0.0).clamp(0.0, MAX_SLEEP.as_millis() as f64) as u64);
    let host = super::host(&ctx)?;
    host.guarded(host.services.timer.sleep(duration))
        .await
        .map_err(|stop| super::stop_error(&ctx, stop))
}

pub(crate) fn digest(algorithm: &str, input: &[u8]) -> Result<Vec<u8>, String> {
    match algorithm.to_ascii_lowercase().as_str() {
        "md5" => Ok(md5::Md5::digest(input).to_vec()),
        "sha1" => Ok(sha1::Sha1::digest(input).to_vec()),
        "sha256" => Ok(sha2::Sha256::digest(input).to_vec()),
        "sha384" => Ok(sha2::Sha384::digest(input).to_vec()),
        "sha512" => Ok(sha2::Sha512::digest(input).to_vec()),
        _ => Err(tr!("host.digest", name = algorithm)),
    }
}

pub(crate) fn sign(algorithm: &str, key: &[u8], input: &[u8]) -> Result<Vec<u8>, String> {
    fn mac<M: Mac + KeyInit>(key: &[u8], input: &[u8]) -> Vec<u8> {
        let mut mac = <M as KeyInit>::new_from_slice(key).expect("HMAC takes keys of any length");
        mac.update(input);
        mac.finalize().into_bytes().to_vec()
    }
    match algorithm.to_ascii_lowercase().as_str() {
        "md5" => Ok(mac::<Hmac<md5::Md5>>(key, input)),
        "sha1" => Ok(mac::<Hmac<sha1::Sha1>>(key, input)),
        "sha256" => Ok(mac::<Hmac<sha2::Sha256>>(key, input)),
        "sha384" => Ok(mac::<Hmac<sha2::Sha384>>(key, input)),
        "sha512" => Ok(mac::<Hmac<sha2::Sha512>>(key, input)),
        _ => Err(tr!("host.hmac", name = algorithm)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn most_attributes_skips_values_comments_cdata_and_instructions() {
        let xml = r#"<!-- a=1 b=2 c=3 --><?pi a=1 b=2 c=3?><r x='1' y="a=b"><![CDATA[p=1 q=2 r=3 s=4 <t=1>]]><e/></r>"#;
        assert_eq!(most_attributes(xml), 2);
        assert_eq!(most_attributes("<a b=\"1\" c='2' d=\"3\"/>"), 3);
        assert_eq!(most_attributes("text only"), 0);
        assert_eq!(most_attributes("<a b=1 c=2"), 2);
        assert_eq!(most_attributes("<!-- <a b=1 c=2>"), 0);
    }

    #[test]
    fn hash_and_hmac() {
        let d = |a: &str, i: &[u8]| digest(a, i).map(hex::encode);
        assert_eq!(
            d("md5", b"abc").unwrap(),
            "900150983cd24fb0d6963f7d28e17f72"
        );
        assert_eq!(
            d("sha1", b"abc").unwrap(),
            "a9993e364706816aba3e25717850c26c9cd0d89d"
        );
        assert_eq!(
            d("sha256", b"abc").unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert!(d("sha3", b"abc").is_err());
        assert!(d("SHA512", b"abc").unwrap().starts_with("ddaf35a193617aba"));
        assert_eq!(
            sign("sha256", b"Jefe", b"what do ya want for nothing?")
                .map(hex::encode)
                .unwrap(),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    #[test]
    fn only_long_bare_numbers_take_the_slow_path() {
        assert!(has_long_digits(r#"{"id":647857611424858373}"#));
        assert!(has_long_digits(r#"[-9007199254740993]"#));
        assert!(!has_long_digits(r#"{"id":900719925474099}"#));
        assert!(!has_long_digits(
            r#"{"u":"https://a.com/1700000000000000.m3u8","q":"\"1234567890123456"}"#
        ));
        assert!(has_long_digits(r#"{"q":"\"","n":1234567890123456}"#));
    }
}
