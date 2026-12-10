//! Config items: the manifest's `@setting` (plugin level, filled in once by the user) and `@field`
//! (instance level, one per playback source instance), plus `@option` (the choices of a `select` item).
//!
//! ```js
//! // @setting TOKEN  secret    read access token
//! // @setting PROXY  url?      proxy URL
//! // @setting ADULT  bool      show age-restricted content
//! // @setting REGION select    region
//! // @option  REGION cn Mainland China
//! // @option  REGION us United States
//! ```
//!
//! - Types: `text`, `secret` (hidden input), `url` (URL keyboard), `bool` (switch), `select` (choose one);
//! - `text` / `secret` / `url` are required by default and become optional with a `?` after the type;
//!   `bool` defaults to off and `select` to its first choice, neither ever makes a plugin "needs
//!   configuration", so neither can take a `?`;
//! - What the user fills in is always stored as a string on the device (switches as `"true"` /
//!   `"false"`, choices as the option's value) and handed to the plugin by type ([`ConfigField::value`]).

use nsh_core::prelude::*;
use serde::Serialize;
use serde_json::Value;

use super::ManifestError;
use crate::i18n::tr;

/// The type of a config item: it decides the control in the UI and the value handed to the plugin.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FieldKind {
    /// Plain text.
    Text,
    /// Secret: a hidden input.
    Secret,
    /// URL: the URL keyboard.
    Url,
    /// Switch: the plugin gets `true` / `false`, off by default.
    Bool,
    /// Choose one: the plugin gets the selected value, the first choice by default.
    Select,
}

impl FieldKind {
    /// Whether it is text-like (an input field: text, secret, url): it may be left empty, hence required and optional ones.
    pub fn is_textual(self) -> bool {
        matches!(self, Self::Text | Self::Secret | Self::Url)
    }
}

/// One choice of a `select` config item.
#[derive(Debug, Clone, PartialEq, Eq, JsObject, Serialize)]
pub struct ConfigOption {
    /// The value stored and handed to the plugin.
    pub value: String,
    /// The name shown to the user.
    pub label: String,
}

/// One config item.
#[derive(Debug, Clone, PartialEq, JsObject, Serialize)]
pub struct ConfigField {
    /// The name: starts with a letter, then letters, digits and `_`; in a script it is `config.name`.
    pub name: String,
    /// The type.
    pub kind: FieldKind,
    /// The name shown to the user.
    pub label: String,
    /// Whether it is optional (only text-like items can be; switches and choices always have a default).
    pub optional: bool,
    /// The choices of a `select`, in declaration order; empty for other types.
    pub options: Vec<ConfigOption>,
}

impl ConfigField {
    /// Parses `name type[?] label?` for `what` (`@setting` or `@field`).
    pub(super) fn parse(value: &str, what: &str) -> Result<Self, ManifestError> {
        let (name, kind_raw, label) = columns(value);
        if !valid_name(name) {
            return Err(ManifestError(tr!("manifest.setting_name", what = what)));
        }
        let (kind_str, optional) = match kind_raw.strip_suffix('?') {
            Some(k) => (k, true),
            None => (kind_raw, false),
        };
        let kind = match kind_str {
            "text" => FieldKind::Text,
            "secret" => FieldKind::Secret,
            "url" => FieldKind::Url,
            "bool" => FieldKind::Bool,
            "select" => FieldKind::Select,
            _ => {
                return Err(ManifestError(tr!(
                    "manifest.setting_type",
                    what = what,
                    name = name
                )));
            }
        };
        if optional && !kind.is_textual() {
            return Err(ManifestError(tr!(
                "manifest.setting_optional",
                what = what,
                name = name
            )));
        }
        Ok(Self {
            name: name.to_owned(),
            kind,
            label: if label.is_empty() { name } else { label }.to_owned(),
            optional,
            options: Vec::new(),
        })
    }

