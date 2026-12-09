//! Tests of the host capabilities (`http.request`, `util`, `storage`, `console` and `smb`) with a fake network, SMB and in-memory storage, never going online.

use std::{cell::RefCell, rc::Rc};

use serde_json::{Value, json};

use super::{FetchFuture, Fetcher, Memo, PluginStorage, Sandbox, Services, block_on, call};
use crate::infrastructure::http::{HttpError, Reply, Request};

/// A fake cloud drive answering by URL, recording every request's method, URL and body along with its headers.
#[derive(Default)]
struct Drive {
    sent: RefCell<Vec<(String, String, Option<String>)>>,
    headers: RefCell<Vec<Vec<(String, String)>>>,
}

impl Fetcher for Drive {
    fn send(&self, request: Request) -> FetchFuture {
        let body = request
            .body
            .as_deref()
            .map(|b| String::from_utf8_lossy(b).into_owned());
        self.sent
            .borrow_mut()
            .push((request.method.clone(), request.url.clone(), body.clone()));
        self.headers.borrow_mut().push(request.headers.clone());
        let reply = |status: u16, headers: &[(&str, &str)], body: &[u8]| Reply {
            status,
            headers: headers
                .iter()
                .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
                .collect(),
            body: body.to_vec(),
        };
        // The drive's CDN is a subdomain (inside the declared hosts but another origin)
        if request.url == "https://cdn.pan.example/file" {
            let result = reply(200, &[], b"cdn");
            return Box::pin(async move { Ok(result) });
        }
        let path = request.url.trim_start_matches("https://pan.example");
        // Network failures: a refused connection and a request left unanswered
        match path {
            "/offline" => {
                return Box::pin(async {
                    Err(HttpError::Network(String::from("connection refused")))
                });
            }
            "/unanswered" => return Box::pin(async { Err(HttpError::Timeout) }),
            _ => {}
        }
        let result = match (request.method.as_str(), path) {
            ("PROPFIND", "/dav/") => reply(
                207,
                &[("content-type", "application/xml")],
                br#"<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/a.mp4</d:href></d:response></d:multistatus>"#,
            ),
            ("POST", "/login") => reply(
                200,
                &[("set-cookie", "sid=1; Path=/"), ("set-cookie", "t=2"), ("x-a", "1"), ("x-a", "2")],
                b"{\"ok\":true}",
            ),
            ("POST", "/see-other") => reply(303, &[("location", "/target")], b""),
            ("GET", "/target") => reply(200, &[], b"arrived"),
            ("GET", "/moved") => reply(302, &[("location", "https://pan.example/target")], b""),
            ("GET", "/to-cdn") => reply(302, &[("location", "https://cdn.pan.example/file")], b""),
            ("GET", "/binary") => reply(200, &[], &[0xff, 0x00, 0x01]),
            ("GET", "/missing") => reply(404, &[], b"nope"),
            // GBK bodies: one declared in Content-Type and one declaring nothing (inferred from invalid UTF-8)
            ("GET", "/gbk-declared") => reply(200, &[("content-type", "text/html; charset=GBK")], &gbk("凡人修仙传")),
            ("GET", "/gbk-guessed") => reply(200, &[], &gbk("凡人修仙传")),
            _ => reply(500, &[], b"unexpected"),
        };
        Box::pin(async move { Ok(result) })
    }
}

/// The GBK encoding of a text.
fn gbk(text: &str) -> Vec<u8> {
    encoding_rs::GBK.encode(text).0.into_owned()
}

