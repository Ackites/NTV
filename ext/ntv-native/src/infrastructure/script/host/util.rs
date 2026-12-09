//! The global `util`: the tools plugins often need that the JS standard library lacks (or that are too slow in the interpreter), all done in Rust.
//!
//! | Function | Description |
//! |---|---|
//! | `base64Encode(text)` / `base64Decode(text)` | UTF-8 text to Base64 and back (decoding tolerates the URL-safe alphabet and missing padding; a result that is not UTF-8 becomes replacement characters) |
//! | `hash(algorithm, text, options?)` | `md5`, `sha1`, `sha256`, `sha384` and `sha512` digests; the input is utf8 and the output lowercase hexadecimal by default (`{ input, output }` changes both, with the encodings of `crypto`) |
//! | `hmac(algorithm, key, text, options?)` | HMAC with the same five algorithms; `{ key, input, output }` name the encodings |
//! | `parseJson(text)` | The same as `JSON.parse`, but integers beyond JS's safe range (±2^53) come back as strings without losing precision (a resource site's snowflake ids often have 18 digits) |
//! | `parseXml(text)` | XML → an element tree of `{ tag, attrs, text, children }` (`text` is the direct text, CDATA included; `tag` has no namespace prefix) |
//! | `resolveUrl(base, ref)` | Joins a relative URL by the WHATWG URL standard |
//! | `sleep(ms)` | Waits (a Promise) for at most 10 seconds: for polling a transcoding state and the like |
//!
//! Arguments are converted to strings by JS's rules (numbers work too).

use std::time::Duration;

use base64::Engine;
use hmac::{Hmac, KeyInit, Mac};
use rquickjs::{
    Atom, CString, Coerced, Ctx, FromJs, Function, Object, Value as JsValue,
    function::{Async, Opt},
};
use serde_json::Value;
use sha2::Digest;

use super::{crypto::Encoding, js_error};
use crate::i18n::tr;

/// The `sleep` limit.
const MAX_SLEEP: Duration = Duration::from_secs(10);

/// At most this much XML (bytes) is parsed at once.
const MAX_XML_INPUT: usize = 8 * 1024 * 1024;
/// At most this many nodes in one XML document: more could not become JS objects within a call's memory anyway, and roxmltree's own tree
/// (outside that memory) stays at tens of MB.
const MAX_XML_NODES: u32 = 500_000;
/// At most this many attributes in one XML element: roxmltree compares each attribute with the element's earlier ones, so the work grows with
/// the square of their number (measured: 40000 in one element take a second, 8 MB of them about ten minutes).
const MAX_XML_ATTRIBUTES: usize = 256;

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

/// The largest integer JS represents exactly (Number.MAX_SAFE_INTEGER).
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// `util.parseJson(text)`: integers beyond the safe range become strings and everything else is as `JSON.parse` does it.
///
/// Without a run of 16 or more digits in the body there can be no big integer, so it goes straight to QuickJS's native `JSON.parse` (one pass);
/// when there is one, serde parses it first and the big integers are swapped before handing it to JS (two more passes, paid for only when a long number really appears).
fn parse_json<'js>(ctx: Ctx<'js>, text: Coerced<String>) -> rquickjs::Result<JsValue<'js>> {
    let text = text.0;
    let text = text.trim_start_matches('\u{feff}');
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

/// Whether there is a run of 16 or more digits outside strings (an integer beyond the safe range has at least 16).
/// A long number inside a string (a timestamp or signature in a URL) does not count: it is a string already and cannot lose precision. This is only a rough filter and a malformed body is reported by the parse.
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
            continue;
        }
        match b {
            b'"' => {
                in_string = true;
                run = 0;
            }
            b'0'..=b'9' => {
                run += 1;
                if run >= 16 {
                    return true;
                }
            }
            _ => run = 0,
        }
    }
    false
}

