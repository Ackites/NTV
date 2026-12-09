//! Runtime tests: they use a fake Fetcher and go online for nothing.

use std::{cell::RefCell, rc::Rc};

use serde_json::{Value, json};

use super::{FetchFuture, Fetcher, Sandbox, ScriptError, Services, allowed_url, block_on, call};
use crate::infrastructure::http::{HttpError, Reply, Request};

/// One recorded request: the URL and the headers.
type Sent = (String, Vec<(String, String)>);

/// A Fetcher that records requests and returns fixed text; a URL containing `redirect-` returns a redirect.
#[derive(Default)]
struct Fake {
    requests: RefCell<Vec<Sent>>,
}

impl Fetcher for Fake {
    fn send(&self, request: Request) -> FetchFuture {
        let url = request.url.as_str();
        self.requests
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
// A module is in strict mode: writing a read-only property throws a TypeError
export function settings() {
  let written = true;
  try { config.TOKEN = "改"; } catch (e) { written = !(e instanceof TypeError); }
  return [config.TOKEN, written, config.OTHER ?? null, Object.keys(config)];
}
export function boom() { throw new Error("坏了"); }
// An extension point's functions live on the exported object and are called with it as `this`; config items are given by type
export const catalog = {
  prefix: "榜单",
  title(id) { return `${this.prefix}${id}`; },
  async adult() { return [config.ADULT, typeof config.ADULT]; },
};
export async function rejected() { throw new Error("异步坏了"); }
"#;

fn run(export: &str, args: &[Value]) -> (Result<Value, String>, Rc<Fake>) {
    let fake = Rc::new(Fake::default());
    let hosts = ["douban.com".to_owned()];
    let sandbox = Sandbox {
        plugin: "test",
        hosts: &hosts,
        config: &[
            ("TOKEN".to_owned(), json!("abc")),
            ("ADULT".to_owned(), json!(true)),
        ],
        services: Services::with_fetcher(fake.clone()),
    };
    let result = block_on(call(SCRIPT, &sandbox, export, args)).map_err(|e| e.to_string());
    (result, fake)
}

#[test]
fn calls_async_export_through_host_network() {
    let (result, fake) = run("lists", &[]);
    assert_eq!(
        result.unwrap(),
        json!([{ "id": "1", "title": "肖申克的救赎" }, { "id": "2", "title": "霸王别姬" }])
    );
    let requests = fake.requests.borrow();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].0, "https://m.douban.com/rexxar/api/v2/top250");
    assert_eq!(
        requests[0].1,
        vec![("Referer".to_owned(), "https://m.douban.com/".to_owned())]
    );
}

#[test]
fn sync_export_and_arguments() {
    let (result, _) = run("echo", &[json!("x"), json!({ "n": 2 })]);
    assert_eq!(result.unwrap(), json!({ "a": "x", "b": { "n": 2 } }));
    let (result, _) = run("nothing", &[]);
    assert_eq!(result.unwrap(), Value::Null);
}

#[test]
fn undeclared_hosts_are_refused() {
    let (result, fake) = run("forbidden", &[]);
    assert!(result.unwrap_err().contains("不在插件声明的域名内"));
    assert!(fake.requests.borrow().is_empty());
}

#[test]
fn redirects_are_checked_per_hop() {
    // A redirect to a declared subdomain: followed, headers kept
    let (result, fake) = run("follow", &[json!("/redirect-ok")]);
    assert_eq!(result.unwrap(), json!(2));
    let requests = fake.requests.borrow();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[1].0, "https://api.douban.com/top250");
    assert_eq!(requests[1].1, vec![("Referer".to_owned(), "r".to_owned())]);
    drop(requests);
    // A redirect to an undeclared host: no request is sent
    let (result, fake) = run("follow", &[json!("/redirect-evil")]);
    assert!(
        result
            .unwrap_err()
            .contains("不允许访问 https://evil.com/steal")
    );
    assert_eq!(fake.requests.borrow().len(), 1);
    // A redirect loop: there is a limit
    let (result, fake) = run("follow", &[json!("/redirect-loop")]);
    assert!(result.unwrap_err().contains("重定向次数过多"));
    assert_eq!(fake.requests.borrow().len(), 6);
}