const SCRIPT: &str = r#"
export async function list() {
  const r = await http.request({ method: "propfind", url: "https://pan.example/dav/", headers: { Depth: "1" }, body: "<propfind/>" });
  const tree = util.parseXml(r.body);
  return [r.status, r.headers["content-type"], tree.children[0].children[0].text];
}
export async function login() {
  const r = await http.request({ method: "POST", url: "https://pan.example/login", body: JSON.stringify({ u: "a" }) });
  return [r.status, r.setCookie, r.headers["x-a"], JSON.parse(r.body).ok];
}
export async function seeOther() {
  const r = await http.request({ method: "POST", url: "https://pan.example/see-other", body: "x" });
  return [r.status, r.url, r.body];
}
export async function manual() {
  const r = await http.request({ url: "https://pan.example/moved", redirect: "manual" });
  return [r.status, r.headers.location];
}
export async function credentials() {
  const headers = { Authorization: "Bearer t", cookie: "sid=1", Referer: "https://pan.example/" };
  const same = await http.request({ url: "https://pan.example/moved", headers });
  const cross = await http.get("https://pan.example/to-cdn", headers);
  return [same.body, cross];
}
export async function binary() {
  return (await http.request({ url: "https://pan.example/binary", responseType: "base64" })).body;
}
export async function memo() {
  const before = cache.get("k");
  cache.set("k", "v1", 60);
  cache.set("short", "x", 0.001);
  await util.sleep(5);
  const errors = [];
  try { cache.set("o", { a: 1 }, 60); } catch (e) { errors.push(e.name); }
  try { cache.set("o", "x", 0); } catch (e) { errors.push(e.message); }
  cache.set("gone", "y", 60);
  cache.remove("gone");
  return [before, cache.get("k"), cache.get("short"), cache.get("gone"), errors];
}
export function memoRead() { return cache.get("k"); }
export function language() {
  let wrong = null;
  try { i18n.pick("x"); } catch (e) { wrong = e.name; }
  return [i18n.language, i18n.pick({ en: "Hi", zh: "你好" }), i18n.pick({ en: "Hi" }), i18n.pick({ fr: "Salut" }), i18n.pick({}) ?? null, wrong];
}
export async function cached() {
  const a = await http.get("https://pan.example/target", {}, { cache: 60 });
  const b = await http.get("https://pan.example/target", {}, { cache: 60 });
  const c = (await http.request({ url: "https://pan.example/target", cache: 60 })).body;
  const d = await http.get("https://pan.example/target");
  return [a, b, c, d];
}
export function xml() {
  const t = util.parseXml('\uFEFF<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/a.mp4</d:href></d:response><x n="1" m="二"><![CDATA[ 片 ]]></x></d:multistatus>');
  let error = null;
  try { util.parseXml("<a>"); } catch (e) { error = e.message.startsWith("XML 格式错误"); }
  return [t.tag, t.children[0].children[0].text, t.children[1].attrs, t.children[1].text, t.children[1].children.length, error];
}
export function cryptoTools() {
  // What parsing sites commonly do: AES-CBC with the key and iv as strings and the ciphertext in Base64
  const opts = { cipher: "aes-cbc", key: "0123456789abcdef", iv: "fedcba9876543210" };
  const sealed = crypto.encrypt({ ...opts, data: "https://cdn.example/1.m3u8" });
  const opened = crypto.decrypt({ ...opts, data: sealed });
  // A hexadecimal key with the ciphertext output in hexadecimal
  const hexKey = crypto.convert("0123456789abcdef", "utf8", "hex");
  const sealedHex = crypto.encrypt({ ...opts, key: hexKey, data: "x", encoding: { key: "hex", output: "hex" } });
  let error = null;
  try { crypto.decrypt({ ...opts, data: "AAAA" }); } catch (e) { error = e.message; }
  return [
    opened, sealedHex === crypto.convert(crypto.encrypt({ ...opts, data: "x" }), "base64", "hex"),
    crypto.randomBytes(16).length, crypto.randomBytes(3, "base64").length,
    util.hash("sha256", "abc", { output: "base64" }), util.hash("md5", "616263", { input: "hex" }),
    util.hmac("sha512", "Jefe", "what do ya want for nothing?").slice(0, 8),
    util.hmac("sha256", "4a656665", "what do ya want for nothing?", { key: "hex" }).slice(0, 8),
    error,
  ];
}
export function xmlLimits() {
  const reason = (text) => { try { return util.parseXml(text).tag; } catch (e) { return e.message; } };
  const nest = (n) => "<a>".repeat(n) + "</a>".repeat(n);
  const attrs = (n) => "<a" + Array.from({ length: n }, (_, i) => ` a${i}="1"`).join("") + "/>";
  return [
    reason(nest(100000)),
    reason('<!DOCTYPE r [<!ENTITY big "xxxx">]><r>&big;&big;</r>'),
    reason(attrs(256)),
    reason(attrs(257)),
    reason("<!DOCTYPE html> <html><head><title>404</title></head></html>"),
  ];
}

export function memoTiny() {
  for (let i = 0; i < 40000; i++) cache.set("k" + i, "v", 60);
  let kept = 0;
  for (let i = 0; i < 40000; i++) if (cache.get("k" + i) != null) kept++;
  return kept;
}

export function absentIsNull() {
  const doc = html.parse('<a href="/x"></a>');
  return [storage.get("never") === null, cache.get("never") === null, doc.selectOne("a").attr("title") === null, doc.attr("href") === null];
}