    /// Converts the stored string into the typed JSON value handed to the plugin (`None` when unfilled).
    /// Text-like items are trimmed and empty ones omitted; switches only accept `"true"`;
    /// unrecognized or missing choices fall back to the first option.
    pub fn value(&self, raw: Option<&str>) -> Option<Value> {
        let raw = raw.map(str::trim).filter(|s| !s.is_empty());
        match self.kind {
            FieldKind::Text | FieldKind::Secret | FieldKind::Url => raw.map(Value::from),
            FieldKind::Bool => Some(Value::Bool(raw == Some("true"))),
            FieldKind::Select => self
                .options
                .iter()
                .find(|o| Some(o.value.as_str()) == raw)
                .or(self.options.first())
                .map(|o| Value::from(o.value.as_str())),
        }
    }

    /// Turns a value the plugin (`validate`, login) hands back into the string stored on the device;
    /// `None` when it does not fit the item's type (switch needs bool, select needs a declared option,
    /// text-like needs a non-empty string).
    pub fn stored(&self, value: &Value) -> Option<String> {
        match (self.kind, value) {
            (FieldKind::Bool, Value::Bool(b)) => Some(b.to_string()),
            (FieldKind::Select, Value::String(s)) => self
                .options
                .iter()
                .any(|o| o.value == *s)
                .then(|| s.clone()),
            (FieldKind::Text | FieldKind::Secret | FieldKind::Url, Value::String(s)) => {
                Some(s.trim().to_owned()).filter(|s| !s.is_empty())
            }
            _ => None,
        }
    }
}

/// Parses `@option name value label?` into `(field_name, ConfigOption)`.
pub(super) fn parse_option(value: &str) -> Result<(String, ConfigOption), ManifestError> {
    let (name, option, label) = columns(value);
    if !valid_name(name) || option.is_empty() {
        return Err(ManifestError(tr!("manifest.option_form")));
    }
    Ok((
        name.to_owned(),
        ConfigOption {
            value: option.to_owned(),
            label: if label.is_empty() { option } else { label }.to_owned(),
        },
    ))
}

/// Attaches parsed `@option` choices to `select` fields and validates every `select` has options.
pub(super) fn attach_options(
    settings: &mut [ConfigField],
    fields: &mut [ConfigField],
    options: Vec<(String, ConfigOption)>,
) -> Result<(), ManifestError> {
    for (name, option) in options {
        let Some(field) = settings
            .iter_mut()
            .chain(fields.iter_mut())
            .find(|f| f.name == name)
        else {
            return Err(ManifestError(tr!("manifest.option_unknown", name = name)));
        };
        if field.kind != FieldKind::Select {
            return Err(ManifestError(tr!(
                "manifest.option_not_select",
                name = name
            )));
        }
        if field.options.iter().any(|o| o.value == option.value) {
            return Err(ManifestError(tr!(
                "manifest.option_duplicate",
                name = name,
                value = option.value
            )));
        }
        field.options.push(option);
    }
    if let Some(field) = settings
        .iter()
        .chain(fields.iter())
        .find(|f| f.kind == FieldKind::Select && f.options.is_empty())
    {
        return Err(ManifestError(tr!(
            "manifest.select_options",
            name = field.name
        )));
    }
    Ok(())
}

