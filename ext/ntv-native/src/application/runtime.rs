//! Plugin runtime orchestration: manifest validation, capability checks, typed config injection,
//! sandbox execution, and shared helpers for paged listings, resolution, and config validation.

use std::{collections::BTreeMap, fmt};

use nsh_core::prelude::*;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::i18n::tr;
use crate::{
    domain::{Capability, ConfigField, ManifestError, PluginManifest, Resolved},
    infrastructure::script::{self, Sandbox, ScriptError, Services},
};

/// Plugin invocation descriptor passed from TSX on every call.
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct PluginRef {
    pub source: String,
    pub config: BTreeMap<String, String>,
    pub cancel: Option<u32>,
    pub language: Option<String>,
}

/// Why a plugin call failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PluginError {
    Manifest(ManifestError),
    Unsupported(Capability),
    Script(ScriptError),
    Invalid(String),
}

impl fmt::Display for PluginError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Manifest(e) => e.fmt(f),
            Self::Unsupported(cap) => {
                f.write_str(&tr!("plugin_error.not_provided", capability = cap.label()))
            }
            Self::Script(e) => e.fmt(f),
            Self::Invalid(m) => f.write_str(&tr!("plugin_error.invalid", detail = m)),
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

fn require_capability(
    plugin: &PluginRef,
    capability: Capability,
) -> Result<std::sync::Arc<PluginManifest>, PluginError> {
    let manifest = script::manifest(&plugin.source)?;
    if !manifest.provides(capability) {
        return Err(PluginError::Unsupported(capability));
    }
    Ok(manifest)
}

/// Calls `<capability>.<export>` and deserializes the return value directly into `T`.
pub async fn call_typed<T: DeserializeOwned>(
    plugin: &PluginRef,
    capability: Capability,
    export: &str,
    args: &[Value],
    services: Services,
) -> Result<T, PluginError> {
    let manifest = require_capability(plugin, capability)?;
    let path = format!("{}.{export}", capability.key());
    let config = declared_config(&manifest, &plugin.config);
    let sandbox = Sandbox {
        plugin: &manifest.id,
        hosts: &manifest.hosts,
        config: &config,
        services,
    };
    script::call_typed::<T>(&plugin.source, &sandbox, &path, args)
        .await?
        .map_err(|e| PluginError::Invalid(tr!("plugin_error.detail", what = export, reason = e)))
}

/// Calls `<capability>.<export>` and returns the raw JSON value.
pub async fn call(
    plugin: &PluginRef,
    capability: Capability,
    export: &str,
    args: &[Value],
    services: Services,
) -> Result<Value, PluginError> {
    let manifest = require_capability(plugin, capability)?;
    let path = format!("{}.{export}", capability.key());
    run(&manifest, plugin, &path, args, services).await
}

/// Calls `login.<export>` after verifying `@login` is declared.
pub async fn call_login(
    plugin: &PluginRef,
    export: &str,
    args: &[Value],
    services: Services,
) -> Result<(PluginManifest, Value), PluginError> {
    let manifest = script::manifest(&plugin.source)?;
    if manifest.login.is_none() {
        return Err(PluginError::Invalid(tr!("plugin_error.no_login")));
    }
    let value = run(
        &manifest,
        plugin,
        &format!("login.{export}"),
        args,
        services,
    )
    .await?;
    Ok(((*manifest).clone(), value))
}

/// Shared URL resolver flow for `source.resolve` and `resolver.resolve`.
pub(super) async fn resolve(
    plugin: &PluginRef,
    capability: Capability,
    services: Services,
    url: &str,
) -> Result<Option<Resolved>, PluginError> {
    match call_typed::<Option<Resolved>>(
        plugin,
        capability,
        "resolve",
        &[json!(url.trim())],
        services,
    )
    .await?
    {
        None => Ok(None),
        Some(r) => r
            .normalize()
            .map(Some)
            .ok_or_else(|| PluginError::Invalid(tr!("plugin_error.resolve_url"))),
    }
}

/// Adopts only declared config fields whose returned JS values match their field kind.
pub(super) fn adopt(
    fields: &[ConfigField],
    map: &serde_json::Map<String, Value>,
) -> BTreeMap<String, String> {
    fields
        .iter()
        .filter_map(|f| Some((f.name.clone(), f.stored(map.get(&f.name)?)?)))
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    Plugin,
    Instance,
}

/// Runs optional `validate()` (plugin-level) or `source.validate()` (instance-level).
pub async fn validate(
    plugin: &PluginRef,
    scope: Scope,
    services: Services,
) -> Result<Option<BTreeMap<String, String>>, PluginError> {
    let manifest = script::manifest(&plugin.source)?;
    let (export, fields) = match scope {
        Scope::Plugin => ("validate".to_owned(), &manifest.settings),
        Scope::Instance => {
            if !manifest.provides(Capability::Source) {
                return Err(PluginError::Unsupported(Capability::Source));
            }
            (
                format!("{}.validate", Capability::Source.key()),
                &manifest.fields,
            )
        }
    };
    let value = match run(&manifest, plugin, &export, &[], services).await {
        Err(PluginError::Script(ScriptError::MissingExport(_))) => return Ok(None),
        other => other?,
    };
    match value {
        Value::Null => Ok(None),
        Value::Object(map) => Ok(Some(adopt(fields, &map))),
        _ => Err(PluginError::Invalid(tr!("plugin_error.validate_result"))),
    }
}

async fn run(
    manifest: &PluginManifest,
    plugin: &PluginRef,
    export: &str,
    args: &[Value],
    services: Services,
) -> Result<Value, PluginError> {
    let config = declared_config(manifest, &plugin.config);
    let sandbox = Sandbox {
        plugin: &manifest.id,
        hosts: &manifest.hosts,
        config: &config,
        services,
    };
    Ok(script::call(&plugin.source, &sandbox, export, args).await?)
}