export function htmlMemory() {
  // Each document of 150000 tags is counted at about 37 MB: three are held at once, the fourth is refused
  const page = "<p>".repeat(150000);
  let docs = [];
  let refused = null;
  for (let i = 0; i < 10 && refused === null; i++) {
    try { docs.push(html.parse(page)); } catch (e) { refused = [docs.length, e.message]; }
  }
  // Let go of them: parsing works again
  docs = [];
  const again = html.parse(page).selectOne("p") !== null;
  // Tiny tags would hold tens of times their size: refused before parsing
  let tiny = null;
  try { html.parse("<b>".repeat(600000)); } catch (e) { tiny = e.message; }
  return [refused, again, tiny];
}

export function scrape() {
  // Broken HTML: unclosed li and p elements and uppercase tags
  const doc = html.parse(`<html><head><title>片库</title></head><BODY>
    <ul class="list"><li><a href="/v/1.html" title="肖申克的救赎">肖申克</a><span class="tag">HD</span>
    <li><a href="/v/2.html">霸王别姬</a>
    </ul><p>简介   第一段
    <div id="play"><script>var player_aaaa={"url":"https:\/\/a.com\/1.m3u8"}
</script></div>`);
  const links = doc.select("ul.list > li > a");
  const first = doc.selectOne("li");
  const play = doc.selectOne('#play script');
  let errors = [];
  try { doc.select("a[["); } catch (e) { errors.push(e.message.startsWith("CSS 选择器无效")); }
  try { Object.getPrototypeOf(doc).select.call({}, "a"); } catch (e) { errors.push(e.message); }
  return [
    links.map((a) => [a.attr("href"), a.text, a.attr("title")]),
    doc.selectOne("title").text, doc.tag, doc.parent,
    first.tag, first.children.map((c) => c.tag), first.select(":scope > span").length, first.selectOne("a").parent.tag,
    first.attrs, doc.selectOne("a").attrs, doc.selectOne("p").text,
    JSON.parse(play.rawText.match(/player_aaaa=(\{.*\})/)[1]).url,
    doc.selectOne("span").outerHtml, doc.selectOne("ul").html.includes("<li>"),
    doc.selectOne("nothing"), doc.selectOne("html").parent.tag, JSON.stringify(first),
    errors,
    [doc.select("li:has(span.tag)").length, doc.selectOne("li:nth-child(2) a").text, doc.select('a[href^="/v/"]:not([title])').length],
  ];
}
export async function notThrowing() {
  const r = await http.request({ url: "https://pan.example/missing" });
  let thrown = null;
  try { await http.get("https://pan.example/missing"); } catch (e) { thrown = [e.message, e.code, e.status]; }
  return [r.status, r.body, thrown];
}
export async function failures() {
  const caught = [];
  for (const path of ["offline", "unanswered"]) {
    try { await http.request({ url: "https://pan.example/" + path }); } catch (e) { caught.push([e.code, e.status ?? null, e.message]); }
  }
  return caught;
}
export async function decoded() {
  const declared = await http.get("https://pan.example/gbk-declared");
  const guessed = (await http.request({ url: "https://pan.example/gbk-guessed" })).body;
  return [declared, guessed];
}
export function bigJson() {
  const v = util.parseJson('\uFEFF{"id":647857611424858373,"neg":-9007199254740993,"safe":9007199254740991,"f":1.5,"list":[{"id":123}]}');
  let error = null;
  try { util.parseJson("{坏"); } catch (e) { error = e.message.startsWith("不是有效的 JSON"); }
  return [v.id, v.neg, v.safe, v.f, v.list[0].id, error];
}
export async function badMethod() { return await http.request({ method: "GE T", url: "https://pan.example/x" }); }
export function tools() {
  return [
    util.base64Encode("播放"), util.base64Decode("5pKt5pS-"), util.hash("md5", "abc"),
    util.hmac("sha256", "Jefe", "what do ya want for nothing?").slice(0, 8),
    util.resolveUrl("https://a.com/x/index.m3u8", "../seg/1.ts"),
  ];
}
export function json() {
  const v = JSON.parse(' {"a":[1,2.5,-3e2,true,null],"s":"中\\u6587\\n","big":12345678901234567890,"o":{}} ');
  let syntax = null;
  try { JSON.parse("{坏"); } catch (e) { syntax = e instanceof SyntaxError; }
  const revived = JSON.parse('{"n":1}', (k, x) => (typeof x === "number" ? x + 1 : x));
  return [v.a, v.s, v.big > 1e19, Object.keys(v.o).length, syntax, revived.n, JSON.parse("3"), Array.isArray(JSON.parse("[]"))];
}
export function remember(value) {
  const before = storage.get("token");
  storage.set("token", value);
  storage.set("other", "x");
  storage.remove("other");
  let rejected = false;
  try { storage.set("obj", { a: 1 }); } catch (e) { rejected = true; }
  console.log("记住了", { value }, 1);
  return [before, storage.keys(), rejected];
}
"#;

