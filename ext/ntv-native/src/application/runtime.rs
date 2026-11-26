//!
//! Stateless: TSX holds the plugin source and the config items the user filled in and passes them with every call through [`PluginRef`];
//! the manifest is read on every call: `@provides` decides which extension points can be called, `@hosts` which hosts the script may reach

use std::{collections::BTreeMap, fmt};

use nsh_core::prelude::*;
use serde_json::Value;

use super::builtins;
use crate::{
    domain::{Capability, ManifestError, PluginManifest},
    infrastructure::script::{self, Sandbox, ScriptError, Services},
};

/// The plugin one call uses.
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct PluginRef {
    pub id: String,
    pub source: Option<String>,
    pub config: BTreeMap<String, String>,
}

/// Why a plugin call failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PluginError {
    /// The manifest is invalid.
    Manifest(ManifestError),
    UnknownBuiltin(String),
    /// The plugin does not declare this extension point.
    Unsupported(Capability),
    /// Execution failed.
    Script(ScriptError),
    /// The data the plugin returned has the wrong format.
    Invalid(String),
}

impl fmt::Display for PluginError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Manifest(e) => e.fmt(f),
            Self::UnknownBuiltin(id) => write!(f, "没有内置插件 {id}"),
            Self::Unsupported(capability) => {
                write!(f, "插件不提供{}（@provides 没有声明）", capability.label())
            }
            Self::Script(e) => e.fmt(f),
            Self::Invalid(m) => write!(f, "插件返回的数据无效：{m}"),
        }
    }
}

impl From<ManifestError> for PluginError {
    fn from(e: ManifestError) -> Self {
        Self::Manifest(e)
    }
}

impl From<ScriptError> for PluginError {
    fn from(e: ScriptError) -> Self {
        Self::Script(e)
    }
}

pub async fn call(
    plugin: &PluginRef,
    capability: Capability,
    export: &str,
    args: &[Value],
    services: Services,
) -> Result<Value, PluginError> {
    let backend = Backend::of(plugin)?;
    let manifest = backend.manifest()?;
    if !manifest.provides(capability) {
        return Err(PluginError::Unsupported(capability));
    }
    backend
        .call(&manifest, plugin, export, args, services)
        .await
}

pub async fn validate(
    plugin: &PluginRef,
    services: Services,
) -> Result<Option<BTreeMap<String, String>>, PluginError> {
    let backend = Backend::of(plugin)?;
    let manifest = backend.manifest()?;
    let value = match backend
        .call(&manifest, plugin, "validate", &[], services)
        .await
    {
        Err(PluginError::Script(ScriptError::MissingExport(_))) => return Ok(None),
        other => other?,
    };
    match value {
        Value::Null => Ok(None),
        Value::Object(map) => Ok(Some(
            manifest
                .config_names()
                .filter_map(|name| {
                    let value = map.get(name)?.as_str()?.trim();
                    (!value.is_empty()).then(|| (name.to_owned(), value.to_owned()))
                })
                .collect(),
        )),
        _ => Err(PluginError::Invalid(
            "validate 应返回整理过的配置项或什么都不返回".to_owned(),
        )),
    }
}

enum Backend<'a> {
    Script(&'a str),
    Native(&'static builtins::Native),
}

impl<'a> Backend<'a> {
    fn of(plugin: &'a PluginRef) -> Result<Self, PluginError> {
        match &plugin.source {
            Some(source) => Ok(Self::Script(source)),
            None => builtins::native(&plugin.id)
                .map(Self::Native)
                .ok_or_else(|| PluginError::UnknownBuiltin(plugin.id.clone())),
        }
    }

    fn manifest(&self) -> Result<PluginManifest, ManifestError> {
        PluginManifest::parse(match self {
            Self::Script(source) => source,
            Self::Native(native) => native.manifest,
        })
    }

    async fn call(
        &self,
        manifest: &PluginManifest,
        plugin: &PluginRef,
        export: &str,
        args: &[Value],
        services: Services,
    ) -> Result<Value, PluginError> {
        let config = declared_config(manifest, &plugin.config);
        match self {
            Self::Script(source) => {
                let sandbox = Sandbox {
                    plugin: &manifest.id,
                    hosts: &manifest.hosts,
                    config: &config,
                    services,
                };
                Ok(script::call(source, &sandbox, export, args).await?)
            }
            Self::Native(native) => {
                Ok((native.call)(export.to_owned(), args.to_vec(), config).await?)
            }
        }
    }
}

fn declared_config(
    manifest: &PluginManifest,
    config: &BTreeMap<String, String>,
) -> Vec<(String, String)> {
    manifest
        .config_names()
        .filter_map(|name| {
            let value = config.get(name)?.trim();
            (!value.is_empty()).then(|| (name.to_owned(), value.to_owned()))
        })
        .collect()
}