#[test]
fn network_failure_is_catchable() {
    let (result, _) = run("failing", &[]);
    assert_eq!(result.unwrap(), json!("捕获：请求超时"));
}

#[test]
fn infinite_loop_is_interrupted() {
    let (result, _) = run("spin", &[]);
    assert!(result.unwrap_err().starts_with("插件的 spin 出错"));
}

#[test]
fn sync_and_async_exceptions_become_errors() {
    let (result, _) = run("boom", &[]);
    assert!(result.unwrap_err().contains("坏了"));
    let (result, _) = run("rejected", &[]);
    assert!(result.unwrap_err().contains("异步坏了"));
}

#[test]
fn missing_export_and_syntax_error() {
    let (result, _) = run("missing", &[]);
    assert_eq!(result.unwrap_err(), "插件没有导出函数 missing");
    let sandbox = Sandbox {
        plugin: "test",
        hosts: &[],
        config: &[],
        services: Services::with_fetcher(Rc::new(Fake::default())),
    };
    let result = block_on(call(SCRIPT, &sandbox, "missing", &[]));
    assert_eq!(
        result,
        Err(ScriptError::MissingExport("missing".to_owned()))
    );
    let result = block_on(call("export function (", &sandbox, "x", &[]));
    assert!(
        result
            .unwrap_err()
            .to_string()
            .starts_with("插件脚本有语法错误")
    );
}

#[test]
fn host_allow_list() {
    let hosts = ["douban.com".to_owned(), "*.tmdb.org".to_owned()];
    let ok = |url: &str| allowed_url(url, &hosts).is_some();
    assert!(ok("https://douban.com/x"));
    assert!(ok("https://m.douban.com:443/x?y"));
    assert!(ok("HTTPS://API.TMDB.ORG/3"));
    assert!(ok("https://m.douban.com./x"));
    assert!(!ok("https://evildouban.com/"));
    assert!(!ok("https://douban.com.evil.com/"));
    assert!(!ok("https://user@evil.com/douban.com"));
    assert!(!ok("file:///etc/passwd"));
    assert!(!ok("not a url"));
    assert!(allowed_url("https://x.com/", &[]).is_none());
    // A lone * is any host (still http / https only)
    let any = ["*".to_owned()];
    assert!(allowed_url("https://任意.example/x", &any).is_some());
    assert!(allowed_url("ftp://a.com/", &any).is_none());
}

#[test]
fn host_allow_list_resists_tricky_urls() {
    let hosts = ["m.douban.com".to_owned()];
    // A backslash counts as a slash in an http(s) URL: the real host is evil.com
    assert_eq!(
        allowed_url("https://evil.com\\@m.douban.com/", &hosts),
        None
    );
    // A percent-encoded host is decoded before comparing
    assert_eq!(
        allowed_url("https://m%2Edouban.com/x", &hosts).as_deref(),
        Some("https://m.douban.com/x")
    );
    assert_eq!(allowed_url("https://evil%2Ecom/", &hosts), None);
    // What reaches the network layer on success is the normalized URL
    assert_eq!(
        allowed_url(" HTTPS://M.Douban.COM/a b?q=中 ", &hosts).as_deref(),
        Some("https://m.douban.com/a%20b?q=%E4%B8%AD")
    );
}

#[test]
fn config_is_read_only() {
    let (result, _) = run("settings", &[]);
    assert_eq!(
        result.unwrap(),
        json!(["abc", false, null, ["TOKEN", "ADULT"]])
    );
}

