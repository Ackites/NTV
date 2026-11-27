//! The playback source use cases (the `source` extension point): searching videos by title on one playback source instance and fetching a video's lines and episodes.
//!
//! An instance is a plugin plus one set of instance config items (such as a resource site's API URL), passed in through [`PluginRef::config`].
//! Adding an instance tests the connection and normalizes the instance config items with [`validate`] (`source.validate()`).

use std::collections::BTreeMap;

use serde_json::{Value, json};

use super::{
    catalog::{page_parts, parse},
    runtime::{self, PluginError, PluginRef},
};
use crate::{
    domain::{Capability, SourceDetail, SourceItem, SourcePage},
    infrastructure::script::Services,
};

/// Tests whether the instance config items work (`source.validate()`, passing when not exported) and returns the instance config items the plugin normalized.
pub async fn validate(
    plugin: &PluginRef,
    services: Services,
) -> Result<Option<BTreeMap<String, String>>, PluginError> {
    runtime::validate(plugin, runtime::Scope::Instance, services).await
}

/// Page `page` of a search by keyword; the plugin is not called with an empty keyword.
pub async fn search(
    plugin: &PluginRef,
    services: Services,
    keyword: &str,
    page: u32,
) -> Result<SourcePage, PluginError> {
    let keyword = keyword.trim();
    if keyword.is_empty() {
        return Ok(SourcePage::default());
    }
    let args = [json!(keyword), json!(page.max(1))];
    let value = runtime::call(plugin, Capability::Source, "search", &args, services).await?;
    let (items, has_more) = page_parts(value, "search")?;
    let items = items
        .into_iter()
        .filter_map(|v| serde_json::from_value::<SourceItem>(v).ok()?.normalize())
        .collect();
    Ok(SourcePage { items, has_more })
}

/// The detail of the video `id`; `None` when the plugin returns null.
pub async fn detail(
    plugin: &PluginRef,
    services: Services,
    id: &str,
) -> Result<Option<SourceDetail>, PluginError> {
    match runtime::call(plugin, Capability::Source, "detail", &[json!(id)], services).await? {
        Value::Null => Ok(None),
        value => {
            let detail: SourceDetail = parse(value, "detail")?;
            detail
                .normalize()
                .map(Some)
                .ok_or_else(|| PluginError::Invalid("detail 缺少 id 或 title".to_owned()))
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{collections::BTreeMap, rc::Rc};

    use super::*;
    use crate::infrastructure::{
        http::Request,
        script::{FetchFuture, Fetcher, block_on},
    };

    struct NoNetwork;

    impl Fetcher for NoNetwork {
        fn send(&self, request: Request) -> FetchFuture {
            panic!("不应联网：{}", request.url)
        }
    }

    fn fetcher() -> Services {
        Services::with_fetcher(Rc::new(NoNetwork))
    }

    /// A script playback source plugin whose instance config item `site` decides the title prefix it returns.
    fn plugin(body: &str, site: &str) -> PluginRef {
        let source = format!(
            "// ==NTVPlugin==\n// @id demo-source\n// @name 示例源\n// @version 1\n// @api 2\n// @provides source\n// @field site text 站点\n// ==/NTVPlugin==\n{body}"
        );
        PluginRef {
            id: "demo-source".to_owned(),
            source: Some(source),
            config: BTreeMap::from([("site".to_owned(), site.to_owned())]),
        }
    }

    #[test]
    fn 按实例配置搜索_无效条目丢弃() {
        let p = plugin(
            r#"export const source = { search(kw, page) { return { hasMore: page < 2, items: [
                { id: 1, title: config.site + kw, year: 2020 },
                { id: "", title: "无 id" },
                "不是对象",
            ] }; } };"#,
            "甲站：",
        );
        let page = block_on(search(&p, fetcher(), " 片 ", 1)).unwrap();
        assert!(page.has_more);
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].title, "甲站：片");
        assert_eq!(page.items[0].year.as_deref(), Some("2020"));
        // An empty keyword does not call the plugin
        let empty = block_on(search(&plugin("", "x"), fetcher(), " ", 1)).unwrap();
        assert!(empty.items.is_empty());
    }

    #[test]
    fn 详情整理与格式错误() {
        let p = plugin(
            r#"export const source = { detail(id) {
                if (id === "none") return null;
                if (id === "bad") return { title: "缺 id" };
                return { id, title: "片", lines: [{ name: "线路", episodes: [{ name: "1", url: "https://a.com/1.m3u8" }] }] };
            } };"#,
            "x",
        );
        let d = block_on(detail(&p, fetcher(), "7")).unwrap().unwrap();
        assert!(d.lines[0].playable);
        assert!(block_on(detail(&p, fetcher(), "none")).unwrap().is_none());
        let e = block_on(detail(&p, fetcher(), "bad")).unwrap_err();
        assert!(e.to_string().starts_with("插件返回的数据无效"), "{e}");
    }

    #[test]
    fn 没有声明_source_的插件不能当播放源() {
        let p = PluginRef {
            source: Some(
                "// ==NTVPlugin==\n// @id c\n// @name c\n// @version 1\n// @api 2\n// @provides catalog\n// ==/NTVPlugin==\nexport const catalog = { search() { return { items: [] }; } };".to_owned(),
            ),
            ..PluginRef::default()
        };
        let e = block_on(search(&p, fetcher(), "x", 1)).unwrap_err();
        assert_eq!(e, PluginError::Unsupported(Capability::Source));
    }
}
