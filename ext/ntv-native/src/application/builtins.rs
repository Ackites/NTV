//! Built-in plugins: the `plugins/*.js` shipped with the app, scripts just like subscribed plugins, run in the same sandbox and following the same contract.
//! The app has only this kind of plugin: there is no special implementation compiled into it, so anything a built-in plugin can do a third-party one can do too.

use nsh_core::prelude::*;

use crate::domain::PluginManifest;

/// The sources of the built-in plugins: the first one providing a media library is the default home source.
const SCRIPTS: &[&str] = &[
    include_str!("../../plugins/douban.js"),
    include_str!("../../plugins/tmdb.js"),
    include_str!("../../plugins/liquid-glass.js"),
    include_str!("../../plugins/maccms.js"),
];

/// A built-in plugin handed to TSX: its manifest and its source.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct BuiltinPlugin {
    pub manifest: PluginManifest,
    pub source: String,
}

/// All built-in plugins. The manifests of the built-in plugins are checked by the tests, so one that cannot be read here is skipped.
pub fn all() -> Vec<BuiltinPlugin> {
    SCRIPTS
        .iter()
        .filter_map(|source| {
            Some(BuiltinPlugin {
                manifest: PluginManifest::parse(source).ok()?,
                source: (*source).to_owned(),
            })
        })
        .collect()
}

/// The source of the built-in script plugin `id` (for tests).
#[cfg(test)]
pub fn script(id: &str) -> &'static str {
    SCRIPTS
        .iter()
        .find(|s| PluginManifest::parse(s).is_ok_and(|m| m.id == id))
        .unwrap_or_else(|| panic!("没有内置脚本插件 {id}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 液态玻璃主题() {
        use crate::{
            application::{runtime::PluginRef, theme},
            infrastructure::script::{Services, block_on},
        };
        struct NoNetwork;
        impl crate::infrastructure::script::Fetcher for NoNetwork {
            fn send(
                &self,
                r: crate::infrastructure::http::Request,
            ) -> crate::infrastructure::script::FetchFuture {
                panic!("不应联网：{}", r.url)
            }
        }
        let plugin = PluginRef {
            source: script("liquid-glass").to_owned(),
            ..PluginRef::default()
        };
        let t = block_on(theme::theme(
            &plugin,
            Services::with_fetcher(std::rc::Rc::new(NoNetwork)),
        ))
        .unwrap();
        let shader = t.glass.shader.unwrap();
        assert!(
            shader.contains("fn shade(uv: vec2f) -> vec4f") && shader.contains("sample_backdrop")
        );
        // Checked with nsh's own shader compiler (the same as on the device), so a shader that does not compile does not wait for a real device to show up
        if let Err(e) = nsh_core::shader::Shader::compile(&shader) {
            panic!("液态玻璃着色器编译失败：{e}");
        }
        assert!(
            nsh_core::shader::Shader::compile("fn shade(uv: vec2f) -> vec4f { return nope; }")
                .is_err()
        );
        assert_eq!(t.colors["glass"], "#ffffff0f");
        assert_eq!(t.glass.uniforms["strength"], 9);
    }

    #[test]
    fn 内置插件的清单都有效且不重名() {
        let mut ids = Vec::new();
        for source in SCRIPTS {
            let m = PluginManifest::parse(source).unwrap_or_else(|e| panic!("{e}"));
            ids.push(m.id);
        }
        assert_eq!(ids, ["douban", "tmdb", "liquid-glass", "maccms"]);
        assert_eq!(all().len(), 4);
    }
}
