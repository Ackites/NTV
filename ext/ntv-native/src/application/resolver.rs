//! Which plugin can resolve which URL is decided by the manifest's `@match` (TSX picks with `Plugins.hostAllowed`).

use serde_json::{Value, json};

use super::{
    catalog::parse,
    runtime::{self, PluginError, PluginRef},
};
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
        value => parse::<Resolved>(value, "resolve")?
            .normalize()
            .map(Some)
            .ok_or_else(|| PluginError::Invalid("resolve 应返回 http(s) 地址".to_owned())),
    }
}

#[cfg(test)]
mod tests {
    use std::rc::Rc;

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

    fn plugin(body: &str) -> PluginRef {
        PluginRef {
            source: Some(format!(
                "// ==NTVPlugin==\n// @id r\n// @name 解析\n// @version 1\n// @api 2\n// @provides resolver\n// @match *.share.example\n// ==/NTVPlugin==\n{body}"
            )),
            ..PluginRef::default()
        }
    }

    fn run(p: &PluginRef, url: &str) -> Result<Option<Resolved>, PluginError> {
        block_on(resolve(p, Services::with_fetcher(Rc::new(NoNetwork)), url))
    }

    #[test]
    fn 解析出地址与请求头() {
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
