//! The playback source use cases (the `source` extension point): searching videos by title on one playback source instance and fetching a video's lines and episodes.
//!
//! An instance is a plugin plus one set of instance config items (such as a resource site's API URL), passed in through [`PluginRef::config`].
//! Adding an instance tests the connection and normalizes the instance config items with [`validate`] (`source.validate()`).
//! An episode marked `resolve: true` is handed to the same plugin by [`resolve`] before playback to become a media URL (`source.resolve(url)`).

use std::collections::BTreeMap;

use serde_json::{Value, json};

use super::runtime::{self, PluginError, PluginRef, decode, page_parts};
use crate::i18n::tr;
use crate::{
    domain::{BrowsePage, Capability, RawBrowse, Resolved, SourceDetail, SourceItem, SourcePage},
    infrastructure::script::{ScriptError, Services},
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

/// Lists one directory level (`source.browse(path)`, `path` being an empty string for the root): used to pick and scan library directories.
/// `None` when the plugin exports no `browse` (such a playback source cannot enter the library, Apple CMS for one); an empty level when the plugin returns null (the directory is gone).
pub async fn browse(
    plugin: &PluginRef,
    services: Services,
    path: &str,
) -> Result<Option<BrowsePage>, PluginError> {
    let value = match runtime::call(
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
    if value.is_null() {
        return Ok(Some(BrowsePage::default()));
    }
    Ok(Some(decode::<RawBrowse>(value, "browse")?.normalize()))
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
            let detail: SourceDetail = decode(value, "detail")?;
            detail
                .normalize()
                .map(Some)
                .ok_or_else(|| PluginError::Invalid(tr!("plugin_error.source_detail")))
        }
    }
}

/// Turns this playback source's own episode URL `url` (a `resolve: true` one) into a media URL with headers; `None` when the plugin cannot resolve it (returns null).
pub async fn resolve(
    plugin: &PluginRef,
    services: Services,
    url: &str,
) -> Result<Option<Resolved>, PluginError> {
    match runtime::call(
        plugin,
        Capability::Source,
        "resolve",
        &[json!(url.trim())],
        services,
    )
    .await?
    {
        Value::Null => Ok(None),
        value => decode::<Resolved>(value, "resolve")?
            .normalize()
            .map(Some)
            .ok_or_else(|| PluginError::Invalid(tr!("plugin_error.resolve_url"))),
    }
}

#[cfg(test)]
mod maccms_tests;
#[cfg(test)]
mod smb_tests;
#[cfg(test)]
mod webdav_tests;

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;
    use crate::infrastructure::script::block_on;

    /// A script playback source plugin whose instance config item `site` decides the title prefix it returns.
    fn plugin(body: &str, site: &str) -> PluginRef {
        let source = format!(
            "// ==NTVPlugin==\n// @id demo-source\n// @name 示例源\n// @version 1\n// @api 2\n// @provides source\n// @field site text 站点\n// ==/NTVPlugin==\n{body}"
        );
        PluginRef {
            source,
            config: BTreeMap::from([("site".to_owned(), site.to_owned())]),
            cancel: None,
            language: None,
        }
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
        // An empty keyword does not call the plugin
        let empty = block_on(search(&plugin("", "x"), Services::offline(), " ", 1)).unwrap();
        assert!(empty.items.is_empty());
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
        // The instance config items are handed to the plugin as usual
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
        // A playback source without a `resolve` export: an error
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
            ..PluginRef::default()
        };
        let e = block_on(search(&p, Services::offline(), "x", 1)).unwrap_err();
        assert_eq!(e, PluginError::Unsupported(Capability::Source));
    }
}
