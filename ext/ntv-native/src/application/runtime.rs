//!
//! Stateless: TSX holds the plugin source and the config items the user filled in and passes them with every call through [`PluginRef`];
//! the manifest is read on every call: `@provides` decides which extension points can be called, `@hosts` which hosts the script may reach
//! and `@setting` / `@field` which config items are handed to the plugin (converted by type, see [`ConfigField::value`]).
//!
//! A plugin exports an object per extension point and its functions are called as "extension point.function name" (`catalog.list`, `source.validate`);
//! the plugin-level `validate` is at the top level.

use std::{collections::BTreeMap, fmt};

use nsh_core::prelude::*;
use serde_json::Value;

use super::builtins;
use crate::{
    domain::{Capability, ConfigField, ManifestError, PluginManifest},
    infrastructure::script::{self, Sandbox, ScriptError, Services},
};

/// The plugin one call uses.
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct PluginRef {
    pub id: String,
    pub source: Option<String>,
    /// The config items the user filled in (plugin level and instance level together, as the strings stored on the device): only declared ones are handed over, converted by type.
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

/// Calls the function `export` the plugin exports on the extension point `capability` (that is, `extension point.export`); the return value is unnormalized JSON.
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
    let path = format!("{}.{export}", capability.key());
    backend.call(&manifest, plugin, &path, args, services).await
}

/// The level config items are validated at: it decides which `validate` is called and which config items are normalized.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    /// Plugin level (`@setting`): the top-level `validate()`, called when "Save" is tapped on the plugin page.
    Plugin,
    /// Playback source instance level (`@field`): `source.validate()`, called when adding a playback source.
    Instance,
}

/// Validates config items (testing the connection): calls the optional `validate()` a plugin exports (`scope` deciding which one). No export counts as passing.
/// The plugin may return normalized config items (such as a normalized URL): only values declared on this level whose types match are adopted; `None` when it returns none.
pub async fn validate(
    plugin: &PluginRef,
    scope: Scope,
    services: Services,
) -> Result<Option<BTreeMap<String, String>>, PluginError> {
    let backend = Backend::of(plugin)?;
    let manifest = backend.manifest()?;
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
    let value = match backend
        .call(&manifest, plugin, &export, &[], services)
        .await
    {
        Err(PluginError::Script(ScriptError::MissingExport(_))) => return Ok(None),
        other => other?,
    };
    match value {
        Value::Null => Ok(None),
        Value::Object(map) => Ok(Some(
            fields
                .iter()
                .filter_map(|f| Some((f.name.clone(), f.stored(map.get(&f.name)?)?)))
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

/// The config items handed to the plugin: only declared ones, converted by type (an unfilled optional text item is left out while switches and choices always have a value).
fn declared_config(
    manifest: &PluginManifest,
    config: &BTreeMap<String, String>,
) -> Vec<(String, Value)> {
    manifest
        .config_fields()
        .filter_map(|f: &ConfigField| {
            let value = f.value(config.get(&f.name).map(String::as_str))?;
            Some((f.name.clone(), value))
        })
        .collect()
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

    /// A playback source plugin with both plugin-level and instance-level config items: the two `validate`s mind their own business.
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
        PluginRef {
            id: "v".to_owned(),
            source: Some(SOURCE.to_owned()),
            config: config
                .iter()
                .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
                .collect(),
        }
    }

    fn run(p: &PluginRef, scope: Scope) -> Result<Option<BTreeMap<String, String>>, PluginError> {
        block_on(validate(
            p,
            scope,
            Services::with_fetcher(Rc::new(NoNetwork)),
        ))
    }

    #[test]
    fn 插件级与实例级的校验分开() {
        let p = plugin(&[("TOKEN", "t"), ("site", "https://a.com")]);
        // Plugin level: only values from `@setting` whose types match are adopted
        let settings = run(&p, Scope::Plugin).unwrap().unwrap();
        assert_eq!(
            settings,
            BTreeMap::from([
                ("HD".to_owned(), "true".to_owned()),
                ("TOKEN".to_owned(), "t".to_owned())
            ])
        );
        // Instance level: only values from `@field`; a value outside the choices is dropped
        let fields = run(&p, Scope::Instance).unwrap().unwrap();
        assert_eq!(
            fields,
            BTreeMap::from([("site".to_owned(), "https://a.com/".to_owned())])
        );
        let e = run(&plugin(&[("TOKEN", "x")]), Scope::Plugin).unwrap_err();
        assert!(e.to_string().contains("令牌不对"), "{e}");
    }

    #[test]
    fn 没有导出_validate_时视为通过() {
        let p = PluginRef {
            source: Some(
                SOURCE
                    .replace("export function validate", "function unused")
                    .replace(
                        "export const source = {\n  validate()",
                        "export const source = {\n  other()",
                    ),
            ),
            ..plugin(&[])
        };
        assert_eq!(run(&p, Scope::Plugin).unwrap(), None);
        assert_eq!(run(&p, Scope::Instance).unwrap(), None);
        // A plugin without `source` has no instance-level validation
        let catalog = PluginRef {
            source: Some(SOURCE.replace("@provides source", "@provides catalog").replace("// @field site url 站点\n// @field mode select 模式\n// @option mode a\n// @option mode b\n", "")),
            ..plugin(&[])
        };
        assert_eq!(
            run(&catalog, Scope::Instance).unwrap_err(),
            PluginError::Unsupported(Capability::Source)
        );
    }
}