/// Identifier rule: starts with ASCII letter, followed by ASCII alphanumerics or `_`.
pub(super) fn valid_name(name: &str) -> bool {
    name.bytes().next().is_some_and(|b| b.is_ascii_alphabetic())
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// Splits a line's value into its first two columns and the rest: whitespace *runs* separate them,
/// so columns may be aligned with several spaces or tabs (as manifest examples write them),
/// while the third column keeps its internal spacing (a label may hold multiple words).
fn columns(value: &str) -> (&str, &str, &str) {
    fn split(s: &str) -> (&str, &str) {
        match s.find(char::is_whitespace) {
            None => (s, ""),
            Some(at) => (&s[..at], s[at..].trim_start()),
        }
    }
    let (first, rest) = split(value.trim_start());
    let (second, rest) = split(rest);
    (first, second, rest.trim_end())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn field(value: &str) -> ConfigField {
        ConfigField::parse(value, "@setting").unwrap()
    }

    fn select() -> ConfigField {
        let mut fields = [field("REGION select 地区")];
        let options = ["REGION cn 中国大陆", "REGION us"]
            .into_iter()
            .map(|o| parse_option(o).unwrap())
            .collect();
        attach_options(&mut fields, &mut [], options).unwrap();
        fields[0].clone()
    }

    #[test]
    fn parses_fields() {
        let f = field("PROXY url? 代理地址");
        assert_eq!(
            (f.kind, f.optional, f.label.as_str()),
            (FieldKind::Url, true, "代理地址")
        );
        assert!(field("TOKEN secret").kind.is_textual() && !field("TOKEN secret").optional);
        assert!(!field("ADULT bool 显示").kind.is_textual());
        let s = select();
        assert_eq!(
            s.options,
            [
                ConfigOption {
                    value: "cn".into(),
                    label: "中国大陆".into()
                },
                ConfigOption {
                    value: "us".into(),
                    label: "us".into()
                },
            ]
        );
    }

    #[test]
    fn columns_may_be_aligned_with_several_spaces() {
        let f = field("TMDB_TOKEN  secret   API  read token");
        assert_eq!(
            (f.name.as_str(), f.kind, f.label.as_str()),
            ("TMDB_TOKEN", FieldKind::Secret, "API  read token")
        );
        assert_eq!(field("PROXY\turl?").label, "PROXY");
        let (name, option) = parse_option("REGION   cn    Mainland  China").unwrap();
        assert_eq!(
            (name.as_str(), option.value.as_str(), option.label.as_str()),
            ("REGION", "cn", "Mainland  China")
        );
    }

    #[test]
    fn invalid_fields() {
        for (value, expected) in [
            ("1x text", "名称"),
            ("KEY number", "类型"),
            ("KEY bool?", "不能加 ?"),
            ("KEY select?", "不能加 ?"),
        ] {
            let e = ConfigField::parse(value, "@setting").unwrap_err().0;
            assert!(e.contains(expected), "{value:?} -> {e}");
        }
        assert!(parse_option("REGION").is_err());
        let attach = |fields: &mut [ConfigField], option: &str| {
            attach_options(fields, &mut [], vec![parse_option(option).unwrap()])
                .unwrap_err()
                .0
        };
        assert!(attach(&mut [field("A text")], "B x").contains("没有这个配置项"));
        assert!(attach(&mut [field("A text")], "A x").contains("只有 select"));
        let mut fields = [select()];
        assert!(attach(&mut fields, "REGION cn").contains("重复"));
        let e = attach_options(&mut [field("A select")], &mut [], vec![])
            .unwrap_err()
            .0;
        assert!(e.contains("要用 @option"), "{e}");
    }

    #[test]
    fn values_are_converted_by_type() {
        let text = field("T text");
        assert_eq!(text.value(Some("  a ")), Some(json!("a")));
        assert_eq!(text.value(Some("  ")), None);
        assert_eq!(text.value(None), None);
        let flag = field("B bool");
        assert_eq!(flag.value(Some("true")), Some(json!(true)));
        assert_eq!(flag.value(Some("yes")), Some(json!(false)));
        assert_eq!(flag.value(None), Some(json!(false)));
        let s = select();
        assert_eq!(s.value(Some("us")), Some(json!("us")));
        assert_eq!(s.value(Some("jp")), Some(json!("cn")));
        assert_eq!(s.value(None), Some(json!("cn")));
    }

    #[test]
    fn values_returned_by_plugin() {
        assert_eq!(
            field("T url").stored(&json!(" https://a/ ")).as_deref(),
            Some("https://a/")
        );
        assert_eq!(field("T url").stored(&json!(1)), None);
        assert_eq!(
            field("B bool").stored(&json!(true)).as_deref(),
            Some("true")
        );
        assert_eq!(field("B bool").stored(&json!("true")), None);
        assert_eq!(select().stored(&json!("us")).as_deref(), Some("us"));
        assert_eq!(select().stored(&json!("jp")), None);
    }
}
