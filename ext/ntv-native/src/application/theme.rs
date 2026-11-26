//! The theme use cases (the `theme` extension point): fetching the colors and glass material a plugin gives, normalizing them and handing them to the framework to apply.

use super::{
    catalog::parse,
    runtime::{self, PluginError, PluginRef},
};
use crate::{
    domain::{Capability, ThemeSpec},
    infrastructure::script::Services,
};

pub async fn theme(plugin: &PluginRef, services: Services) -> Result<ThemeSpec, PluginError> {
    let value = runtime::call(plugin, Capability::Theme, "theme", &[], services).await?;
    Ok(parse::<ThemeSpec>(value, "theme")?.normalize())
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
            source: Some(
                "// ==NTVPlugin==\n// @id t\n// @name 橙\n// @version 1\n// @api 1\n// @provides theme\n// ==/NTVPlugin==\n\
                 export function theme() { return { colors: { highlight: \"#FF9500\", ring: \"red\" }, glass: { blur: 12, shader: \"fn shade(uv: vec2f) -> vec4f { return sample_backdrop(uv); }\", uniforms: { tint: \"#ffffff22\" } } }; }"
                    .to_owned(),
            ),
            ..PluginRef::default()
        };
        let t = block_on(theme(&p, Services::with_fetcher(Rc::new(NoNetwork)))).unwrap();
        assert_eq!(t.colors.len(), 1);
        assert_eq!(t.colors["highlight"], "#ff9500");
        assert_eq!(t.glass.blur, 12.0);
        assert!(t.glass.shader.is_some());
        assert_eq!(t.glass.uniforms["tint"], "#ffffff22");
    }
}
