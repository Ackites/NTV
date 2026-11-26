//!

use serde_json::{Value, json};

use super::{Response, endpoint, parse};
use crate::{
    application::builtins::NativeFuture,
    domain::SourceDetail,
    infrastructure::{http, script::ScriptError},
};

pub const MANIFEST: &str = "\
// ==NTVPlugin==
// @id          maccms
// @name        苹果 CMS
// @version     1
// @api         1
// @provides    source
// @description 苹果 CMS V10 采集接口（JSON / XML，兼容海洋、飞飞等 CMS 资源站）；每个资源站添加为一个播放源
// @hosts       *
// @field       api url 接口地址
// ==/NTVPlugin==
";

pub fn call(export: String, args: Vec<Value>, config: Vec<(String, String)>) -> NativeFuture {
    Box::pin(async move {
        let api = config
            .into_iter()
            .find_map(|(name, value)| (name == "api").then_some(value))
            .ok_or_else(|| failed("请填写接口地址"))?;
        let base = endpoint::normalize(&api).map_err(failed)?;
        match export.as_str() {
            "validate" => {
                request(&base, &[("ac", "list")]).await?;
                Ok(json!({ "api": base }))
            }
            "search" => {
                let keyword = args.first().and_then(Value::as_str).unwrap_or_default();
                let page = page_arg(args.get(1)).to_string();
                let query = [("ac", "detail"), ("wd", keyword), ("pg", page.as_str())];
                Ok(page_json(request(&base, &query).await?))
            }
            "detail" => {
                let id = args.first().and_then(Value::as_str).unwrap_or_default();
                let items = request(&base, &[("ac", "detail"), ("ids", id)])
                    .await?
                    .items;
                Ok(pick(items, id).map_or(Value::Null, to_json))
            }
            _ => Err(ScriptError::MissingExport(export)),
        }
    })
}

fn failed(e: impl std::fmt::Display) -> ScriptError {
    ScriptError::Failed(e.to_string())
}

fn page_arg(value: Option<&Value>) -> u64 {
    value.and_then(Value::as_u64).unwrap_or(1).max(1)
}

async fn request(base: &str, query: &[(&str, &str)]) -> Result<Response, ScriptError> {
    let text = http::get_text(&endpoint::url(base, query))
        .await
        .map_err(failed)?;
    parse(&text).map_err(failed)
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

    #[test]
    fn 缺少接口地址或不认识的导出() {
        let e = block_on(call("search".into(), vec![], vec![])).unwrap_err();
        assert_eq!(e.to_string(), "请填写接口地址");
        let config = vec![("api".to_owned(), "ftp://a.com/".to_owned())];
        let e = block_on(call("search".into(), vec![], config)).unwrap_err();
        assert!(e.to_string().contains("http"), "{e}");
        let config = vec![("api".to_owned(), "https://a.com/".to_owned())];
        let e = block_on(call("lists".into(), vec![], config)).unwrap_err();
        assert_eq!(e, ScriptError::MissingExport("lists".to_owned()));
    }
}
