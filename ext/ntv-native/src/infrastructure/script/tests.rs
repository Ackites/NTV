//! Script runtime tests using fake fetchers (zero network access).

use std::{cell::RefCell, rc::Rc, time::Duration};

use serde_json::{Value, json};

use super::{FetchFuture, Fetcher, ScriptError, Services, allowed_url, block_on, call, call_typed};
use crate::{
    infrastructure::http::{HttpError, Reply, Request},
    test_support::sandbox,
};

type Sent = (String, Vec<(String, String)>);

#[derive(Default)]
struct Fake(RefCell<Vec<Sent>>);

impl Fetcher for Fake {
    fn send(&self, request: Request) -> FetchFuture {
        let url = request.url.as_str();
        self.0
            .borrow_mut()
            .push((url.to_owned(), request.headers.clone()));
        let redirect = |to: &str| {
            Ok(Reply {
                status: 302,
                headers: vec![("location".to_owned(), to.to_owned())],
                body: Vec::new(),
            })
        };
        let body = if url.contains("fail") {
            Err(HttpError::Timeout)
        } else if url.ends_with("/redirect-ok") {
            redirect("https://api.douban.com/top250")
        } else if url.ends_with("/redirect-evil") {
            redirect("https://evil.com/steal")
        } else if url.ends_with("/redirect-loop") {
            redirect(url)
        } else {
            Ok(Reply::text(
                r#"{"items":[{"id":"1","title":"肖申克的救赎"},{"id":"2","title":"霸王别姬"}]}"#,
            ))
        };
        Box::pin(async move { body })
    }
}

struct Hang;

impl Fetcher for Hang {
    fn send(&self, _: Request) -> FetchFuture {
        Box::pin(std::future::pending())
    }
}

const SCRIPT: &str = r#"
const BASE = "https://m.douban.com/rexxar/api/v2";
export async function lists() {
  const text = await http.get(BASE + "/top250", { Referer: "https://m.douban.com/" });
  return JSON.parse(text).items.map((i) => ({ id: i.id, title: i.title }));
}
export function echo(a, b) { return { a, b }; }
export function nothing() {}
export async function forbidden() { return await http.get("https://evil.com/x"); }
export async function failing() {
  try { await http.get(BASE + "/fail"); } catch (e) { return "捕获：" + e.message; }
}
export async function follow(path) { return JSON.parse(await http.get(BASE + path, { Referer: "r" })).items.length; }
export function spin() { while (true) {} }
export function settings() {
  let written = true;
  try { config.TOKEN = "改"; } catch (e) { written = !(e instanceof TypeError); }
  return [config.TOKEN, written, config.OTHER ?? null, Object.keys(config)];
}
export function boom() { throw new Error("坏了"); }
export const catalog = {
  prefix: "榜单",
  title(id) { return `${this.prefix}${id}`; },
  async adult() { return [config.ADULT, typeof config.ADULT]; },
};
export async function rejected() { throw new Error("异步坏了"); }
"#;

const STOPPABLE: &str = r#"
export async function hang() { return await http.get("https://m.douban.com/slow"); }
export async function swallow() {
  try { await http.get("https://m.douban.com/slow"); } catch (e) { return "接住了：" + e.message; }
}
export function spin() { while (true) {} }
export async function nap() { await util.sleep(5000); return "睡醒了"; }
export function answer(n) { return n * 2; }
"#;

fn run(export: &str, args: &[Value]) -> (Result<Value, String>, Rc<Fake>) {
    let fake = Rc::new(Fake::default());
    let hosts = ["douban.com".to_owned()];
    let cfg = [
        ("TOKEN".to_owned(), json!("abc")),
        ("ADULT".to_owned(), json!(true)),
    ];
    let sb = sandbox("test", &hosts, &cfg, Services::with_fetcher(fake.clone()));
    (
        block_on(call(SCRIPT, &sb, export, args)).map_err(|e| e.to_string()),
        fake,
    )
}

fn run_stoppable(export: &str, services: Services) -> Result<Value, ScriptError> {
    let hosts = ["douban.com".to_owned()];
    let sb = sandbox("test", &hosts, &[], services);
    block_on(call(STOPPABLE, &sb, export, &[]))
}