fn run(
    storage: &PluginStorage,
    plugin: &str,
    export: &str,
    args: &[Value],
) -> (Result<Value, String>, Rc<Drive>) {
    let drive = Rc::new(Drive::default());
    let hosts = ["pan.example".to_owned()];
    let sandbox = Sandbox {
        plugin,
        hosts: &hosts,
        config: &[],
        services: Services {
            storage: storage.clone(),
            ..Services::with_fetcher(drive.clone())
        },
    };
    let result = block_on(call(SCRIPT, &sandbox, export, args)).map_err(|e| e.to_string());
    (result, drive)
}

fn ok(export: &str) -> (Value, Rc<Drive>) {
    let (result, drive) = run(&PluginStorage::memory(), "t", export, &[]);
    (result.unwrap(), drive)
}

#[test]
fn any_method_and_body_webdav() {
    let (value, drive) = ok("list");
    assert_eq!(value, json!([207, "application/xml", "/dav/a.mp4"]));
    let sent = drive.sent.borrow();
    assert_eq!(sent[0].0, "PROPFIND");
    assert_eq!(sent[0].2.as_deref(), Some("<propfind/>"));
}

#[test]
fn response_headers_and_cookies() {
    let (value, _) = ok("login");
    assert_eq!(value, json!([200, ["sid=1; Path=/", "t=2"], "1, 2", true]));
}

#[test]
fn redirect_303_becomes_get_and_manual_does_not_follow() {
    let (value, drive) = ok("seeOther");
    assert_eq!(value, json!([200, "https://pan.example/target", "arrived"]));
    let sent = drive.sent.borrow();
    assert_eq!((sent[1].0.as_str(), sent[1].2.as_deref()), ("GET", None));
    drop(sent);
    let (value, drive) = ok("manual");
    assert_eq!(value, json!([302, "https://pan.example/target"]));
    assert_eq!(drive.sent.borrow().len(), 1);
}

#[test]
fn cross_origin_redirect_drops_credentials() {
    let (value, drive) = ok("credentials");
    assert_eq!(value, json!(["arrived", "cdn"]));
    let names = |i: usize| -> Vec<String> {
        let mut names: Vec<String> = drive.headers.borrow()[i]
            .iter()
            .map(|(k, _)| k.to_ascii_lowercase())
            .collect();
        names.sort();
        names
    };
    let all = ["authorization", "cookie", "referer"];
    // Calls 0 and 1: a same origin redirect still carrying the credentials
    assert_eq!(
        (names(0), names(1)),
        (
            all.map(String::from).to_vec(),
            all.map(String::from).to_vec()
        )
    );
    // Call 2 is the drive itself (with the credentials) and call 3 jumps to the CDN (another origin), leaving only the Referer
    assert_eq!(names(2), all.map(String::from).to_vec());
    assert_eq!(names(3), ["referer"]);
}

#[test]
fn binary_body_is_base64_and_non_2xx_does_not_throw() {
    assert_eq!(ok("binary").0, json!("/wAB"));
    assert_eq!(
        ok("notThrowing").0,
        json!([404, "nope", ["服务器返回 HTTP 404", "HTTP", 404]])
    );
    let (result, drive) = run(&PluginStorage::memory(), "t", "badMethod", &[]);
    assert!(result.unwrap_err().contains("不支持的请求方法"));
    assert!(drive.sent.borrow().is_empty());
}

#[test]
fn i18n_gives_the_language_and_picks_texts_for_it() {
    // The crate's tests run in Chinese (ntv-i18n's language until the app sets one)
    assert_eq!(
        ok("language").0,
        json!(["zh", "你好", "Hi", "Salut", null, "TypeError"])
    );
}

#[test]
fn a_call_runs_in_the_language_it_carries() {
    // The process stays Chinese: only these calls run in English, as invoke runs one carrying `PluginRef.language`
    let in_english = |export: &str| {
        let hosts = [String::from("pan.example")];
        let sandbox = Sandbox {
            plugin: "t",
            hosts: &hosts,
            config: &[],
            services: Services::with_fetcher(Rc::new(Drive::default())),
        };
        let english =
            ntv_i18n::in_language(ntv_i18n::Language::En, call(SCRIPT, &sandbox, export, &[]));
        block_on(english).unwrap()
    };
    let language = in_english("language");
    assert_eq!((&language[0], &language[1]), (&json!("en"), &json!("Hi")));
    assert_eq!(
        in_english("notThrowing")[2],
        json!(["The server returned HTTP 404", "HTTP", 404])
    );
    assert_eq!(ok("language").0[0], json!("zh"));
}

