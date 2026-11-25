//! Runtime tests: they use a fake Fetcher and go online for nothing.

use std::{cell::RefCell, rc::Rc};

use serde_json::{Value, json};

use super::{FetchFuture, Fetcher, block_on, call, host::is_allowed};

/// One recorded request: the URL and the headers.
type Request = (String, Vec<(String, String)>);

#[derive(Default)]
struct Fake {
    requests: RefCell<Vec<Request>>,
}

impl Fetcher for Fake {
    fn get(&self, url: &str, headers: Vec<(String, String)>) -> FetchFuture {
        self.requests.borrow_mut().push((url.to_owned(), headers));
        let body = if url.contains("fail") {
            Err("请求超时".to_owned())
        } else {
            Ok(
                r#"{"items":[{"id":"1","title":"肖申克的救赎"},{"id":"2","title":"霸王别姬"}]}"#
                    .to_owned(),
            )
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
export function spin() { while (true) {} }
// A module is in strict mode: writing a read-only property throws a TypeError
export function config() {
  let written = true;
  try { env.TOKEN = "改"; } catch (e) { written = !(e instanceof TypeError); }
  return [env.TOKEN, written, env.OTHER ?? null, Object.keys(env)];
}
export function boom() { throw new Error("坏了"); }
export async function rejected() { throw new Error("异步坏了"); }
"#;

fn run(export: &str, args: &[Value]) -> (Result<Value, String>, Rc<Fake>) {
    let fake = Rc::new(Fake::default());
    let hosts = ["douban.com".to_owned()];
    let result = block_on(call(
        SCRIPT,
        &hosts,
        &[("TOKEN".to_owned(), "abc".to_owned())],
        fake.clone(),
        export,
        args,
    ))
    .map_err(|e| e.0);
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
    assert!(result.unwrap_err().contains("不在扩展声明的域名内"));
    assert!(fake.requests.borrow().is_empty());
}

#[test]
fn 网络失败可在脚本里捕获() {
    let (result, _) = run("failing", &[]);
    assert_eq!(result.unwrap(), json!("捕获：请求超时"));
}

#[test]
fn 死循环被迭代上限挡住() {
    let (result, _) = run("spin", &[]);
    assert!(result.unwrap_err().starts_with("扩展的 spin 出错"));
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
    assert_eq!(result.unwrap_err(), "扩展没有导出函数 missing");
    let fake: Rc<dyn Fetcher> = Rc::new(Fake::default());
    let result = block_on(call("export function (", &[], &[], fake, "x", &[]));
    assert!(result.unwrap_err().0.starts_with("扩展脚本有语法错误"));
}

#[test]
fn 域名白名单() {
    let hosts = ["douban.com".to_owned(), "*.tmdb.org".to_owned()];
    assert!(is_allowed("https://douban.com/x", &hosts));
    assert!(is_allowed("https://m.douban.com:443/x?y", &hosts));
    assert!(is_allowed("HTTPS://API.TMDB.ORG/3", &hosts));
    assert!(!is_allowed("https://evildouban.com/", &hosts));
    assert!(!is_allowed("https://douban.com.evil.com/", &hosts));
    assert!(!is_allowed("https://user@evil.com/douban.com", &hosts));
    assert!(!is_allowed("file:///etc/passwd", &hosts));
    assert!(!is_allowed("https://x.com/", &[]));
}

#[test]
fn 配置项只读() {
    let (result, _) = run("config", &[]);
    assert_eq!(result.unwrap(), json!(["abc", false, null, ["TOKEN"]]));
}
