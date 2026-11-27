//!
//!

use serde_json::{Value, json};

use super::{ParseError, Response, endpoint, parse};
use crate::{
    application::builtins::NativeFuture,
    domain::SourceDetail,
    infrastructure::{
        http::{self, HttpError},
        script::ScriptError,
    },
};

pub const MANIFEST: &str = "\
// ==NTVPlugin==
// @id          maccms
// @name        苹果 CMS
// @version     3
// @api         2
// @provides    source
// @description 苹果 CMS 采集接口（V10 / V8，JSON / XML / 海洋 xmlsea，UTF-8 / GBK；兼容海洋、飞飞、马克斯、赞片、赤兔等 CMS 资源站）；每个资源站添加为一个播放源
// @hosts       *
// @field       api url 接口地址
// ==/NTVPlugin==
";

pub fn call(export: String, args: Vec<Value>, config: Vec<(String, Value)>) -> NativeFuture {
    Box::pin(run(Nsh, export, args, config))
}

trait Get {
    async fn get(&self, url: &str) -> Result<String, HttpError>;
}

struct Nsh;

impl<T: Get> Get for &T {
    async fn get(&self, url: &str) -> Result<String, HttpError> {
        (**self).get(url).await
    }
}

impl Get for Nsh {
    async fn get(&self, url: &str) -> Result<String, HttpError> {
        http::get_text(url).await
    }
}

async fn run(
    net: impl Get,
    export: String,
    args: Vec<Value>,
    config: Vec<(String, Value)>,
) -> Result<Value, ScriptError> {
    if !matches!(
        export.as_str(),
        "source.validate" | "source.search" | "source.detail"
    ) {
        return Err(ScriptError::MissingExport(export));
    }
    let api = config
        .into_iter()
        .find_map(|(name, value)| (name == "api").then_some(value))
        .and_then(|v| v.as_str().map(str::to_owned))
        .ok_or_else(|| failed("请填写接口地址"))?;
    let base = endpoint::normalize(&api).map_err(failed)?;
    match export.as_str() {
        "source.validate" => {
            fetch(&net, &base, &[("ac", "list")])
                .await
                .map_err(failed)?;
            match vod(&net, &base, &[("wd", SEARCH_PROBE), ("pg", "1")]).await {
                Err(Failure::Parse(ParseError::Api(message))) => Err(failed(format!(
                    "资源站不支持按片名搜索（{message}），无法用来找片"
                ))),
                Err(e) => Err(failed(e)),
                Ok(_) => Ok(json!({ "api": base })),
            }
        }
        "source.search" => {
            let keyword = args.first().and_then(Value::as_str).unwrap_or_default();
            let page = page_arg(args.get(1)).to_string();
            let response = vod(&net, &base, &[("wd", keyword), ("pg", page.as_str())]).await;
            Ok(page_json(response.map_err(failed)?))
        }
        "source.detail" => {
            let id = args.first().and_then(Value::as_str).unwrap_or_default();
            let items = vod(&net, &base, &[("ids", id)])
                .await
                .map_err(failed)?
                .items;
            Ok(pick(items, id).map_or(Value::Null, to_json))
        }
        _ => Err(ScriptError::MissingExport(export)),
    }
}

const SEARCH_PROBE: &str = "爱";

#[derive(Debug)]
enum Failure {
    Http(HttpError),
    Parse(ParseError),
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Http(e) => e.fmt(f),
            Self::Parse(e) => e.fmt(f),
        }
    }
}

impl Failure {
    fn unsupported(&self) -> bool {
        matches!(
            self,
            Self::Http(HttpError::Status(_))
                | Self::Parse(ParseError::Unrecognized(_) | ParseError::Malformed(_))
        )
    }
}

fn failed(e: impl std::fmt::Display) -> ScriptError {
    ScriptError::Failed(e.to_string())
}

fn page_arg(value: Option<&Value>) -> u64 {
    value.and_then(Value::as_u64).unwrap_or(1).max(1)
}