#[test]
fn network_failures_carry_a_code_for_plugins() {
    assert_eq!(
        ok("failures").0,
        json!([
            ["NETWORK", null, "网络错误：connection refused"],
            ["TIMEOUT", null, "请求超时"]
        ])
    );
}

#[test]
fn native_json_parse_matches_standard() {
    assert_eq!(
        ok("json").0,
        json!([
            [1, 2.5, -300, true, null],
            "中文
",
            true,
            0,
            true,
            2,
            3,
            true
        ])
    );
}

#[test]
fn util_functions() {
    assert_eq!(
        ok("tools").0,
        json!([
            "5pKt5pS+",
            "播放",
            "900150983cd24fb0d6963f7d28e17f72",
            "5bdcc146",
            "https://a.com/seg/1.ts"
        ])
    );
}

#[test]
fn storage_persists_and_is_isolated() {
    let storage = PluginStorage::memory();
    let (first, _) = run(&storage, "a", "remember", &[json!("t1")]);
    assert_eq!(first.unwrap(), json!([null, ["token"], true]));
    let (second, _) = run(&storage, "a", "remember", &[json!("t2")]);
    assert_eq!(second.unwrap()[0], json!("t1"));
    // Another plugin does not see it
    let (other, _) = run(&storage, "b", "remember", &[json!("x")]);
    assert_eq!(other.unwrap()[0], Value::Null);
}

#[test]
fn sandbox_globals() {
    const PROBE: &str = r#"
export function probe() {
  const names = ["fetch", "setTimeout", "URL", "TextEncoder", "atob", "require", "process", "Intl", "WebAssembly",
    "Promise", "Map", "Set", "WeakMap", "Proxy", "Reflect", "BigInt", "Symbol", "Date", "RegExp", "JSON", "Math",
    "encodeURIComponent", "decodeURIComponent", "structuredClone", "queueMicrotask", "globalThis", "btoa"];
  return Object.fromEntries(names.map((n) => [n, typeof globalThis[n] !== "undefined"]));
}
export function deep() {
  const f = (n) => f(n + 1) + 1;
  try { f(0); } catch (e) { return e instanceof RangeError; }
  return false;
}
"#;
    let sandbox = Sandbox {
        plugin: "t",
        hosts: &[],
        config: &[],
        services: Services::with_fetcher(Rc::new(Drive::default())),
    };
    let got = block_on(call(PROBE, &sandbox, "probe", &[])).unwrap();
    for missing in [
        "fetch",
        "setTimeout",
        "URL",
        "TextEncoder",
        "require",
        "process",
    ] {
        assert_eq!(got[missing], false, "{missing}");
    }
    for present in [
        "Promise",
        "Map",
        "Proxy",
        "BigInt",
        "Date",
        "RegExp",
        "JSON",
        "encodeURIComponent",
        "atob",
        "btoa",
    ] {
        assert_eq!(got[present], true, "{present}");
    }
    // Too deep a recursion gives a catchable RangeError and never takes the app down
    assert_eq!(
        block_on(call(PROBE, &sandbox, "deep", &[])).unwrap(),
        Value::Bool(true)
    );
    // It cannot import other modules
    let imported = block_on(call(
        "import x from \"./other.js\";\nexport function f() {}",
        &sandbox,
        "f",
        &[],
    ));
    assert!(
        imported
            .unwrap_err()
            .to_string()
            .contains("could not load module")
    );
}

#[test]
fn text_body_decoded_by_charset() {
    assert_eq!(ok("decoded").0, json!(["凡人修仙传", "凡人修仙传"]));
}

#[test]
fn json_parse_keeps_big_integers() {
    assert_eq!(
        ok("bigJson").0,
        json!([
            "647857611424858373",
            "-9007199254740993",
            9007199254740991_u64,
            1.5,
            123,
            true
        ])
    );
}