fn cancel_later(services: &Services, ms: u64) {
    let token = services.cancel.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(ms));
        token.cancel();
    });
}

#[test]
fn calls_async_export_through_host_network() {
    let (result, fake) = run("lists", &[]);
    assert_eq!(
        result.unwrap(),
        json!([{ "id": "1", "title": "肖申克的救赎" }, { "id": "2", "title": "霸王别姬" }])
    );
    let requests = fake.0.borrow();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].0, "https://m.douban.com/rexxar/api/v2/top250");
    assert_eq!(
        requests[0].1,
        [("Referer".to_owned(), "https://m.douban.com/".to_owned())]
    );
}

#[test]
fn sync_export_and_arguments() {
    assert_eq!(
        run("echo", &[json!("x"), json!({ "n": 2 })]).0.unwrap(),
        json!({ "a": "x", "b": { "n": 2 } })
    );
    assert_eq!(run("nothing", &[]).0.unwrap(), Value::Null);
}

#[test]
fn undeclared_hosts_are_refused() {
    let (result, fake) = run("forbidden", &[]);
    assert!(result.unwrap_err().contains("不在插件声明的域名内"));
    assert!(fake.0.borrow().is_empty());
}

#[test]
fn redirects_are_checked_per_hop() {
    let (result, fake) = run("follow", &[json!("/redirect-ok")]);
    assert_eq!(result.unwrap(), json!(2));
    {
        let reqs = fake.0.borrow();
        assert_eq!(
            (reqs.len(), reqs[1].0.as_str()),
            (2, "https://api.douban.com/top250")
        );
        assert_eq!(reqs[1].1, [("Referer".to_owned(), "r".to_owned())]);
    }
    let (result, fake) = run("follow", &[json!("/redirect-evil")]);
    assert!(
        result
            .unwrap_err()
            .contains("不允许访问 https://evil.com/steal")
    );
    assert_eq!(fake.0.borrow().len(), 1);
    let (result, fake) = run("follow", &[json!("/redirect-loop")]);
    assert!(result.unwrap_err().contains("重定向次数过多"));
    assert_eq!(fake.0.borrow().len(), 6);
}

#[test]
fn network_failure_is_catchable() {
    assert_eq!(run("failing", &[]).0.unwrap(), json!("捕获：请求超时"));
}

#[test]
fn infinite_loop_is_interrupted() {
    assert!(
        run("spin", &[])
            .0
            .unwrap_err()
            .starts_with("插件的 spin 出错")
    );
}

#[test]
fn sync_and_async_exceptions_become_errors() {
    assert!(run("boom", &[]).0.unwrap_err().contains("坏了"));
    assert!(run("rejected", &[]).0.unwrap_err().contains("异步坏了"));
}

#[test]
fn missing_export_and_syntax_error() {
    assert_eq!(
        run("missing", &[]).0.unwrap_err(),
        "插件没有导出函数 missing"
    );
    let sb = sandbox(
        "test",
        &[],
        &[],
        Services::with_fetcher(Rc::new(Fake::default())),
    );
    assert_eq!(
        block_on(call(SCRIPT, &sb, "missing", &[])),
        Err(ScriptError::MissingExport("missing".to_owned()))
    );
    assert!(
        block_on(call("export function (", &sb, "x", &[]))
            .unwrap_err()
            .to_string()
            .starts_with("插件脚本有语法错误")
    );
}

#[test]
fn host_allow_list() {
    let hosts = ["douban.com".to_owned(), "*.tmdb.org".to_owned()];
    for (url, expected) in [
        ("https://douban.com/x", true),
        ("https://m.douban.com:443/x?y", true),
        ("HTTPS://API.TMDB.ORG/3", true),
        ("https://m.douban.com./x", true),
        ("https://evildouban.com/", false),
        ("https://douban.com.evil.com/", false),
        ("https://user@evil.com/douban.com", false),
        ("file:///etc/passwd", false),
        ("not a url", false),
    ] {
        assert_eq!(allowed_url(url, &hosts).is_some(), expected, "{url}");
    }
    assert!(allowed_url("https://x.com/", &[]).is_none());
    let any = ["*".to_owned()];
    assert!(allowed_url("https://任意.example/x", &any).is_some());
    assert!(allowed_url("ftp://a.com/", &any).is_none());
}

