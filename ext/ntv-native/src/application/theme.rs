//! The theme use cases (the `theme` extension point): fetching the colors and glass material a plugin gives, normalizing them and handing them to the framework to apply.
//!
//! A shader is first checked with nsh's compiler here: one that does not compile is dropped (with a log line) and the glass falls back to the backdrop blur.
//! Otherwise the shader view in the UI would only draw the background color and the glass would turn transparent.

use super::runtime::{self, PluginError, PluginRef, decode};
use crate::{
    domain::{Capability, PluginManifest, ThemeSpec},
    infrastructure::script::Services,
};

/// The theme `theme.get()` gave.
pub async fn theme(plugin: &PluginRef, services: Services) -> Result<ThemeSpec, PluginError> {
    let value = runtime::call(plugin, Capability::Theme, "get", &[], services).await?;
    let mut spec = decode::<ThemeSpec>(value, "theme.get")?.normalize();
    if let Some(source) = &spec.glass.shader
        && let Err(e) = nsh_core::shader::Shader::compile(source)
    {
        // The theme was obtained, so the manifest was certainly readable
        let id = PluginManifest::parse(&plugin.source)
            .map(|m| m.id)
            .unwrap_or_default();
        log::warn!(
            "ntv.plugin[{id}]: compiling the glass shader failed, falling back to a background blur: {e}"
        );
        spec.glass.shader = None;
    }
    Ok(spec)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::script::block_on;

    #[test]
    fn fetches_and_normalizes_theme() {
        let p = PluginRef {
            source: "// ==NTVPlugin==\n// @id t\n// @name 橙\n// @version 1\n// @api 2\n// @provides theme\n// ==/NTVPlugin==\n\
                 export const theme = { get() { return { colors: { highlight: \"#FF9500\", ring: \"red\" }, glass: { blur: 12, shader: \"fn shade(uv: vec2f) -> vec4f { return sample_backdrop(uv); }\", uniforms: { tint: \"#ffffff22\" } } }; } };"
                    .to_owned(),
            ..PluginRef::default()
        };
        let t = block_on(theme(&p, Services::offline())).unwrap();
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
        let t = block_on(theme(&broken, Services::offline())).unwrap();
        assert_eq!((t.glass.shader, t.glass.blur), (None, 12.0));
    }

    #[test]
    fn light_mode_and_radius_follow_config() {
        use crate::domain::Appearance;
        let p = |round: &str| {
            PluginRef {
            source: "// ==NTVPlugin==
// @id light
// @name 浅色
// @version 1
// @api 2
// @provides theme
// @setting ROUND bool 更圆的卡片
// ==/NTVPlugin==
                export const theme = { get() { return { appearance: \"light\", colors: { highlight: \"#007AFF\" }, shape: config.ROUND ? { radius: 18, artworkRadius: 14 } : {} }; } };"
                .to_owned(),
            config: [("ROUND".to_owned(), round.to_owned())].into(),
            ..PluginRef::default()
        }
        };
        let t = block_on(theme(&p("false"), Services::offline())).unwrap();
        assert_eq!(t.appearance, Appearance::Light);
        assert_eq!((t.shape.radius, t.shape.artwork_radius), (None, None));
        let t = block_on(theme(&p("true"), Services::offline())).unwrap();
        assert_eq!(
            (t.shape.radius, t.shape.artwork_radius),
            (Some(18.0), Some(14.0))
        );
    }
}