#[test]
fn cached_requests_go_online_once_per_plugin() {
    let storage = PluginStorage::memory();
    let http_cache = super::HttpCache::new();
    let run_cached = |plugin: &str| {
        let drive = Rc::new(Drive::default());
        let hosts = ["pan.example".to_owned()];
        let sandbox = Sandbox {
            plugin,
            hosts: &hosts,
            config: &[],
            services: Services {
                storage: storage.clone(),
                http_cache: http_cache.clone(),
                ..Services::with_fetcher(drive.clone())
            },
        };
        let result = block_on(call(SCRIPT, &sandbox, "cached", &[])).map_err(|e| e.to_string());
        (result, drive)
    };
    let (result, drive) = run_cached("cache-a");
    assert_eq!(
        result.unwrap(),
        json!(["arrived", "arrived", "arrived", "arrived"])
    );
    // The first three are one request (a GET through http.request being the same as http.get) sent once, while one without cache is always sent
    assert_eq!(drive.sent.borrow().len(), 2, "{:?}", drive.sent.borrow());
    // Another plugin on the same thread does not see cache-a's cache
    let (_, other) = run_cached("cache-b");
    assert_eq!(other.sent.borrow().len(), 2);
    // The same plugin calling again hits every cache, so only the call without cache goes out
    let (_, again) = run_cached("cache-a");
    assert_eq!(again.sent.borrow().len(), 1);
}

#[test]
fn parse_xml_handles_deep_nesting_and_limits_entities_and_attributes() {
    let (value, _) = ok("xmlLimits");
    let reasons: Vec<&str> = value
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    // A hundred thousand levels used to overflow the plugin thread's stack and take the app down
    assert_eq!(reasons[0], "a");
    assert!(reasons[1].contains("<!ENTITY>"), "{value}");
    assert_eq!(reasons[2], "a");
    assert!(reasons[3].contains("属性太多"), "{value}");
    // A plain DOCTYPE still parses (an HTML error page)
    assert_eq!(reasons[4], "html");
}

#[test]
fn parse_xml_builds_js_objects() {
    assert_eq!(
        ok("xml").0,
        json!(["multistatus", "/a.mp4", { "n": "1", "m": "二" }, "片", 0, true])
    );
}

#[test]
fn crypto_and_hash_encoding_options() {
    assert_eq!(
        ok("cryptoTools").0,
        json!([
            "https://cdn.example/1.m3u8",
            true,
            32,
            4,
            "ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=",
            "900150983cd24fb0d6963f7d28e17f72",
            "164b7a7b",
            "5bdcc146",
            "解密失败：填充不对（密钥、iv 或填充方式不对，或数据不完整）"
        ])
    );
}

#[test]
fn memory_cache_counts_each_item_not_only_its_bytes() {
    // 40000 one-byte items: by their bytes alone all would fit in 8 MB; with each counted at about 260 bytes at most about 32000 stay
    let (value, _) = ok("memoTiny");
    let kept = value.as_u64().unwrap();
    assert!((20_000..32_000).contains(&kept), "{kept}");
}

#[test]
fn absent_values_are_null_as_documented() {
    // storage.get, cache.get and attr promise null (the SDK types say string | null); an Option became undefined
    assert_eq!(ok("absentIsNull").0, json!([true, true, true, true]));
}

#[test]
fn html_documents_count_against_the_memory_limits() {
    let (value, _) = ok("htmlMemory");
    let refused = &value[0];
    assert_eq!(refused[0], 3, "{value}");
    assert!(refused[1].as_str().unwrap().contains("128 MB"), "{value}");
    assert_eq!(value[1], true);
    assert!(
        value[2].as_str().is_some_and(|m| m.contains("MB")),
        "{value}"
    );
}

#[test]
fn parse_html_and_query_css_selectors() {
    assert_eq!(
        ok("scrape").0,
        json!([
            [["/v/1.html", "肖申克", "肖申克的救赎"], ["/v/2.html", "霸王别姬", null]],
            "片库",
            null,
            null,
            "li",
            ["a", "span"],
            1,
            "li",
            {},
            { "href": "/v/1.html", "title": "肖申克的救赎" },
            "简介 第一段",
            "https://a.com/1.m3u8",
            "<span class=\"tag\">HD</span>",
            true,
            null,
            null,
            "{}",
            [true, "不是 html.parse 得到的节点"],
            [1, "霸王别姬", 1]
        ])
    );
}

/// Every request waits a round before answering, so several requests really are in flight at one moment.
#[derive(Default)]
struct Slow {
    sent: RefCell<usize>,
}

impl Fetcher for Slow {
    fn send(&self, _: Request) -> FetchFuture {
        *self.sent.borrow_mut() += 1;
        let mut waited = false;
        Box::pin(std::future::poll_fn(move |cx| {
            if waited {
                return std::task::Poll::Ready(Ok(Reply::text("目录")));
            }
            waited = true;
            cx.waker().wake_by_ref();
            std::task::Poll::Pending
        }))
    }
}

