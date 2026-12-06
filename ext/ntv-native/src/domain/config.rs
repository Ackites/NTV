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
use serde_json::Value;

use super::ManifestError;
use crate::i18n::tr;

/// The type of a config item: it decides the control in the UI and the value handed to the plugin.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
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
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct ConfigOption {
    /// The value stored and handed to the plugin.
    pub value: String,
    /// The name shown to the user.
    pub label: String,
}

/// One config item.
#[derive(Debug, Clone, PartialEq, JsObject)]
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
    /// Reads `name type[?] description`; the name is used when there is no description. `what` is the
    /// manifest field being read (`@setting` or `@field`), named in the error messages.
    pub(super) fn parse(value: &str, what: &str) -> Result<Self, ManifestError> {
        let err = |m: String| ManifestError(m);
        let (name, kind, label) = columns(value);
        if !valid_name(name) {
            return Err(err(tr!("manifest.setting_name", what = what)));
        }
        let (kind, optional) = match kind.strip_suffix('?') {
            Some(kind) => (kind, true),
            None => (kind, false),
        };
        let kind = match kind {
            "text" => FieldKind::Text,
            "secret" => FieldKind::Secret,
            "url" => FieldKind::Url,
            "bool" => FieldKind::Bool,
            "select" => FieldKind::Select,
            _ => {
                return Err(err(tr!("manifest.setting_type", what = what, name = name)));
            }
        };
        if optional && !kind.is_textual() {
            return Err(err(tr!(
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

    /// Whether the user has to fill it in: the plugin is unusable until they do.
    pub fn required(&self) -> bool {
        self.kind.is_textual() && !self.optional
    }

    /// The value handed to the plugin: `raw` is the string stored on the device (`None` when unfilled).
    /// Text-like items are trimmed and empty ones are left out; a switch only accepts `"true"`; a
    /// choice that is not one of the options (or not filled in) falls back to the first option.
    pub fn value(&self, raw: Option<&str>) -> Option<Value> {
        let raw = raw.map(str::trim).filter(|s| !s.is_empty());
        match self.kind {
            FieldKind::Text | FieldKind::Secret | FieldKind::Url => raw.map(Value::from),
            FieldKind::Bool => Some(Value::Bool(raw == Some("true"))),
            FieldKind::Select => {
                let chosen = self.options.iter().find(|o| Some(o.value.as_str()) == raw);
                chosen
                    .or(self.options.first())
                    .map(|o| Value::from(o.value.as_str()))
            }
        }
    }

    /// Turns a value the plugin (`validate`, login) hands back into the string stored on the device;
    /// `None` when it does not fit the item's type: a switch needs a boolean, a choice one of its options
    /// and a text-like item a non-empty string.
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

/// One line of `@option name value display name` (the value is used when there is no display name):
/// the name of the config item it belongs to and the choice.
pub(super) fn parse_option(value: &str) -> Result<(String, ConfigOption), ManifestError> {
    let (name, option, label) = columns(value);
    if !valid_name(name) || option.is_empty() {
        return Err(ManifestError(tr!("manifest.option_form")));
    }
    let label = if label.is_empty() { option } else { label };
    Ok((
        name.to_owned(),
        ConfigOption {
            value: option.to_owned(),
            label: label.to_owned(),
        },
    ))
}

/// Attaches the choices read to the `select` config items of the same name and checks that every
/// `select` has at least one; a choice for a missing or non-`select` item, or a repeated value, is an error.
pub(super) fn attach_options(
    fields: &mut [ConfigField],
    options: Vec<(String, ConfigOption)>,
) -> Result<(), ManifestError> {
    let err = |m: String| Err(ManifestError(m));
    for (name, option) in options {
        let Some(field) = fields.iter_mut().find(|f| f.name == name) else {
            return err(tr!("manifest.option_unknown", name = name));
        };
        if field.kind != FieldKind::Select {
            return err(tr!("manifest.option_not_select", name = name));
        }
        if field.options.iter().any(|o| o.value == option.value) {
            return err(tr!(
                "manifest.option_duplicate",
                name = name,
                value = option.value
            ));
        }
        field.options.push(option);
    }
    match fields
        .iter()
        .find(|f| f.kind == FieldKind::Select && f.options.is_empty())
    {
        Some(field) => err(tr!("manifest.select_options", name = field.name)),
        None => Ok(()),
    }
}

/// A config item name: starts with a letter, then letters, digits and `_`.
pub(super) fn valid_name(name: &str) -> bool {
    name.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Splits a line's value into its first two columns and the rest: whitespace *runs* separate them,
/// so the columns may be aligned with several spaces or a tab (as the manifest examples write them),
/// while the third column keeps its own spacing (a label may hold several words).
fn columns(value: &str) -> (&str, &str, &str) {
    let rest = value.trim_start();
    let (first, rest) = split_column(rest);
    let (second, rest) = split_column(rest);
    (first, second, rest.trim_end())
}

/// The text up to the next whitespace run and what follows it.
fn split_column(value: &str) -> (&str, &str) {
    match value.find(char::is_whitespace) {
        None => (value, ""),
        Some(at) => (&value[..at], value[at..].trim_start()),
    }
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
        attach_options(&mut fields, options).unwrap();
        fields[0].clone()
    }

    #[test]
    fn parses_fields() {
        let f = field("PROXY url? 代理地址");
        assert_eq!(
            (f.kind, f.optional, f.label.as_str()),
            (FieldKind::Url, true, "代理地址")
        );
        assert!(!f.required());
        assert!(field("TOKEN secret").required());
        assert!(!field("ADULT bool 显示").required());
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
        // As docs/plugins/manifest.md writes them: aligned columns, the label keeping its own spacing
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
        let cases = [
            ("1x text", "名称"),
            ("KEY number", "类型"),
            ("KEY bool?", "不能加 ?"),
            ("KEY select?", "不能加 ?"),
        ];
        for (value, expected) in cases {
            let e = ConfigField::parse(value, "@setting").unwrap_err().0;
            assert!(e.contains(expected), "{value:?} -> {e}");
        }
        assert!(parse_option("REGION").is_err());
        let attach = |fields: &mut [ConfigField], option: &str| {
            attach_options(fields, vec![parse_option(option).unwrap()])
                .unwrap_err()
                .0
        };
        assert!(attach(&mut [field("A text")], "B x").contains("没有这个配置项"));
        assert!(attach(&mut [field("A text")], "A x").contains("只有 select"));
        let mut fields = [select()];
        assert!(attach(&mut fields, "REGION cn").contains("重复"));
        let e = attach_options(&mut [field("A select")], vec![])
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
