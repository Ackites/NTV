//!

use std::{future::Future, pin::Pin};

use nsh_core::prelude::*;
use serde_json::Value;

use crate::{
    domain::PluginManifest,
    infrastructure::{maccms, script::ScriptError},
};

const SCRIPTS: &[&str] = &[
    include_str!("../../plugins/douban.js"),
    include_str!("../../plugins/tmdb.js"),
];

pub type NativeFuture = Pin<Box<dyn Future<Output = Result<Value, ScriptError>>>>;

pub struct Native {
    pub manifest: &'static str,
    pub call: fn(export: String, args: Vec<Value>, config: Vec<(String, String)>) -> NativeFuture,
}

const NATIVES: &[Native] = &[Native {
    manifest: maccms::plugin::MANIFEST,
    call: maccms::plugin::call,
}];

#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct BuiltinPlugin {
    pub manifest: PluginManifest,
    pub source: Option<String>,
}

pub fn all() -> Vec<BuiltinPlugin> {
    let scripts = SCRIPTS.iter().filter_map(|source| {
        Some(BuiltinPlugin {
            manifest: PluginManifest::parse(source).ok()?,
            source: Some((*source).to_owned()),
        })
    });
    let natives = NATIVES.iter().filter_map(|native| {
        Some(BuiltinPlugin {
            manifest: PluginManifest::parse(native.manifest).ok()?,
            source: None,
        })
    });
    scripts.chain(natives).collect()
}

/// The source of the built-in script plugin `id` (for tests).
#[cfg(test)]
pub fn script(id: &str) -> &'static str {
    SCRIPTS
        .iter()
        .find(|s| PluginManifest::parse(s).is_ok_and(|m| m.id == id))
        .unwrap_or_else(|| panic!("没有内置脚本插件 {id}"))
}

pub fn native(id: &str) -> Option<&'static Native> {
    NATIVES
        .iter()
        .find(|n| PluginManifest::parse(n.manifest).is_ok_and(|m| m.id == id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 内置插件的清单都有效且不重名() {
        let mut ids = Vec::new();
        for source in SCRIPTS.iter().copied().chain(NATIVES.iter().map(|n| n.manifest)) {
            let m = PluginManifest::parse(source).unwrap_or_else(|e| panic!("{e}"));
            ids.push(m.id);
        }
        assert_eq!(ids, ["douban", "tmdb", "maccms"]);
        assert_eq!(all().len(), 3);
        assert!(all()[2].source.is_none());
        assert!(native("maccms").is_some() && native("douban").is_none());
    }
}