/// Recursively turns integers beyond the safe range into decimal strings.
fn big_integers_to_strings(value: &mut Value) {
    match value {
        Value::Number(n) => {
            let big = n.as_u64().is_some_and(|v| v > MAX_SAFE_INTEGER)
                || n.as_i64()
                    .is_some_and(|v| v.unsigned_abs() > MAX_SAFE_INTEGER);
            if big {
                *value = Value::String(n.to_string());
            }
        }
        Value::Array(items) => items.iter_mut().for_each(big_integers_to_strings),
        Value::Object(map) => map.values_mut().for_each(big_integers_to_strings),
        _ => {}
    }
}

fn base64_encode(text: Coerced<String>) -> String {
    base64::engine::general_purpose::STANDARD.encode(text.0)
}

/// The decoding rules are `crypto`'s base64 ones (the URL-safe alphabet and missing padding are accepted) and the result is decoded as UTF-8 text.
fn base64_decode(ctx: Ctx<'_>, text: Coerced<String>) -> rquickjs::Result<String> {
    let bytes = Encoding::Base64
        .decode(&text.0)
        .map_err(|e| js_error(&ctx, e))?;
    Ok(Encoding::Utf8.encode(&bytes))
}

/// Borrows a JS string directly when already a string, avoiding heap allocation on hot host calls.
enum JsStr<'js> {
    Borrowed(CString<'js>),
    Owned(String),
}

impl<'js> JsStr<'js> {
    fn from_value(ctx: &Ctx<'js>, val: JsValue<'js>) -> rquickjs::Result<Self> {
        if let Some(s) = val.as_string() {
            return Ok(Self::Borrowed(s.clone().to_cstring()?));
        }
        Ok(Self::Owned(Coerced::<String>::from_js(ctx, val)?.0))
    }

    #[inline]
    fn as_str(&self) -> &str {
        match self {
            Self::Borrowed(c) => c.as_str(),
            Self::Owned(s) => s.as_str(),
        }
    }
}

/// `util.hash(algorithm, text, { input?, output? })`: the input is taken as utf8 bytes and the output is hexadecimal by default.
fn hash<'js>(
    ctx: Ctx<'js>,
    algorithm: JsValue<'js>,
    text: JsValue<'js>,
    options: Opt<JsValue<'js>>,
) -> rquickjs::Result<String> {
    let algorithm = JsStr::from_value(&ctx, algorithm)?;
    let text = JsStr::from_value(&ctx, text)?;
    let run = || -> Result<String, String> {
        let obj = options
            .0
            .and_then(JsValue::into_object)
            .filter(|o| !o.is_array());
        let (input, output) = io_encodings(obj.as_ref())?;
        let raw = if matches!(input, Encoding::Utf8) {
            digest(algorithm.as_str(), text.as_str().as_bytes())?
        } else {
            digest(algorithm.as_str(), &input.decode(text.as_str())?)?
        };
        Ok(output.encode(&raw))
    };
    run().map_err(|e| js_error(&ctx, e))
}

/// `util.hmac(algorithm, key, text, { key?, input?, output? })`: the key and input are utf8 and the output hexadecimal by default.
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
        let obj = options
            .0
            .and_then(JsValue::into_object)
            .filter(|o| !o.is_array());
        let key_encoding = option_encoding(obj.as_ref(), "key")?;
        let (input, output) = io_encodings(obj.as_ref())?;
        let mac = match (key_encoding, input) {
            (Encoding::Utf8, Encoding::Utf8) => sign(
                algorithm.as_str(),
                key.as_str().as_bytes(),
                text.as_str().as_bytes(),
            )?,
            _ => sign(
                algorithm.as_str(),
                &key_encoding.decode(key.as_str())?,
                &input.decode(text.as_str())?,
            )?,
        };
        Ok(output.encode(&mac))
    };
    run().map_err(|e| js_error(&ctx, e))
}

/// The encodings of `input` (utf8 by default) and `output` (hex by default) in the options.
fn io_encodings(options: Option<&Object<'_>>) -> Result<(Encoding, Encoding), String> {
    let input = option_encoding(options, "input")?;
    let output = match option_text(options, "output") {
        Some(name) => Encoding::parse(&name)?,
        None => Encoding::Hex,
    };
    Ok((input, output))
}