#[test]
fn concurrent_cacheable_requests_go_online_once() {
    const PROBE: &str = r#"
export async function together() {
  const get = () => http.get("https://pan.example/dir", {}, { cache: 60 });
  const all = await Promise.all([get(), get(), get()]);
  // Requests without cache go out on their own as usual
  await Promise.all([http.get("https://pan.example/x"), http.get("https://pan.example/x")]);
  return all;
}
"#;
    let slow = Rc::new(Slow::default());
    let hosts = ["pan.example".to_owned()];
    let sandbox = Sandbox {
        // The cache is global, so this test uses a plugin id of its own
        plugin: "single-flight",
        hosts: &hosts,
        config: &[],
        services: Services::with_fetcher(slow.clone()),
    };
    let got = block_on(call(PROBE, &sandbox, "together", &[])).unwrap();
    assert_eq!(got, json!(["目录", "目录", "目录"]));
    assert_eq!(*slow.sent.borrow(), 1 + 2);
}

#[test]
fn memory_cache_persists_expires_and_is_isolated() {
    // The plugin thread pool shares one memory cache in the app, so several calls use the same one
    let memo = Memo::new();
    let call_as = |plugin: &str, export: &str| {
        let hosts: [String; 0] = [];
        let sandbox = Sandbox {
            plugin,
            hosts: &hosts,
            config: &[],
            services: Services {
                memo: memo.clone(),
                ..Services::with_fetcher(Rc::new(Drive::default()))
            },
        };
        block_on(call(SCRIPT, &sandbox, export, &[])).unwrap()
    };
    assert_eq!(
        call_as("memo-a", "memo"),
        json!([
            null,
            "v1",
            null,
            null,
            ["TypeError", "cache.set 的有效期应为正数（秒）"]
        ])
    );
    // It is still there on the next call (in a brand new script environment)
    assert_eq!(call_as("memo-a", "memoRead"), json!("v1"));
    // Other plugins do not see it
    assert_eq!(call_as("memo-b", "memoRead"), Value::Null);
}

/// A fake SMB: `smb://nas.local/影视` holds one directory and one file, and the URLs and user names received are recorded. Any other URL is "not found".
#[derive(Default)]
struct Nas {
    asked: RefCell<Vec<(String, String, String)>>,
}

impl super::host::Shares for Nas {
    fn list(
        &self,
        address: ntv_smb::SmbAddress,
        credentials: ntv_smb::Credentials,
    ) -> super::host::smb::ShareFuture {
        self.asked.borrow_mut().push((
            format!(
                "{}|{}|{}",
                address.server(),
                address.share(),
                address.path()
            ),
            credentials.user.clone(),
            credentials.password.clone(),
        ));
        let result = if address.share() == "影视" && address.path().is_empty() {
            Ok(vec![
                ntv_smb::Entry {
                    name: "电影".into(),
                    dir: true,
                    size: 0,
                },
                ntv_smb::Entry {
                    name: "肖申克的救赎 (1994).mkv".into(),
                    dir: false,
                    size: 1 << 33,
                },
            ])
        } else {
            Err(ntv_smb::SmbError::NotFound)
        };
        Box::pin(async move { result })
    }
}