#[test]
fn host_allow_list_resists_tricky_urls() {
    let hosts = ["m.douban.com".to_owned()];
    for (url, expected) in [
        ("https://evil.com\\@m.douban.com/", None),
        ("https://m%2Edouban.com/x", Some("https://m.douban.com/x")),
        ("https://evil%2Ecom/", None),
        (
            " HTTPS://M.Douban.COM/a b?q=中 ",
            Some("https://m.douban.com/a%20b?q=%E4%B8%AD"),
        ),
    ] {
        assert_eq!(allowed_url(url, &hosts).as_deref(), expected, "{url}");
    }
}

#[test]
fn config_is_read_only() {
    assert_eq!(
        run("settings", &[]).0.unwrap(),
        json!(["abc", false, null, ["TOKEN", "ADULT"]])
    );
}

#[test]
fn calls_functions_on_exported_objects() {
    assert_eq!(
        run("catalog.title", &[json!("1")]).0.unwrap(),
        json!("榜单1")
    );
    assert_eq!(
        run("catalog.adult", &[]).0.unwrap(),
        json!([true, "boolean"])
    );
    for export in [
        "catalog.missing",
        "catalog.prefix",
        "source.search",
        "boom.x",
    ] {
        assert_eq!(
            run(export, &[]).0.unwrap_err(),
            format!("插件没有导出函数 {export}")
        );
    }
}

#[test]
fn cancels_waiting_request() {
    let s = Services::with_fetcher(Rc::new(Hang));
    cancel_later(&s, 30);
    assert_eq!(run_stoppable("hang", s), Err(ScriptError::Cancelled));
}

#[test]
fn caught_cancellation_still_cancels() {
    let s = Services::with_fetcher(Rc::new(Hang));
    cancel_later(&s, 30);
    assert_eq!(run_stoppable("swallow", s), Err(ScriptError::Cancelled));
}

#[test]
fn cancels_busy_script() {
    let s = Services::with_fetcher(Rc::new(Hang));
    cancel_later(&s, 30);
    let start = std::time::Instant::now();
    assert_eq!(run_stoppable("spin", s), Err(ScriptError::Cancelled));
    assert!(
        start.elapsed() < Duration::from_millis(800),
        "{:?}",
        start.elapsed()
    );
}

#[test]
fn call_cancelled_before_start_does_not_run() {
    let s = Services::with_fetcher(Rc::new(Hang));
    s.cancel.cancel();
    assert_eq!(run_stoppable("answer", s), Err(ScriptError::Cancelled));
}

#[test]
fn call_past_deadline_is_interrupted() {
    let s = Services {
        deadline: Duration::from_secs(1),
        ..Services::with_fetcher(Rc::new(Hang))
    };
    assert_eq!(
        run_stoppable("nap", s).unwrap_err().to_string(),
        "插件的 nap 出错：超过 1 秒没有完成，已中断"
    );
}

#[test]
fn second_call_reuses_bytecode() {
    let source = format!("{STOPPABLE}\nexport const marker = {};", line!());
    for n in [1, 2, 3] {
        let sb = sandbox("test", &[], &[], Services::with_fetcher(Rc::new(Hang)));
        assert_eq!(
            block_on(call(&source, &sb, "answer", &[json!(n)])).unwrap(),
            json!(n * 2)
        );
        assert!(super::bytecode::get(&source).is_some());
    }
}