/// The encoding of one option entry, utf8 by default.
fn option_encoding(options: Option<&Object<'_>>, name: &str) -> Result<Encoding, String> {
    option_text(options, name).map_or(Ok(Encoding::Utf8), |n| Encoding::parse(&n))
}

fn option_text(options: Option<&Object<'_>>, name: &str) -> Option<String> {
    let val: JsValue<'_> = options?.get(name).ok()?;
    let s = val.into_string()?;
    s.to_cstring().ok().map(|c| c.as_str().to_owned())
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
                tr!(
                    "host.join_url",
                    base = base.0,
                    reference = reference.0,
                    reason = e
                ),
            )
        })
}

/// `util.parseXml(text)`: builds the element tree in JS directly (without a JSON text round trip).
/// A DTD is accepted (an HTML error page starts with `<!DOCTYPE html>`), within the limits of [`check_xml`].
fn parse_xml<'js>(ctx: Ctx<'js>, text: JsValue<'js>) -> rquickjs::Result<JsValue<'js>> {
    let input = JsStr::from_value(&ctx, text)?;
    let text = input.as_str().trim_start_matches('\u{feff}');
    check_xml(text).map_err(|e| js_error(&ctx, e))?;
    let options = roxmltree::ParsingOptions {
        allow_dtd: true,
        nodes_limit: MAX_XML_NODES,
        ..roxmltree::ParsingOptions::default()
    };
    let doc = roxmltree::Document::parse_with_options(text, options).map_err(|e| {
        js_error(
            &ctx,
            match e {
                roxmltree::Error::NodesLimitReached => {
                    tr!("host.xml_nodes", max = MAX_XML_NODES)
                }
                e => tr!("host.xml_malformed", reason = e),
            },
        )
    })?;
    Ok(js_tree(&ctx, doc.root_element())?.into_value())
}

/// What roxmltree is not handed: too much input, declared entities (each reference repeats the entity's text, so a few KB expand into
/// gigabytes; roxmltree only bounds references nested inside entities) and an element with too many attributes.
fn check_xml(text: &str) -> Result<(), String> {
    if text.len() > MAX_XML_INPUT {
        return Err(tr!("host.xml_size", max = MAX_XML_INPUT / 1024 / 1024));
    }
    let (has_entity, max_attrs) = scan_xml(text);
    if has_entity {
        return Err(tr!("host.xml_entity"));
    }
    if max_attrs > MAX_XML_ATTRIBUTES {
        return Err(tr!("host.xml_attributes", max = MAX_XML_ATTRIBUTES));
    }
    Ok(())
}