#[test]
fn smb_list_credentials_hosts_and_errors() {
    const NAS: &str = r#"
export async function list(url, user) {
  return user ? await smb.list(url, { username: user, password: "p:w" }) : await smb.list(url);
}
export async function failure(url) {
  try { await smb.list(url); } catch (e) { return String(e.message); }
  return "没有出错";
}
"#;
    let nas = Rc::new(Nas::default());
    let hosts = ["nas.local".to_owned()];
    let sandbox = Sandbox {
        plugin: "t",
        hosts: &hosts,
        config: &[],
        services: Services {
            shares: nas.clone(),
            ..Services::with_fetcher(Rc::new(Drive::default()))
        },
    };
    let run = |export: &str, args: &[Value]| block_on(call(NAS, &sandbox, export, args)).unwrap();
    // Percent encoded Chinese in the URL works too and the port does not affect the @hosts check
    let got = run(
        "list",
        &[
            json!("smb://NAS.local:4450/%E5%BD%B1%E8%A7%86/"),
            json!("张三"),
        ],
    );
    assert_eq!(
        got,
        json!([
            { "name": "电影", "dir": true, "size": 0 },
            { "name": "肖申克的救赎 (1994).mkv", "dir": false, "size": 8589934592u64 }
        ])
    );
    assert_eq!(
        nas.asked.borrow()[0],
        (
            "nas.local:4450|影视|".to_owned(),
            "张三".to_owned(),
            "p:w".to_owned()
        )
    );
    // No account given: a guest
    run("list", &[json!("smb://nas.local/影视")]);
    assert_eq!(nas.asked.borrow()[1].1, "guest");
    // The reason for a failure reaches the plugin as it is, and an undeclared host or a malformed URL never goes online
    let asked = nas.asked.borrow().len();
    assert_eq!(
        run("failure", &[json!("smb://nas.local/影视/没有")]),
        json!("SMB 共享里找不到这个文件或目录")
    );
    let other = run("failure", &[json!("smb://evil.example/s")]);
    assert!(
        other.as_str().unwrap().contains("不在插件声明的域名内"),
        "{other}"
    );
    let written = run("failure", &[json!("smb://u:p@nas.local/影视")]);
    assert!(
        written.as_str().unwrap().contains("不能写账号密码"),
        "{written}"
    );
    assert_eq!(nas.asked.borrow().len(), asked + 1);
}

#[test]
fn media_parse_and_classify_are_lenient() {
    const SCRIPT: &str = r#"
export function parse(name) { return media.parseName(name); }
export function shelve(folder, entries) { return media.classify(folder, entries); }
export function bad() {
  try { media.classify("x", "不是数组"); } catch (e) { return String(e.message); }
  return "没有出错";
}
"#;
    let sandbox = Sandbox {
        plugin: "t",
        hosts: &[],
        config: &[],
        services: Services::offline(),
    };
    let run =
        |export: &str, args: &[Value]| block_on(call(SCRIPT, &sandbox, export, args)).unwrap();
    let parsed = run(
        "parse",
        &[json!("生化危机：爆发夜.Resident.Evil.2026.2160p.DV.mkv")],
    );
    assert_eq!(
        parsed,
        json!({
            "title": "生化危机：爆发夜", "aliases": ["Resident Evil"], "year": "2026", "season": null, "episode": null,
            "part": null, "version": "4K 杜比视界", "extra": false, "video": true
        })
    );
    // Entries may lack fields and a size may be a string; a season folder gives folder and context and a film's line gives the file's index and the episode name
    let shelf = run(
        "shelve",
        &[
            json!("好搭档"),
            json!([
                { "name": "第1季（2024）", "dir": true },
                { "name": "Good.Partner.SP.2160p.mkv", "size": "3221225472" },
                { "name": "封面.jpg" },
                { "dir": true }
            ]),
        ],
    );
    assert_eq!(
        shelf,
        json!({
            "works": [
                { "key": "m:好搭档:", "kind": "movie", "title": "好搭档", "aliases": ["Good Partner SP"], "year": null, "season": null,
                  "lines": [{ "name": "4K", "files": [{ "index": 1, "name": "正片", "subtitles": [] }] }] },
                { "key": "s:1", "kind": "tv", "title": "好搭档 第1季", "aliases": [], "year": "2024", "season": 1,
                  "folder": 0, "context": "好搭档 第1季 (2024)", "lines": [] }
            ],
            "folders": [3],
            "subtitleFolders": []
        })
    );
    // Subtitles: the same-named ones on this level and those in a subtitle folder carrying folder (that folder's index); the subtitle folders are listed in subtitleFolders and not descended into
    let shelf = run(
        "shelve",
        &[
            json!(""),
            json!([
                { "name": "Movie.2020.mkv", "size": 3221225472u64 },
                { "name": "Subs", "dir": true },
                { "name": "Movie.2020.chs.srt" },
                { "name": "2_English.srt", "folder": 1 },
                { "name": "trailer.mkv", "folder": 1 }
            ]),
        ],
    );
    assert_eq!(
        (&shelf["folders"], &shelf["subtitleFolders"]),
        (&json!([]), &json!([1]))
    );
    assert_eq!(
        shelf["works"][0]["lines"][0]["files"][0]["subtitles"],
        json!([
            { "index": 2, "format": "srt", "name": "简体中文", "language": "zh-Hans" },
            { "index": 3, "format": "srt", "name": "英语", "language": "en" }
        ])
    );
    assert_eq!(shelf["works"].as_array().unwrap().len(), 1);
    assert_eq!(
        run("bad", &[]),
        json!("media.classify 的第二个参数应为条目数组 [{ name, dir, size }]")
    );
}
