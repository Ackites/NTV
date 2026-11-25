//!

use std::rc::Rc;

use serde_json::Value;

use crate::infrastructure::{
    http,
    script::{self, FetchFuture, Fetcher, ScriptError},
};

struct NshFetcher;

impl Fetcher for NshFetcher {
    fn get(&self, url: &str, headers: Vec<(String, String)>) -> FetchFuture {
        let url = url.to_owned();
        Box::pin(async move { http::get_text_with(&url, &headers).await.map_err(|e| e.to_string()) })
    }
}

pub async fn call(
    source: &str,
    allowed_hosts: &[String],
    name: &str,
    args_json: &str,
) -> Result<String, ScriptError> {
    let args = parse_args(args_json)?;
    let result = script::call(source, allowed_hosts, Rc::new(NshFetcher), name, &args).await?;
    Ok(result.to_string())
}

fn parse_args(args_json: &str) -> Result<Vec<Value>, ScriptError> {
    if args_json.trim().is_empty() {
        return Ok(Vec::new());
    }
    match serde_json::from_str(args_json) {
        Ok(Value::Array(args)) => Ok(args),
        Ok(_) => Err(ScriptError("参数必须是 JSON 数组".to_owned())),
        Err(e) => Err(ScriptError(format!("参数不是有效的 JSON：{e}"))),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::parse_args;

    #[test]
    fn 参数解析() {
        assert_eq!(parse_args("").unwrap(), Vec::<serde_json::Value>::new());
        assert_eq!(parse_args(r#"["a", 1]"#).unwrap(), vec![json!("a"), json!(1)]);
        assert_eq!(parse_args("{}").unwrap_err().0, "参数必须是 JSON 数组");
        assert!(parse_args("[").unwrap_err().0.starts_with("参数不是有效的 JSON"));
    }
}