/// Single-pass XML pre-scan: detects `<!ENTITY` declarations and computes the maximum attribute count
/// on any tag (skipping comments, CDATA, processing instructions, and declarations).
fn scan_xml(text: &str) -> (bool, usize) {
    let mut has_entity = false;
    let mut most = 0;
    let mut rest = text;
    while let Some(start) = rest.find('<') {
        rest = &rest[start..];
        let bytes = rest.as_bytes();
        if bytes.len() >= 2 && bytes[1] == b'!' {
            if rest.starts_with("<!--") {
                match rest.find("-->") {
                    Some(end) => {
                        if !has_entity && rest[..end].contains("<!ENTITY") {
                            has_entity = true;
                        }
                        rest = &rest[end + 3..];
                        continue;
                    }
                    None => {
                        if rest.contains("<!ENTITY") {
                            has_entity = true;
                        }
                        break;
                    }
                }
            } else if rest.starts_with("<![CDATA[") {
                match rest.find("]]>") {
                    Some(end) => {
                        if !has_entity && rest[..end].contains("<!ENTITY") {
                            has_entity = true;
                        }
                        rest = &rest[end + 3..];
                        continue;
                    }
                    None => {
                        if rest.contains("<!ENTITY") {
                            has_entity = true;
                        }
                        break;
                    }
                }
            } else {
                if rest.starts_with("<!ENTITY") {
                    has_entity = true;
                }
                match rest.find('>') {
                    Some(end) => {
                        if !has_entity && rest[..end].contains("<!ENTITY") {
                            has_entity = true;
                        }
                        rest = &rest[end + 1..];
                        continue;
                    }
                    None => {
                        if rest.contains("<!ENTITY") {
                            has_entity = true;
                        }
                        break;
                    }
                }
            }
        } else if bytes.len() >= 2 && bytes[1] == b'?' {
            match rest.find("?>") {
                Some(end) => {
                    if !has_entity && rest[..end].contains("<!ENTITY") {
                        has_entity = true;
                    }
                    rest = &rest[end + 2..];
                    continue;
                }
                None => break,
            }
        }
        let (mut count, mut quote, mut end) = (0, None, rest.len());
        for (i, b) in bytes.iter().copied().enumerate().skip(1) {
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
    (has_entity, most)
}

#[cfg(test)]
fn most_attributes(text: &str) -> usize {
    scan_xml(text).1
}

struct XmlAtoms<'js> {
    tag: Atom<'js>,
    attrs: Atom<'js>,
    text: Atom<'js>,
    children: Atom<'js>,
}

impl<'js> XmlAtoms<'js> {
    fn new(ctx: &Ctx<'js>) -> rquickjs::Result<Self> {
        Ok(Self {
            tag: Atom::from_str(ctx.clone(), "tag")?,
            attrs: Atom::from_str(ctx.clone(), "attrs")?,
            text: Atom::from_str(ctx.clone(), "text")?,
            children: Atom::from_str(ctx.clone(), "children")?,
        })
    }
}

/// The element tree as objects `{ tag, attrs, text, children }`, built level by level in a loop rather than a Rust call per level:
/// recursing, a deeply nested document overflowed the plugin thread's stack and took the whole app down.
fn js_tree<'js>(ctx: &Ctx<'js>, root: roxmltree::Node<'_, '_>) -> rquickjs::Result<Object<'js>> {
    let atoms = XmlAtoms::new(ctx)?;
    let top = js_element(ctx, root, &atoms)?;
    // The elements whose children are still to be added, with their objects
    let mut pending = vec![(root, top.clone())];
    while let Some((node, object)) = pending.pop() {
        let children = rquickjs::Array::new(ctx.clone())?;
        for (i, child) in node.children().filter(|c| c.is_element()).enumerate() {
            let child_object = js_element(ctx, child, &atoms)?;
            children.set(i, child_object.clone())?;
            pending.push((child, child_object));
        }
        object.set(atoms.children.clone(), children)?;
    }
    Ok(top)
}

/// One element → `{ tag, attrs, text }` (its `children` are added by [`js_tree`]): `tag` has no namespace prefix and `text` is the direct
/// text (CDATA included) trimmed. Borrows directly with zero allocation for the common 0- or 1-text-child case.
fn js_element<'js>(
    ctx: &Ctx<'js>,
    node: roxmltree::Node<'_, '_>,
    atoms: &XmlAtoms<'js>,
) -> rquickjs::Result<Object<'js>> {
    let object = Object::new(ctx.clone())?;
    object.set(atoms.tag.clone(), node.tag_name().name())?;
    let attrs = Object::new(ctx.clone())?;
    for attr in node.attributes() {
        attrs.set(attr.name(), attr.value())?;
    }
    object.set(atoms.attrs.clone(), attrs)?;
    let mut text_iter = node
        .children()
        .filter(|c| c.is_text())
        .filter_map(|c| c.text());
    match (text_iter.next(), text_iter.next()) {
        (None, _) => object.set(atoms.text.clone(), "")?,
        (Some(only), None) => object.set(atoms.text.clone(), only.trim())?,
        (Some(first), Some(second)) => {
            let mut combined = String::with_capacity(first.len() + second.len());
            combined.push_str(first);
            combined.push_str(second);
            for more in text_iter {
                combined.push_str(more);
            }
            object.set(atoms.text.clone(), combined.trim())?;
        }
    }
    Ok(object)
}