#[test]
fn calls_functions_on_exported_objects() {
    let (result, _) = run("catalog.title", &[json!("1")]);
    assert_eq!(result.unwrap(), json!("榜单1"));
    let (result, _) = run("catalog.adult", &[]);
    assert_eq!(result.unwrap(), json!([true, "boolean"]));
    // A missing object or function, or one that is not a function, all count as "not exported" (which is how optional functions are skipped)
    for export in [
        "catalog.missing",
        "catalog.prefix",
        "source.search",
        "boom.x",
    ] {
        let (result, _) = run(export, &[]);
        assert_eq!(result.unwrap_err(), format!("插件没有导出函数 {export}"));
    }
}

/// A network that never answers (a hung server).
struct Hang;

impl Fetcher for Hang {
    fn send(&self, _: Request) -> FetchFuture {
        Box::pin(std::future::pending())
    }
}

const STOPPABLE: &str = r#"
export async function hang() { return await http.get("https://m.douban.com/slow"); }
export async function swallow() {
  try { await http.get("https://m.douban.com/slow"); } catch (e) { return "接住了：" + e.message; }
}
export function spin() { while (true) {} }
export async function nap() { await util.sleep(5000); return "睡醒了"; }
export function answer(n) { return n * 2; }
"#;

/// Runs `STOPPABLE`'s `export` in the sandbox; the cancellation token in `services` can be cancelled from another thread.
fn run_stoppable(export: &str, services: Services) -> Result<Value, ScriptError> {
    let hosts = ["douban.com".to_owned()];
    let sandbox = Sandbox {
        plugin: "test",
        hosts: &hosts,
        config: &[],
        services,
    };
    block_on(call(STOPPABLE, &sandbox, export, &[]))
}

/// Cancels on another thread after `ms` milliseconds.
fn cancel_later(services: &Services, ms: u64) {
    let token = services.cancel.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(ms));
        token.cancel();
    });
}

#[test]
fn cancels_waiting_request() {
    let services = Services::with_fetcher(Rc::new(Hang));
    cancel_later(&services, 30);
    assert_eq!(run_stoppable("hang", services), Err(ScriptError::Cancelled));
}

#[test]
fn caught_cancellation_still_cancels() {
    let services = Services::with_fetcher(Rc::new(Hang));
    cancel_later(&services, 30);
    assert_eq!(
        run_stoppable("swallow", services),
        Err(ScriptError::Cancelled)
    );
}

#[test]
fn cancels_busy_script() {
    let services = Services::with_fetcher(Rc::new(Hang));
    cancel_later(&services, 30);
    let start = std::time::Instant::now();
    assert_eq!(run_stoppable("spin", services), Err(ScriptError::Cancelled));
    // No need to wait for the instruction cap (a second or two)
    assert!(
        start.elapsed() < std::time::Duration::from_millis(800),
        "{:?}",
        start.elapsed()
    );
}

#[test]
fn call_cancelled_before_start_does_not_run() {
    let services = Services::with_fetcher(Rc::new(Hang));
    services.cancel.cancel();
    assert_eq!(
        run_stoppable("answer", services),
        Err(ScriptError::Cancelled)
    );
}

#[test]
fn call_past_deadline_is_interrupted() {
    let services = Services {
        deadline: std::time::Duration::from_secs(1),
        ..Services::with_fetcher(Rc::new(Hang))
    };
    let e = run_stoppable("nap", services).unwrap_err().to_string();
    assert_eq!(e, "插件的 nap 出错：超过 1 秒没有完成，已中断");
}

#[test]
fn second_call_reuses_bytecode() {
    let source = format!("{STOPPABLE}\nexport const marker = {};", line!());
    let hosts: [String; 0] = [];
    for n in [1, 2, 3] {
        let sandbox = Sandbox {
            plugin: "test",
            hosts: &hosts,
            config: &[],
            services: Services::with_fetcher(Rc::new(Hang)),
        };
        let v = block_on(call(&source, &sandbox, "answer", &[json!(n)])).unwrap();
        assert_eq!(v, json!(n * 2));
        assert!(super::bytecode::get(&source).is_some());
    }
}