async fn fetch(net: &impl Get, base: &str, query: &[(&str, &str)]) -> Result<Response, Failure> {
    let text = net
        .get(&endpoint::url(base, query))
        .await
        .map_err(Failure::Http)?;
    parse(&text).map_err(Failure::Parse)
}

async fn vod(net: &impl Get, base: &str, params: &[(&str, &str)]) -> Result<Response, Failure> {
    let with = |ac: &'static str| {
        let mut query = vec![("ac", ac)];
        query.extend_from_slice(params);
        query
    };
    match fetch(net, base, &with("detail")).await {
        Err(e) if e.unsupported() => fetch(net, base, &with("videolist")).await.map_err(|retry| {
            log::info!("maccms: ac=detail 失败（{e}），ac=videolist 也失败（{retry}）：{base}");
            retry
        }),
        result => result,
    }
}

fn page_json(response: Response) -> Value {
    let has_more = response.page < response.page_count;
    let items: Vec<Value> = response
        .items
        .into_iter()
        .map(|v| serde_json::to_value(v.item).unwrap_or_default())
        .collect();
    json!({ "items": items, "hasMore": has_more })
}

fn to_json(detail: SourceDetail) -> Value {
    serde_json::to_value(detail).unwrap_or_default()
}

///
fn pick(mut items: Vec<SourceDetail>, id: &str) -> Option<SourceDetail> {
    match items.iter().position(|v| v.item.id == id) {
        Some(index) => Some(items.swap_remove(index)),
        None if items.len() == 1 => items.pop(),
        None => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{domain::SourceItem, infrastructure::script::block_on};

    fn vod(id: &str) -> SourceDetail {
        SourceDetail {
            item: SourceItem {
                id: id.to_owned(),
                title: format!("片{id}"),
                ..SourceItem::default()
            },
            ..SourceDetail::default()
        }
    }

    #[test]
    fn 详情只取请求的那一部() {
        let id = |v: Option<SourceDetail>| v.map(|v| v.item.id);
        assert_eq!(id(pick(vec![vod("7")], "7")), Some("7".to_owned()));
        // A single returned work is taken (a few sites write ids differently, with a leading zero)
        assert_eq!(id(pick(vec![vod("07")], "7")), Some("07".to_owned()));
        assert_eq!(
            id(pick(vec![vod("1"), vod("7"), vod("9")], "7")),
            Some("7".to_owned())
        );
        assert_eq!(id(pick(vec![vod("1"), vod("9")], "7")), None);
        assert_eq!(id(pick(Vec::new(), "7")), None);
    }

    #[test]
    fn 搜索结果按约定交出() {
        let fixture = std::fs::read_to_string(format!(
            "{}/tests/fixtures/maccms/lz-search.json",
            env!("CARGO_MANIFEST_DIR")
        ))
        .unwrap();
        let value = page_json(parse(&fixture).unwrap());
        assert_eq!(value["hasMore"], json!(true));
        let first = &value["items"][0];
        assert!(first["id"].is_string() && first["title"].is_string());
        assert!(first.get("lines").is_none());
    }

    #[test]
    fn 详情按约定交出且可被整理() {
        let fixture = std::fs::read_to_string(format!(
            "{}/tests/fixtures/maccms/lz-detail-xml.xml",
            env!("CARGO_MANIFEST_DIR")
        ))
        .unwrap();
        let detail = parse(&fixture).unwrap().items.remove(0);
        let value = to_json(detail.clone());
        assert_eq!(value["lines"][0]["episodes"][0]["playable"], json!(true));
        let back: SourceDetail = serde_json::from_value(value).unwrap();
        assert_eq!(back.normalize().unwrap(), detail);
    }

    struct Site {
        routes: Vec<(&'static str, Result<&'static str, HttpError>)>,
        log: std::cell::RefCell<Vec<String>>,
    }

    impl Get for Site {
        async fn get(&self, url: &str) -> Result<String, HttpError> {
            self.log.borrow_mut().push(url.to_owned());
            let ac = url
                .split(['?', '&'])
                .find_map(|p| p.strip_prefix("ac="))
                .unwrap_or_default();
            match self.routes.iter().find(|(a, _)| *a == ac) {
                Some((_, Ok(body))) => Ok((*body).to_owned()),
                Some((_, Err(e))) => Err(e.clone()),
                None => Err(HttpError::Status(404)),
            }
        }
    }

    fn site(routes: Vec<(&'static str, Result<&'static str, HttpError>)>) -> Site {
        Site {
            routes,
            log: Default::default(),
        }
    }

    const LIST: &str = r#"{"code":1,"page":1,"pagecount":1,"total":0,"list":[]}"#;
    const ONE: &str = r#"{"code":1,"page":1,"pagecount":3,"list":[{"vod_id":7,"vod_name":"片7","vod_play_from":"m3u8","vod_play_url":"第1集$https://a.com/1.m3u8"}]}"#;

    fn api() -> Vec<(String, Value)> {
        vec![("api".to_owned(), json!("a.com/api.php/provide/vod/at/xml"))]
    }

    #[test]
    fn 测试连接_规范化地址并试搜索() {
        let s = site(vec![("list", Ok(LIST)), ("detail", Ok(ONE))]);
        let v = block_on(run(&s, "source.validate".into(), vec![], api())).unwrap();
        assert_eq!(v, json!({ "api": "http://a.com/api.php/provide/vod/" }));
        let log = s.log.borrow();
        assert_eq!(log.len(), 2);
        assert!(
            log[1].contains("ac=detail") && log[1].contains("wd="),
            "{log:?}"
        );
    }

    #[test]
    fn 测试连接_禁止关键字搜索的站拒绝添加() {
        let forbid = r#"{"code":1002,"msg":"Current API forbids keyword search."}"#;
        let s = site(vec![
            ("list", Ok(LIST)),
            ("detail", Ok(forbid)),
            ("videolist", Ok(forbid)),
        ]);
        let e = block_on(run(&s, "source.validate".into(), vec![], api())).unwrap_err();
        assert!(e.to_string().contains("不支持按片名搜索"), "{e}");
        assert_eq!(s.log.borrow().len(), 2);
    }

    #[test]
    fn 不认_ac_detail_的老站退回_videolist() {
        let page = "<!DOCTYPE html><html><body>首页</body></html>";
        let s = site(vec![("detail", Ok(page)), ("videolist", Ok(ONE))]);
        let v = block_on(run(
            &s,
            "source.search".into(),
            vec![json!("片"), json!(1)],
            api(),
        ))
        .unwrap();
        assert_eq!(v["items"][0]["id"], json!("7"));
        assert_eq!(v["hasMore"], json!(true));
        let v = block_on(run(&s, "source.detail".into(), vec![json!("7")], api())).unwrap();
        assert_eq!(
            v["lines"][0]["episodes"][0]["url"],
            json!("https://a.com/1.m3u8")
        );
        let s = site(vec![("videolist", Ok(ONE))]);
        assert!(block_on(run(&s, "source.detail".into(), vec![json!("7")], api())).is_ok());
    }

    #[test]
    fn 超时与网络错误不重试() {
        let s = site(vec![
            ("detail", Err(HttpError::Timeout)),
            ("videolist", Ok(ONE)),
        ]);
        let e = block_on(run(&s, "source.detail".into(), vec![json!("7")], api())).unwrap_err();
        assert_eq!(e.to_string(), "请求超时");
        assert_eq!(s.log.borrow().len(), 1);
    }

    #[test]
    fn 缺少接口地址或不认识的导出() {
        let e = block_on(call("source.search".into(), vec![], vec![])).unwrap_err();
        assert_eq!(e.to_string(), "请填写接口地址");
        let config = vec![("api".to_owned(), json!("ftp://a.com/"))];
        let e = block_on(call("source.search".into(), vec![], config)).unwrap_err();
        assert!(e.to_string().contains("http"), "{e}");
        for export in ["validate", "catalog.lists", "search"] {
            let e = block_on(call(export.into(), vec![], vec![])).unwrap_err();
            assert_eq!(e, ScriptError::MissingExport(export.to_owned()));
        }
    }
}
