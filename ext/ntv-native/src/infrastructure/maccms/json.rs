//!

use serde_json::Value;

use super::{ParseError, Response, play};
use crate::domain::{SourceDetail, SourceItem};

pub(super) fn parse(text: &str) -> Result<Response, ParseError> {
    let root: Value =
        serde_json::from_str(text).map_err(|e| ParseError::Malformed(e.to_string()))?;
    if let Some(code) = root.get("code").and_then(integer)
        && code != 1
    {
        let message = string(&root, "msg").unwrap_or_else(|| format!("code {code}"));
        return Err(ParseError::Api(message));
    }
    let items: Vec<SourceDetail> = array(&root, "list").filter_map(vod).collect();
    Ok(Response {
        page: number(&root, "page").unwrap_or(1),
        page_count: number(&root, "pagecount").unwrap_or(1),
        total: number(&root, "total").unwrap_or(items.len() as u32),
        items,
    })
}

fn vod(v: &Value) -> Option<SourceDetail> {
    Some(SourceDetail {
        item: SourceItem {
            id: string(v, "vod_id")?,
            title: string(v, "vod_name")?,
            poster: string(v, "vod_pic"),
            remarks: string(v, "vod_remarks"),
            year: string(v, "vod_year").filter(|year| year != "0"),
        },
        lines: play::lines(
            string(v, "vod_play_from").as_deref(),
            string(v, "vod_play_url").as_deref(),
        ),
    })
}

fn array<'a>(v: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    v.get(key).and_then(Value::as_array).into_iter().flatten()
}

fn string(v: &Value, key: &str) -> Option<String> {
    match v.get(key)? {
        Value::String(s) => {
            let s = s.trim();
            (!s.is_empty()).then(|| s.to_owned())
        }
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn number(v: &Value, key: &str) -> Option<u32> {
    integer(v.get(key)?).and_then(|n| u32::try_from(n).ok())
}

fn integer(v: &Value) -> Option<i64> {
    match v {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}
