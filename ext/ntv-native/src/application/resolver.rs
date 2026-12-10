//! Web resolver use cases (`resolver` extension point): turns a playback page URL into a
//! directly playable media URL + headers.

use super::runtime::{self, PluginError, PluginRef};
use crate::{
    domain::{Capability, Resolved},
    infrastructure::script::Services,
};

pub async fn resolve(
    plugin: &PluginRef,
    services: Services,
    url: &str,
) -> Result<Option<Resolved>, PluginError> {
    runtime::resolve(plugin, Capability::Resolver, services, url).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{infrastructure::script::block_on, test_support};

    fn plugin(body: &str) -> PluginRef {
        test_support::plugin(
            format!(
                "// ==NTVPlugin==\n// @id r\n// @name 解析\n// @version 1\n// @api 2\n// @provides resolver\n// @match *.share.example\n// ==/NTVPlugin==\n{body}"
            ),
            &[],
        )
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