pub(super) fn decode<T: DeserializeOwned>(value: Value, export: &str) -> Result<T, PluginError> {
    serde_json::from_value(value)
        .map_err(|e| PluginError::Invalid(tr!("plugin_error.detail", what = export, reason = e)))
}

pub(super) fn array(value: Value, export: &str) -> Result<Vec<Value>, PluginError> {
    match value {
        Value::Array(items) => Ok(items),
        _ => Err(PluginError::Invalid(tr!(
            "plugin_error.not_array",
            export = export
        ))),
    }
}

/// Calls a paged export `{ items, hasMore }`, dropping invalid individual items via `normalize`.
pub(super) async fn paged<T: DeserializeOwned>(
    plugin: &PluginRef,
    capability: Capability,
    export: &str,
    args: &[Value],
    services: Services,
    mut normalize: impl FnMut(T) -> Option<T>,
) -> Result<(Vec<T>, bool), PluginError> {
    let Value::Object(mut obj) = call(plugin, capability, export, args, services).await? else {
        return Err(PluginError::Invalid(tr!(
            "plugin_error.not_page",
            export = export
        )));
    };
    let items = array(obj.remove("items").unwrap_or(Value::Null), export)?
        .into_iter()
        .filter_map(|v| normalize(serde_json::from_value::<T>(v).ok()?))
        .collect();
    let has_more = obj.get("hasMore").and_then(Value::as_bool).unwrap_or(false);
    Ok((items, has_more))
}

fn declared_config(
    manifest: &PluginManifest,
    config: &BTreeMap<String, String>,
) -> Vec<(String, Value)> {
    manifest
        .config_fields()
        .filter_map(|f| {
            let value = f.value(config.get(&f.name).map(String::as_str))?;
            Some((f.name.clone(), value))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{infrastructure::script::block_on, test_support};

    const SOURCE: &str = "// ==NTVPlugin==
// @id v
// @name 校验
// @version 1
// @api 2
// @provides source
// @setting TOKEN secret 令牌
// @setting HD bool 高清
// @field site url 站点
// @field mode select 模式
// @option mode a
// @option mode b
// ==/NTVPlugin==
export function validate() {
  if (config.TOKEN !== \"t\") throw new Error(\"令牌不对\");
  return { TOKEN: \" t \", HD: true, site: \"不该采用\" };
}
export const source = {
  validate() { return { site: config.site + \"/\", mode: \"c\", TOKEN: \"不该采用\", HD: \"true\" }; },
};
";

    fn plugin(config: &[(&str, &str)]) -> PluginRef {
        test_support::plugin(SOURCE, config)
    }

    fn run(p: &PluginRef, scope: Scope) -> Result<Option<BTreeMap<String, String>>, PluginError> {
        block_on(validate(p, scope, Services::offline()))
    }

    #[test]
    fn plugin_and_instance_validation_are_separate() {
        let p = plugin(&[("TOKEN", "t"), ("site", "https://a.com")]);
        assert_eq!(
            run(&p, Scope::Plugin).unwrap().unwrap(),
            BTreeMap::from([
                ("HD".to_owned(), "true".to_owned()),
                ("TOKEN".to_owned(), "t".to_owned())
            ])
        );
        assert_eq!(
            run(&p, Scope::Instance).unwrap().unwrap(),
            BTreeMap::from([("site".to_owned(), "https://a.com/".to_owned())])
        );
        let e = run(&plugin(&[("TOKEN", "x")]), Scope::Plugin).unwrap_err();
        assert!(e.to_string().contains("令牌不对"), "{e}");
    }

    #[test]
    fn missing_validate_export_passes() {
        let p = PluginRef {
            source: SOURCE
                .replace("export function validate", "function unused")
                .replace(
                    "export const source = {\n  validate()",
                    "export const source = {\n  other()",
                ),
            ..plugin(&[])
        };
        assert_eq!(run(&p, Scope::Plugin).unwrap(), None);
        assert_eq!(run(&p, Scope::Instance).unwrap(), None);
        let catalog = PluginRef {
            source: SOURCE
                .replace("@provides source", "@provides catalog")
                .replace(
                    "// @field site url 站点\n// @field mode select 模式\n// @option mode a\n// @option mode b\n",
                    "",
                ),
            ..plugin(&[])
        };
        assert_eq!(
            run(&catalog, Scope::Instance).unwrap_err(),
            PluginError::Unsupported(Capability::Source)
        );
    }

    #[test]
    fn capabilities_keep_same_named_functions_apart() {
        use crate::{
            application::{catalog, source},
            domain::MediaKind,
        };
        let p = PluginRef {
            source: "// ==NTVPlugin==
// @id both
// @name 一体
// @version 1
// @api 2
// @provides catalog source
// ==/NTVPlugin==
export const catalog = { home() { return []; }, search() { return { items: [{ id: \"m1\", kind: \"movie\", title: \"示例\" }], hasMore: false }; } };
export const source = { search() { return { items: [{ id: \"s1\", title: \"示例\" }], hasMore: false }; }, detail() { return null; } };"
                .to_owned(),
            ..Default::default()
        };
        let media = block_on(catalog::search(&p, Services::offline(), "示例", 1)).unwrap();
        assert_eq!(
            (media.items[0].id.as_str(), media.items[0].kind),
            ("m1", MediaKind::Movie)
        );
        let items = block_on(source::search(&p, Services::offline(), "示例", 1)).unwrap();
        assert_eq!(items.items[0].id, "s1");
    }
}
