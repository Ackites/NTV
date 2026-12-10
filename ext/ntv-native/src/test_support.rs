//! Shared test helpers: plugin builders, RAII scratch directories, and fixture loaders.

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::atomic::{AtomicUsize, Ordering},
};

use serde_json::Value;

use crate::{
    application::{builtins, runtime::PluginRef},
    domain::Section,
    infrastructure::script::{Sandbox, Services},
};

/// Builds a [`PluginRef`] from raw script source and key-value config pairs.
pub fn plugin(source: impl Into<String>, config: &[(&str, &str)]) -> PluginRef {
    PluginRef {
        source: source.into(),
        config: config
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect::<BTreeMap<_, _>>(),
        ..Default::default()
    }
}

/// Builds a [`PluginRef`] for a built-in plugin by manifest id.
pub fn builtin(id: &str, config: &[(&str, &str)]) -> PluginRef {
    plugin(builtins::script(id), config)
}

/// Reads a fixture file under `ext/ntv-native/tests/fixtures/<rel>`.
pub fn fixture(rel: &str) -> String {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(rel);
    std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()))
}

/// Builds a [`Sandbox`] concisely.
pub fn sandbox<'a>(
    plugin: &'a str,
    hosts: &'a [String],
    config: &'a [(String, Value)],
    services: Services,
) -> Sandbox<'a> {
    Sandbox {
        plugin,
        hosts,
        config,
        services,
    }
}

/// Extracts `(label, value)` pairs from a facts [`Section`].
pub fn facts_of(section: &Section) -> Vec<(&str, &str)> {
    section
        .facts
        .iter()
        .map(|f| (f.label.as_str(), f.value.as_str()))
        .collect()
}

/// Unique temporary directory per test that removes itself on drop.
pub struct ScratchDir(pub PathBuf);

impl ScratchDir {
    /// Allocates a clean, absent directory path (not yet created on disk).
    pub fn empty(tag: &str) -> Self {
        static SEQ: AtomicUsize = AtomicUsize::new(0);
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("ntv-{tag}-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        Self(dir)
    }

    /// Allocates and creates a fresh directory on disk.
    pub fn new(tag: &str) -> Self {
        let s = Self::empty(tag);
        std::fs::create_dir_all(&s.0).unwrap();
        s
    }

    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for ScratchDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
