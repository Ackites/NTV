//! The theme use cases (the `theme` extension point): fetching the colors and glass material a plugin gives, normalizing them and handing them to the framework to apply.
//!
//! A shader is first checked with nsh's compiler here: one that does not compile is dropped (with a log line) and the glass falls back to the backdrop blur.
//! Otherwise the shader view in the UI would only draw the background color and the glass would turn transparent.

use super::{
    catalog::parse,
    runtime::{self, PluginError, PluginRef},
};
use crate::{
    domain::{Capability, PluginManifest, ThemeSpec},
    infrastructure::script::Services,
};

/// The theme `theme.get()` gave.
pub async fn theme(plugin: &PluginRef, services: Services) -> Result<ThemeSpec, PluginError> {
    let value = runtime::call(plugin, Capability::Theme, "get", &[], services).await?;
    let mut spec = parse::<ThemeSpec>(value, "theme.get")?.normalize();
    if let Some(source) = &spec.glass.shader
        && let Err(e) = nsh_core::shader::Shader::compile(source)
    {
        // The theme was obtained, so the manifest was certainly readable
        let id = PluginManifest::parse(&plugin.source)
            .map(|m| m.id)
            .unwrap_or_default();
        log::warn!("ntv.plugin[{id}]: 玻璃着色器编译失败，改用背景模糊：{e}");
        spec.glass.shader = None;
    }
    Ok(spec)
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

    #[test]
    fn 取主题并整理() {
        let p = PluginRef {
            source: "// ==NTVPlugin==\n// @id t\n// @name 橙\n// @version 1\n// @api 2\n// @provides theme\n// ==/NTVPlugin==\n\
                 export const theme = { get() { return { colors: { highlight: \"#FF9500\", ring: \"red\" }, glass: { blur: 12, shader: \"fn shade(uv: vec2f) -> vec4f { return sample_backdrop(uv); }\", uniforms: { tint: \"#ffffff22\" } } }; } };"
                    .to_owned(),
            ..PluginRef::default()
        };
        let t = block_on(theme(&p, Services::with_fetcher(Rc::new(NoNetwork)))).unwrap();
        assert_eq!(t.colors.len(), 1);
        assert_eq!(t.colors["highlight"], "#ff9500");
        assert_eq!(t.glass.blur, 12.0);
        assert!(t.glass.shader.is_some());
        assert_eq!(t.glass.uniforms["tint"], "#ffffff22");
        // A shader that does not compile is dropped and the blur is used instead
        let broken = PluginRef {
            source: p
                .source
                .replace("return sample_backdrop(uv);", "return nope;"),
            ..p.clone()
        };
        let t = block_on(theme(&broken, Services::with_fetcher(Rc::new(NoNetwork)))).unwrap();
        assert_eq!((t.glass.shader, t.glass.blur), (None, 12.0));
    }
}