async fn sleep<'js>(ctx: Ctx<'js>, ms: Opt<f64>) -> rquickjs::Result<()> {
    let ms = ms.0.unwrap_or(0.0);
    let duration = Duration::from_millis(ms.clamp(0.0, MAX_SLEEP.as_millis() as f64) as u64);
    let host = super::host(&ctx)?;
    host.guarded(host.services.timer.sleep(duration))
        .await
        .map_err(|stop| super::stop_error(&ctx, stop))
}

/// A digest.
pub(crate) fn digest(algorithm: &str, input: &[u8]) -> Result<Vec<u8>, String> {
    if algorithm.eq_ignore_ascii_case("md5") {
        Ok(md5::Md5::digest(input).to_vec())
    } else if algorithm.eq_ignore_ascii_case("sha1") {
        Ok(sha1::Sha1::digest(input).to_vec())
    } else if algorithm.eq_ignore_ascii_case("sha256") {
        Ok(sha2::Sha256::digest(input).to_vec())
    } else if algorithm.eq_ignore_ascii_case("sha384") {
        Ok(sha2::Sha384::digest(input).to_vec())
    } else if algorithm.eq_ignore_ascii_case("sha512") {
        Ok(sha2::Sha512::digest(input).to_vec())
    } else {
        Err(tr!("host.digest", name = algorithm))
    }
}

/// HMAC.
pub(crate) fn sign(algorithm: &str, key: &[u8], input: &[u8]) -> Result<Vec<u8>, String> {
    fn mac<M: Mac + KeyInit>(key: &[u8], input: &[u8]) -> Vec<u8> {
        let mut mac = <M as KeyInit>::new_from_slice(key).expect("HMAC takes keys of any length");
        mac.update(input);
        mac.finalize().into_bytes().to_vec()
    }
    if algorithm.eq_ignore_ascii_case("md5") {
        Ok(mac::<Hmac<md5::Md5>>(key, input))
    } else if algorithm.eq_ignore_ascii_case("sha1") {
        Ok(mac::<Hmac<sha1::Sha1>>(key, input))
    } else if algorithm.eq_ignore_ascii_case("sha256") {
        Ok(mac::<Hmac<sha2::Sha256>>(key, input))
    } else if algorithm.eq_ignore_ascii_case("sha384") {
        Ok(mac::<Hmac<sha2::Sha384>>(key, input))
    } else if algorithm.eq_ignore_ascii_case("sha512") {
        Ok(mac::<Hmac<sha2::Sha512>>(key, input))
    } else {
        Err(tr!("host.hmac", name = algorithm))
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
        // An unclosed tag counts to the end, an unclosed comment stops the count
        assert_eq!(most_attributes("<a b=1 c=2"), 2);
        assert_eq!(most_attributes("<!-- <a b=1 c=2>"), 0);
    }

    #[test]
    fn hash_and_hmac() {
        let digest = |a: &str, i: &[u8]| super::digest(a, i).map(hex::encode);
        let sign = |a: &str, k: &[u8], i: &[u8]| super::sign(a, k, i).map(hex::encode);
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
        assert!(
            digest("SHA512", b"abc")
                .unwrap()
                .starts_with("ddaf35a193617aba")
        );
        // RFC 4231 test case 2
        assert_eq!(
            sign("sha256", b"Jefe", b"what do ya want for nothing?").unwrap(),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    #[test]
    fn only_long_bare_numbers_take_the_slow_path() {
        assert!(has_long_digits(r#"{"id":647857611424858373}"#));
        assert!(has_long_digits(r#"[-9007199254740993]"#));
        // Up to 15 digits is always safe; a 16-digit safe integer takes the slow path too, with the same result and one more parse
        assert!(!has_long_digits(r#"{"id":900719925474099}"#));
        // A long number inside a string (a timestamp in a URL, after an escaped quote) does not count
        assert!(!has_long_digits(
            r#"{"u":"https://a.com/1700000000000000.m3u8","q":"\"1234567890123456"}"#
        ));
        assert!(has_long_digits(r#"{"q":"\"","n":1234567890123456}"#));
    }
}