#[test]
fn call_memory_limit_explains_why() {
    const HOG: &str = "export function hog() { const a = []; for (;;) a.push(new ArrayBuffer(1 << 20)); }\n\
        export function caught_hog() { const a = []; try { for (;;) a.push(new ArrayBuffer(1 << 20)); } catch (e) { return a.length; } }\n\
        export function allocate(mb) { const a = []; for (let i = 0; i < mb; i++) a.push(new ArrayBuffer(1 << 20)); return a.length; }\n\
        export function ok() { return 1; }";
    let sb = sandbox(
        "hog",
        &[],
        &[],
        Services::with_fetcher(Rc::new(Fake::default())),
    );
    assert_eq!(
        block_on(call(HOG, &sb, "hog", &[]))
            .unwrap_err()
            .to_string(),
        "插件的 hog 出错：内存不够用（一次调用最多 64 MB，同时运行的插件合计最多 256 MB）"
    );
    // quickjs-jit 0.15+: OOM is uncatchable from JS, so a plugin cannot swallow the limit in try/catch.
    assert_eq!(
        block_on(call(HOG, &sb, "caught_hog", &[]))
            .unwrap_err()
            .to_string(),
        "插件的 caught_hog 出错：内存不够用（一次调用最多 64 MB，同时运行的插件合计最多 256 MB）"
    );
    // Allocations comfortably under the 64 MB ceiling succeed, and subsequent calls recover cleanly.
    assert_eq!(
        block_on(call(HOG, &sb, "allocate", &[json!(48)])).unwrap(),
        json!(48)
    );
    assert_eq!(block_on(call(HOG, &sb, "ok", &[])).unwrap(), json!(1));
}

#[test]
fn orphaned_pending_job_does_not_leak_across_pooled_runtimes() {
    const LEAKY: &str = r#"
export async function race() {
  http.get("https://m.douban.com/slow").catch(() => null);
  return "fast";
}
export function ok(n) { return n + 1; }
"#;
    let hosts = ["douban.com".to_owned()];
    let sb = sandbox("leaky", &hosts, &[], Services::with_fetcher(Rc::new(Hang)));
    assert_eq!(
        block_on(call(LEAKY, &sb, "race", &[])).unwrap(),
        json!("fast")
    );
    assert_eq!(
        block_on(call(LEAKY, &sb, "ok", &[json!(41)])).unwrap(),
        json!(42)
    );
}

#[test]
fn bridge_handles_non_finite_undefined_and_cycles() {
    const EDGE: &str = r#"
export function values() {
  return { a: undefined, b: 1, c: NaN, d: Infinity, e: [undefined, -Infinity, 2] };
}
export function cycle() { const o = {}; o.self = o; return o; }
"#;
    let sb = sandbox(
        "edge",
        &[],
        &[],
        Services::with_fetcher(Rc::new(Fake::default())),
    );
    assert_eq!(
        block_on(call(EDGE, &sb, "values", &[])).unwrap(),
        json!({ "b": 1, "c": null, "d": null, "e": [null, null, 2] })
    );
    assert!(block_on(call(EDGE, &sb, "cycle", &[])).is_err());
}

#[test]
fn bridge_to_json_date_enum_and_getter_error() {
    #[derive(Debug, PartialEq, serde::Deserialize)]
    enum Choice {
        Picked(i32),
    }
    const CASES: &str = r#"
export function dateAndCustom() {
  return {
    when: new Date("2026-01-02T03:04:05.000Z"),
    invalid: new Date(NaN),
    custom: { toJSON() { return { ok: true }; } },
  };
}
export function enumWithUndefined() { return { skip: undefined, Picked: 7 }; }
export function throwingGetter() { return { get boom() { throw new Error("getter exploded"); } }; }
"#;
    let sb = sandbox(
        "bridge-parity",
        &[],
        &[],
        Services::with_fetcher(Rc::new(Fake::default())),
    );
    assert_eq!(
        block_on(call(CASES, &sb, "dateAndCustom", &[])).unwrap(),
        json!({ "when": "2026-01-02T03:04:05.000Z", "invalid": null, "custom": { "ok": true } })
    );
    assert_eq!(
        block_on(call_typed::<Choice>(CASES, &sb, "enumWithUndefined", &[]))
            .unwrap()
            .unwrap(),
        Choice::Picked(7)
    );
    let err = block_on(call(CASES, &sb, "throwingGetter", &[]))
        .unwrap_err()
        .to_string();
    assert!(err.contains("getter exploded"), "{err}");
}
