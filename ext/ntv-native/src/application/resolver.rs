//! The web resolver use cases (the `resolver` extension point): handing a web play page and the like to a plugin that declares it can resolve it, getting a directly playable media URL back.
//! Which plugin can resolve which URL is decided by the manifest's `@match` (TSX picks with `Plugins.hostAllowed`).

use serde_json::{Value, json};

use super::runtime::{self, PluginError, PluginRef, decode};
use crate::i18n::tr;
use crate::{
    domain::{Capability, Resolved},
    infrastructure::script::Services,
};

/// Resolves `url`; `None` when the plugin cannot resolve it (returns null).
pub async fn resolve(
    plugin: &PluginRef,
    services: Services,
    url: &str,
) -> Result<Option<Resolved>, PluginError> {
    match runtime::call(
        plugin,
        Capability::Resolver,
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
mod tests {
    use super::*;
    use crate::infrastructure::script::block_on;

    fn plugin(body: &str) -> PluginRef {
        PluginRef {
            source: format!(
                "// ==NTVPlugin==\n// @id r\n// @name 解析\n// @version 1\n// @api 2\n// @provides resolver\n// @match *.share.example\n// ==/NTVPlugin==\n{body}"
            ),
            ..PluginRef::default()
        }
    }

    fn run(p: &PluginRef, url: &str) -> Result<Option<Resolved>, PluginError> {
        block_on(resolve(p, Services::offline(), url))
    }

    #[test]
    fn resolves_url_and_headers() {
        let p = plugin(
            r#"export const resolver = { resolve(url) {
                if (url.endsWith("/none")) return null;
                if (url.endsWith("/bad")) return { url: "file:///etc/passwd" };
                return { url: url.replace("/share/", "/media/") + ".m3u8", headers: { Referer: "https://v.share.example/" } };
            } };"#,
        );
        let r = run(&p, " https://v.share.example/share/1 ")
            .unwrap()
            .unwrap();
        assert_eq!(r.url, "https://v.share.example/media/1.m3u8");
        assert_eq!(r.headers["Referer"], "https://v.share.example/");
        assert_eq!(run(&p, "https://v.share.example/none").unwrap(), None);
        let e = run(&p, "https://v.share.example/bad").unwrap_err();
        assert!(e.to_string().contains("http(s)"), "{e}");
    }
}
