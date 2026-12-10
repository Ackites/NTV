//! Playback source use cases (`source` extension point): instance validation, search, directory
//! browsing for the library, detail fetching, and per-source episode URL resolution.

use std::collections::BTreeMap;

use serde_json::json;

use super::runtime::{self, PluginError, PluginRef};
use crate::i18n::tr;
use crate::{
    domain::{BrowsePage, Capability, RawBrowse, Resolved, SourceDetail, SourceItem, SourcePage},
    infrastructure::script::{ScriptError, Services},
};

pub async fn validate(
    plugin: &PluginRef,
    services: Services,
) -> Result<Option<BTreeMap<String, String>>, PluginError> {
    runtime::validate(plugin, runtime::Scope::Instance, services).await
}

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
    let (items, has_more) = runtime::paged(
        plugin,
        Capability::Source,
        "search",
        &[json!(keyword), json!(page.max(1))],
        services,
        SourceItem::normalize,
    )
    .await?;
    Ok(SourcePage { items, has_more })
}

pub async fn browse(
    plugin: &PluginRef,
    services: Services,
    path: &str,
) -> Result<Option<BrowsePage>, PluginError> {
    let raw = match runtime::call_typed::<Option<RawBrowse>>(
        plugin,
        Capability::Source,
        "browse",
        &[json!(path.trim())],
        services,
    )
    .await
    {
        Err(PluginError::Script(ScriptError::MissingExport(_))) => return Ok(None),
        other => other?,
    };
    Ok(Some(
        raw.map_or_else(BrowsePage::default, RawBrowse::normalize),
    ))
}

pub async fn detail(
    plugin: &PluginRef,
    services: Services,
    id: &str,
) -> Result<Option<SourceDetail>, PluginError> {
    match runtime::call_typed::<Option<SourceDetail>>(
        plugin,
        Capability::Source,
        "detail",
        &[json!(id)],
        services,
    )
    .await?
    {
        None => Ok(None),
        Some(detail) => detail
            .normalize()
            .map(Some)
            .ok_or_else(|| PluginError::Invalid(tr!("plugin_error.source_detail"))),
    }
}

pub async fn resolve(
    plugin: &PluginRef,
    services: Services,
    url: &str,
) -> Result<Option<Resolved>, PluginError> {
    runtime::resolve(plugin, Capability::Source, services, url).await
}

#[cfg(test)]
mod maccms_tests;
#[cfg(test)]
mod smb_tests;
#[cfg(test)]
mod webdav_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{infrastructure::script::block_on, test_support};

    fn plugin(body: &str, site: &str) -> PluginRef {
        test_support::plugin(
            format!(
                "// ==NTVPlugin==\n// @id demo-source\n// @name 示例源\n// @version 1\n// @api 2\n// @provides source\n// @field site text 站点\n// ==/NTVPlugin==\n{body}"
            ),
            &[("site", site)],
        )
    }

    #[test]
    fn search_uses_instance_config_and_drops_invalid_items() {
        let p = plugin(
            r#"export const source = { search(kw, page) { return { hasMore: page < 2, items: [
                { id: 1, title: config.site + kw, year: 2020 },
                { id: "", title: "无 id" },
                "不是对象",
            ] }; } };"#,
            "甲站：",
        );
        let page = block_on(search(&p, Services::offline(), " 片 ", 1)).unwrap();
        assert!(page.has_more);
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].title, "甲站：片");
        assert_eq!(page.items[0].year.as_deref(), Some("2020"));
        assert!(
            block_on(search(&plugin("", "x"), Services::offline(), " ", 1))
                .unwrap()
                .items
                .is_empty()
        );
    }

    #[test]
    fn source_resolves_its_own_urls() {
        let p = plugin(
            r#"export const source = { resolve(url) {
                if (url === "fid:none") return null;
                if (url === "fid:bad") return { url: "fid:still-not-media" };
                return { url: "https://cdn.example/" + url.slice(4) + "?sign=" + config.site, headers: { Cookie: "a=1" }, connections: 4 };
            } };"#,
            "s",
        );
        let r = block_on(resolve(&p, Services::offline(), " fid:9 "))
            .unwrap()
            .unwrap();
        assert_eq!(r.url, "https://cdn.example/9?sign=s");
        assert_eq!(
            (r.headers["Cookie"].as_str(), r.connections),
            ("a=1", Some(4))
        );
        assert!(
            block_on(resolve(&p, Services::offline(), "fid:none"))
                .unwrap()
                .is_none()
        );
        let e = block_on(resolve(&p, Services::offline(), "fid:bad")).unwrap_err();
        assert!(e.to_string().contains("http(s)"), "{e}");
        let none = plugin("export const source = {};", "s");
        assert!(block_on(resolve(&none, Services::offline(), "fid:1")).is_err());
    }

    #[test]
    fn detail_normalization_and_format_errors() {
        let p = plugin(
            r#"export const source = { detail(id) {
                if (id === "none") return null;
                if (id === "bad") return { title: "缺 id" };
                return { id, title: "片", lines: [{ name: "线路", episodes: [{ name: "1", url: "https://a.com/1.m3u8" }] }] };
            } };"#,
            "x",
        );
        let d = block_on(detail(&p, Services::offline(), "7"))
            .unwrap()
            .unwrap();
        assert!(d.lines[0].playable);
        assert!(
            block_on(detail(&p, Services::offline(), "none"))
                .unwrap()
                .is_none()
        );
        let e = block_on(detail(&p, Services::offline(), "bad")).unwrap_err();
        assert!(e.to_string().starts_with("插件返回的数据无效"), "{e}");
    }

    #[test]
    fn plugin_without_source_capability_is_refused() {
        let p = PluginRef {
            source: "// ==NTVPlugin==\n// @id c\n// @name c\n// @version 1\n// @api 2\n// @provides catalog\n// ==/NTVPlugin==\nexport const catalog = { search() { return { items: [] }; } };".to_owned(),
            ..Default::default()
        };
        let e = block_on(search(&p, Services::offline(), "x", 1)).unwrap_err();
        assert_eq!(e, PluginError::Unsupported(Capability::Source));
    }

    #[test]
    fn source_without_browse_is_not_in_library() {
        let p = plugin(
            "export const source = { search() { return { items: [], hasMore: false }; }, detail() { return null; } };",
            "x",
        );
        assert!(
            block_on(browse(&p, Services::offline(), ""))
                .unwrap()
                .is_none()
        );
    }
}