#[test]
fn call_memory_limit_explains_why() {
    const HOG: &str = "export function hog() { const a = []; for (;;) a.push(new ArrayBuffer(1 << 20)); }\n\
        export function count() { const a = []; try { for (;;) a.push(new ArrayBuffer(1 << 20)); } catch (e) { return a.length; } }
        export function ok() { return 1; }";
    let sandbox = Sandbox {
        plugin: "hog",
        hosts: &[],
        config: &[],
        services: Services::with_fetcher(Rc::new(Fake::default())),
    };
    let e = block_on(call(HOG, &sandbox, "hog", &[])).unwrap_err();
    assert_eq!(
        e.to_string(),
        "插件的 hog 出错：内存不够用（一次调用最多 64 MB，同时运行的插件合计最多 256 MB）"
    );
    // What stops it is this call's own limit (about 64 blocks of 1 MB), not the global total
    let blocks = block_on(call(HOG, &sandbox, "count", &[]))
        .unwrap()
        .as_u64()
        .unwrap();
    assert!((50..64).contains(&blocks), "{blocks}");
    // Later calls work as usual
    assert_eq!(block_on(call(HOG, &sandbox, "ok", &[])).unwrap(), json!(1));
}

#[test]
fn orphaned_pending_job_does_not_leak_across_pooled_runtimes() {
    const LEAKY: &str = r#"
export async function race() {
  // Start a request that never settles and return without awaiting it.
  http.get("https://m.douban.com/slow").catch(() => null);
  return "fast";
}
export function ok(n) { return n + 1; }
"#;
    let hosts = ["douban.com".to_owned()];
    let sandbox = Sandbox {
        plugin: "leaky",
        hosts: &hosts,
        config: &[],
        services: Services::with_fetcher(Rc::new(Hang)),
    };
    assert_eq!(
        block_on(call(LEAKY, &sandbox, "race", &[])).unwrap(),
        json!("fast")
    );
    // Subsequent call on the same thread must run cleanly without polling the orphaned future.
    assert_eq!(
        block_on(call(LEAKY, &sandbox, "ok", &[json!(41)])).unwrap(),
        json!(42)
    );
}

#[test]
fn bridge_handles_non_finite_undefined_and_cycles() {
    const EDGE: &str = r#"
export function values() {
  return { a: undefined, b: 1, c: NaN, d: Infinity, e: [undefined, -Infinity, 2] };
}
export function cycle() {
  const o = {};
  o.self = o;
  return o;
}
"#;
    let sandbox = Sandbox {
        plugin: "edge",
        hosts: &[],
        config: &[],
        services: Services::with_fetcher(Rc::new(Fake::default())),
    };
    assert_eq!(
        block_on(call(EDGE, &sandbox, "values", &[])).unwrap(),
        json!({ "b": 1, "c": null, "d": null, "e": [null, null, 2] })
    );
    assert!(block_on(call(EDGE, &sandbox, "cycle", &[])).is_err());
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
export function enumWithUndefined() {
  return { skip: undefined, Picked: 7 };
}
export function throwingGetter() {
  return { get boom() { throw new Error("getter exploded"); } };
}
"#;
    let sandbox = Sandbox {
        plugin: "bridge-parity",
        hosts: &[],
        config: &[],
        services: Services::with_fetcher(Rc::new(Fake::default())),
    };
    assert_eq!(
        block_on(call(CASES, &sandbox, "dateAndCustom", &[])).unwrap(),
        json!({
            "when": "2026-01-02T03:04:05.000Z",
            "invalid": null,
            "custom": { "ok": true }
        })
    );
    assert_eq!(
        block_on(super::call_typed::<Choice>(
            CASES,
            &sandbox,
            "enumWithUndefined",
            &[]
        ))
        .unwrap()
        .unwrap(),
        Choice::Picked(7)
    );
    let err = block_on(call(CASES, &sandbox, "throwingGetter", &[]))
        .unwrap_err()
        .to_string();
    assert!(err.contains("getter exploded"), "{err}");
}
