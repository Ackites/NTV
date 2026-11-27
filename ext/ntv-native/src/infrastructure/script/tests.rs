//! Runtime tests: they use a fake Fetcher and go online for nothing.

use std::{cell::RefCell, rc::Rc};

use serde_json::{Value, json};

use super::{FetchFuture, Fetcher, Sandbox, ScriptError, Services, allowed_url, block_on, call};
use crate::infrastructure::http::{Reply, Request};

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
            Err("请求超时".to_owned())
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
fn 调用异步导出并经宿主联网() {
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
fn 同步导出与参数() {
    let (result, _) = run("echo", &[json!("x"), json!({ "n": 2 })]);
    assert_eq!(result.unwrap(), json!({ "a": "x", "b": { "n": 2 } }));
    let (result, _) = run("nothing", &[]);
    assert_eq!(result.unwrap(), Value::Null);
}

#[test]
fn 声明域名之外的请求被拒绝() {
    let (result, fake) = run("forbidden", &[]);
    assert!(result.unwrap_err().contains("不在插件声明的域名内"));
    assert!(fake.requests.borrow().is_empty());
}

#[test]
fn 重定向逐跳检查域名() {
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
fn 网络失败可在脚本里捕获() {
    let (result, _) = run("failing", &[]);
    assert_eq!(result.unwrap(), json!("捕获：请求超时"));
}

#[test]
fn 死循环被迭代上限挡住() {
    let (result, _) = run("spin", &[]);
    assert!(result.unwrap_err().starts_with("插件的 spin 出错"));
}

#[test]
fn 同步与异步异常都转成错误() {
    let (result, _) = run("boom", &[]);
    assert!(result.unwrap_err().contains("坏了"));
    let (result, _) = run("rejected", &[]);
    assert!(result.unwrap_err().contains("异步坏了"));
}

#[test]
fn 缺少导出与语法错误() {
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
fn 域名白名单() {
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
fn 域名白名单_按标准解析_不被特殊写法绕过() {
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
fn 配置项只读() {
    let (result, _) = run("settings", &[]);
    assert_eq!(
        result.unwrap(),
        json!(["abc", false, null, ["TOKEN", "ADULT"]])
    );
}

#[test]
fn 调用导出对象里的函数() {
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
