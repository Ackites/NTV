//! The plugin runtime: it runs a plugin's source in the sandbox and calls the functions it exports, and every extension point's use cases go through it.
//!
//! Stateless: TSX holds the plugin source and the config items the user filled in and passes them with every call through [`PluginRef`];
//! the manifest is read on every call: `@provides` decides which extension points can be called, `@hosts` which hosts the script may reach
//! and `@setting` / `@field` which config items are handed to the plugin (converted by type, see [`ConfigField::value`]).
//!
//! A plugin exports an object per extension point and its functions are called as "extension point.function name" (`catalog.list`, `source.validate`);
//! the plugin-level `validate` is at the top level.

use std::{collections::BTreeMap, fmt};

use nsh_core::prelude::*;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::i18n::tr;
use crate::{
    domain::{Capability, ConfigField, ManifestError, PluginManifest},
    infrastructure::script::{self, Sandbox, ScriptError, Services},
};

/// The plugin one call uses.
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct PluginRef {
    /// The plugin source (built-in and subscribed ones are all scripts); the manifest is at the top of the source and its plugin id is authoritative.
    pub source: String,
    /// The config items the user filled in (plugin level and instance level together, as the strings stored on the device): only declared ones are handed over, converted by type.
    pub config: BTreeMap<String, String>,
    /// The cancellation token (allocated by TSX, one per call): `Plugins.cancel(token)` cancels it once the UI no longer needs the result; without one the call cannot be cancelled.
    pub cancel: Option<u32>,
    /// The language of the page making the call (`en`, `zh` or a tag of either): the call runs in it (its texts, the sandbox's
    /// `i18n.language`, the `cache` it sees), whatever the process's language at that moment; without one, the process's.
    pub language: Option<String>,
}

/// Why a plugin call failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PluginError {
    /// The manifest is invalid.
    Manifest(ManifestError),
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
            Self::Unsupported(capability) => f.write_str(&tr!(
                "plugin_error.not_provided",
                capability = capability.label()
            )),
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

/// Calls the function `export` on `capability` and deserializes the QuickJS return value directly into `T`
/// in a single pass (bypassing intermediate `serde_json::Value` DOM allocation).
pub async fn call_typed<T: DeserializeOwned + 'static>(
    plugin: &PluginRef,
    capability: Capability,
    export: &str,
    args: &[Value],
    services: Services,
) -> Result<T, PluginError> {
    let manifest = script::manifest(&plugin.source)?;
    if !manifest.provides(capability) {
        return Err(PluginError::Unsupported(capability));
    }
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

/// Calls the function `export` the plugin exports on the extension point `capability` (that is, `extension point.export`); the return value is unnormalized JSON.
pub async fn call(
    plugin: &PluginRef,
    capability: Capability,
    export: &str,
    args: &[Value],
    services: Services,
) -> Result<Value, PluginError> {
    let manifest = script::manifest(&plugin.source)?;
    if !manifest.provides(capability) {
        return Err(PluginError::Unsupported(capability));
    }
    let path = format!("{}.{export}", capability.key());
    run(&manifest, plugin, &path, args, services).await
}

/// Calls the plugin's login function `login.export` (`login.start`, `login.poll`): the manifest must declare `@login`. The return value is unnormalized JSON.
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

/// The plugin-level config items a plugin hands back (shared by `validate` and login): only declared ones whose types match are adopted, stored as strings.
pub(super) fn adopt(
    fields: &[ConfigField],
    map: &serde_json::Map<String, Value>,
) -> BTreeMap<String, String> {
    fields
        .iter()
        .filter_map(|f| Some((f.name.clone(), f.stored(map.get(&f.name)?)?)))
        .collect()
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

/// Runs the plugin source in the sandbox and calls the exported function `export` (already a full path, such as `catalog.list`).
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

// ---------- Reading plugin return values (shared by the use cases of every extension point): a wrong shape reports "the plugin returned invalid data" ----------

/// Deserializes into a domain type (normalized afterwards by the type's own `normalize`). `export` goes into the error message.
pub(super) fn decode<T: DeserializeOwned>(value: Value, export: &str) -> Result<T, PluginError> {
    serde_json::from_value(value)
        .map_err(|e| PluginError::Invalid(tr!("plugin_error.detail", what = export, reason = e)))
}

/// A return value that should be an array.
pub(super) fn array(value: Value, export: &str) -> Result<Vec<Value>, PluginError> {
    match value {
        Value::Array(items) => Ok(items),
        _ => Err(PluginError::Invalid(tr!(
            "plugin_error.not_array",
            export = export
        ))),
    }
}

/// The two parts of a paged return value `{ items, hasMore }`: the entry array and whether there is another page (false when omitted). Shared by the media library and playback sources.
pub(super) fn page_parts(value: Value, export: &str) -> Result<(Vec<Value>, bool), PluginError> {
    let Value::Object(mut object) = value else {
        return Err(PluginError::Invalid(tr!(
            "plugin_error.not_page",
            export = export
        )));
    };
    let items = array(object.remove("items").unwrap_or(Value::Null), export)?;
    let has_more = object
        .get("hasMore")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Ok((items, has_more))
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
    use super::*;
    use crate::infrastructure::script::block_on;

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
            source: SOURCE.to_owned(),
            config: config
                .iter()
                .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
                .collect(),
            cancel: None,
            language: None,
        }
    }

    fn run(p: &PluginRef, scope: Scope) -> Result<Option<BTreeMap<String, String>>, PluginError> {
        block_on(validate(p, scope, Services::offline()))
    }

    #[test]
    fn plugin_and_instance_validation_are_separate() {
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
        // A plugin without `source` has no instance-level validation
        let catalog = PluginRef {
            source: SOURCE.replace("@provides source", "@provides catalog").replace("// @field site url 站点\n// @field mode select 模式\n// @option mode a\n// @option mode b\n", ""),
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
            ..PluginRef::default()
        };
        // The media library's `search` gives Media (with a kind) while a playback source's gives SourceItem (with a different id)
        let media = block_on(catalog::search(&p, Services::offline(), "示例", 1)).unwrap();
        assert_eq!(
            (media.items[0].id.as_str(), media.items[0].kind),
            ("m1", MediaKind::Movie)
        );
        let items = block_on(source::search(&p, Services::offline(), "示例", 1)).unwrap();
        assert_eq!(items.items[0].id, "s1");
    }
}
