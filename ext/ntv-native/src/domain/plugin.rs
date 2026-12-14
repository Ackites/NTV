//! Plugin manifest parser and validator (`// ==NTVPlugin==` ... `// ==/NTVPlugin==` header block).
//!
//! Supported directives: `@id` (`[a-z0-9._-]+`), `@name`, `@version`, `@api` (must equal [`API_VERSION`]),
//! `@provides` (`catalog`/`source`/`resolver`/`theme`), `@description`, `@hosts` (network allowlist,
//! `*` for user-entered addresses), `@imageReferer`, `@setting` (plugin-level config), `@field`
//! (instance-level config, `source` only), `@option` (`select` choices), `@match` (required for
//! `resolver`), and `@login` (`qrcode <field>`). Language-suffixed lines (`@name:en`, `@setting:en`,
//! `@field:en`, `@option:en`) override display text when parsed via [`PluginManifest::parse_in`].

use std::{collections::BTreeMap, fmt};

use nsh_core::prelude::*;
use serde::Serialize;

use super::{
    config::{self, ConfigField, ConfigOption},
    login::{ConfigLevel, LoginKind, LoginSpec},
};
use crate::i18n::tr;

const BEGIN: &str = "==NTVPlugin==";
const END: &str = "==/NTVPlugin==";

/// Required `@api` version supported by this host.
pub const API_VERSION: u32 = 2;

/// Extension points a plugin may declare via `@provides`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Capability {
    Catalog,
    Source,
    Resolver,
    Theme,
}

impl Capability {
    pub fn key(self) -> &'static str {
        match self {
            Self::Catalog => "catalog",
            Self::Source => "source",
            Self::Resolver => "resolver",
            Self::Theme => "theme",
        }
    }

    pub(crate) fn parse(value: &str) -> Option<Self> {
        match value {
            "catalog" => Some(Self::Catalog),
            "source" => Some(Self::Source),
            "resolver" => Some(Self::Resolver),
            "theme" => Some(Self::Theme),
            _ => None,
        }
    }

    pub fn label(self) -> String {
        match self {
            Self::Catalog => tr!("plugins.capability.catalog"),
            Self::Source => tr!("plugins.capability.source"),
            Self::Resolver => tr!("plugins.capability.resolver"),
            Self::Theme => tr!("plugins.capability.theme"),
        }
    }
}

/// Parsed and validated plugin manifest.
#[derive(Debug, Clone, PartialEq, JsObject, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifest {
    pub id: String,
    pub name: String,
    pub version: u32,
    pub api: u32,
    pub provides: Vec<Capability>,
    pub description: Option<String>,
    pub hosts: Vec<String>,
    pub image_referer: Option<String>,
    pub settings: Vec<ConfigField>,
    pub fields: Vec<ConfigField>,
    pub matches: Vec<String>,
    pub login: Option<LoginSpec>,
}

/// Manifest parse or validation error.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestError(pub String);

impl fmt::Display for ManifestError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&tr!("manifest.invalid", reason = self.0))
    }
}

impl PluginManifest {
    pub fn provides(&self, capability: Capability) -> bool {
        self.provides.contains(&capability)
    }

    pub fn config_fields(&self) -> impl Iterator<Item = &ConfigField> {
        self.settings.iter().chain(&self.fields)
    }

    /// Parses the manifest using its default (unsuffixed) texts.
    pub fn parse(source: &str) -> Result<Self, ManifestError> {
        Self::read(source).map(|(manifest, _)| manifest)
    }

    /// Parses the manifest and applies the most specific matching language tag (`zh-CN` -> `zh`).
    pub fn parse_in(source: &str, language: &str) -> Result<Self, ManifestError> {
        let (mut manifest, translations) = Self::read(source)?;
        let lower = language.to_ascii_lowercase();
        let mut tag = Some(lower.as_str());
        while let Some(t) = tag {
            if let Some(tr_block) = translations.get(t) {
                manifest.localize(tr_block);
                break;
            }
            tag = t.rfind('-').map(|i| &t[..i]);
        }
        Ok(manifest)
    }

    fn fields_mut(&mut self, level: ConfigLevel) -> &mut [ConfigField] {
        match level {
            ConfigLevel::Plugin => &mut self.settings,
            ConfigLevel::Instance => &mut self.fields,
        }
    }

    fn localize(&mut self, t: &Translation) {
        if let Some(name) = &t.name {
            self.name = name.clone();
        }
        if let Some(desc) = &t.description {
            self.description = Some(desc.clone());
        }
        for (level, name, label) in &t.labels {
            if let Some(item) = self.fields_mut(*level).iter_mut().find(|f| &f.name == name) {
                item.label = label.clone();
            }
        }
        for (name, value, label) in &t.options {
            if let Some(opt) = self
                .settings
                .iter_mut()
                .chain(&mut self.fields)
                .find(|f| &f.name == name)
                .and_then(|f| f.options.iter_mut().find(|o| &o.value == value))
            {
                opt.label = label.clone();
            }
        }
    }

    fn read(source: &str) -> Result<(Self, BTreeMap<String, Translation>), ManifestError> {
        fn comment(line: &str) -> Option<&str> {
            line.strip_prefix("//").map(str::trim)
        }
        let mut lines = source
            .lines()
            .map(str::trim)
            .skip_while(|l| comment(l) != Some(BEGIN));
        if lines.next().is_none() {
            return Err(ManifestError(tr!("manifest.no_block")));
        }
        let mut draft = Draft::default();
        let mut closed = false;
        for line in lines {
            let Some(text) = comment(line) else {
                return Err(ManifestError(tr!("manifest.block_lines")));
            };
            if text == END {
                closed = true;
                break;
            }
            if let Some(rest) = text.strip_prefix('@') {
                let (key, value) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
                draft.set(key, value.trim())?;
            }
        }
        if !closed {
            return Err(ManifestError(tr!("manifest.no_end")));
        }
        draft.finish()
    }
}

#[derive(Default)]
struct Draft {
    id: String,
    name: String,
    version: Option<u32>,
    api: Option<u32>,
    provides: Vec<Capability>,
    description: Option<String>,
    hosts: Vec<String>,
    image_referer: Option<String>,
    settings: Vec<ConfigField>,
    fields: Vec<ConfigField>,
    options: Vec<(String, ConfigOption)>,
    matches: Vec<String>,
    login: Option<(LoginKind, String)>,
    translations: BTreeMap<String, Translation>,
}

#[derive(Default)]
struct Translation {
    name: Option<String>,
    description: Option<String>,
    labels: Vec<(ConfigLevel, String, String)>,
    options: Vec<(String, String, String)>,
}

fn language_tag(tag: &str) -> bool {
    let mut parts = tag.split('-');
    parts
        .next()
        .is_some_and(|p| (2..=3).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_alphabetic()))
        && parts.all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_alphanumeric()))
}

fn domains(value: &str) -> impl Iterator<Item = String> + '_ {
    value.split_whitespace().map(str::to_ascii_lowercase)
}

impl Draft {
    fn set(&mut self, key: &str, value: &str) -> Result<(), ManifestError> {
        if let Some((key, lang)) = key.split_once(':') {
            return self.translate(key, lang, value);
        }
        let pos_u32 = |what: &str| {
            value
                .parse::<u32>()
                .ok()
                .filter(|v| *v > 0)
                .ok_or_else(|| ManifestError(tr!("manifest.positive", what = what)))
        };
        let non_empty = || (!value.is_empty()).then(|| value.to_owned());
        match key {
            "id" => self.id = value.to_owned(),
            "name" => self.name = value.to_owned(),
            "version" => self.version = Some(pos_u32("@version")?),
            "api" => self.api = Some(pos_u32("@api")?),
            "provides" => {
                for word in value.split_whitespace() {
                    let cap = Capability::parse(word).ok_or_else(|| {
                        ManifestError(tr!("manifest.unknown_provides", word = word))
                    })?;
                    if !self.provides.contains(&cap) {
                        self.provides.push(cap);
                    }
                }
            }
            "description" => self.description = non_empty(),
            "hosts" => self.hosts.extend(domains(value)),
            "imageReferer" => self.image_referer = non_empty(),
            "setting" => self.settings.push(ConfigField::parse(value, "@setting")?),
            "field" => self.fields.push(ConfigField::parse(value, "@field")?),
            "option" => self.options.push(config::parse_option(value)?),
            "match" => self.matches.extend(domains(value)),
            "login" => {
                let mut words = value.split_whitespace();
                let kind_str = words.next().unwrap_or_default();
                let kind = LoginKind::parse(kind_str)
                    .ok_or_else(|| ManifestError(tr!("manifest.unknown_login", kind = kind_str)))?;
                let field = words
                    .next()
                    .ok_or_else(|| ManifestError(tr!("manifest.login_field")))?;
                self.login = Some((kind, field.to_owned()));
            }
            _ => {}
        }
        Ok(())
    }

    fn translate(&mut self, key: &str, language: &str, value: &str) -> Result<(), ManifestError> {
        if !matches!(key, "name" | "description" | "setting" | "field" | "option") {
            return Ok(());
        }
        if !language_tag(language) {
            return Err(ManifestError(tr!(
                "manifest.language",
                key = key,
                language = language
            )));
        }
        let text = (!value.is_empty()).then(|| value.to_owned());
        let tr_block = self
            .translations
            .entry(language.to_ascii_lowercase())
            .or_default();
        match key {
            "name" => tr_block.name = text,
            "description" => tr_block.description = text,
            "option" => {
                let (name, opt) = config::parse_option(value)?;
                tr_block.options.push((name, opt.value, opt.label));
            }
            _ => {
                let (name, label) = value.split_once(char::is_whitespace).unwrap_or((value, ""));
                let label = label.trim();
                if !config::valid_name(name) || label.is_empty() {
                    return Err(ManifestError(tr!(
                        "manifest.translation_form",
                        key = key,
                        language = language
                    )));
                }
                let level = if key == "setting" {
                    ConfigLevel::Plugin
                } else {
                    ConfigLevel::Instance
                };
                tr_block
                    .labels
                    .push((level, name.to_owned(), label.to_owned()));
            }
        }
        Ok(())
    }

    fn finish(mut self) -> Result<(PluginManifest, BTreeMap<String, Translation>), ManifestError> {
        // Plugin ids map directly to `<data_dir>/plugin-storage/<id>.json`, so reject Windows
        // reserved DOS device names (bare or dotted stem) and leading/trailing/consecutive dots.
        let id_stem = self.id.split('.').next().unwrap_or(&self.id);
        let id_ok = !self.id.is_empty()
            && self.id.bytes().all(|b| {
                b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_' | b'.')
            })
            && !self.id.starts_with('.')
            && !self.id.ends_with('.')
            && !self.id.contains("..")
            && !is_windows_reserved_name(id_stem);
        if !id_ok {
            return Err(ManifestError(tr!("manifest.id")));
        }
        if self.name.is_empty() {
            return Err(ManifestError(tr!("manifest.no_name")));
        }
        let version = self
            .version
            .ok_or_else(|| ManifestError(tr!("manifest.no_version")))?;
        let api = self
            .api
            .ok_or_else(|| ManifestError(tr!("manifest.no_api")))?;
        if api > API_VERSION {
            return Err(ManifestError(tr!(
                "manifest.api_newer",
                api = api,
                supported = API_VERSION
            )));
        }
        if api < API_VERSION {
            return Err(ManifestError(tr!(
                "manifest.api_older",
                api = api,
                supported = API_VERSION
            )));
        }
        if self.provides.is_empty() {
            return Err(ManifestError(tr!("manifest.no_provides")));
        }
        if let Some(referer) = &self.image_referer
            && !(referer.starts_with("https://") || referer.starts_with("http://"))
        {
            return Err(ManifestError(tr!("manifest.image_referer")));
        }
        if !self.fields.is_empty() && !self.provides.contains(&Capability::Source) {
            return Err(ManifestError(tr!("manifest.field_source")));
        }
        if self.provides.contains(&Capability::Resolver) && self.matches.is_empty() {
            return Err(ManifestError(tr!("manifest.resolver_match")));
        }

        let login = match self.login.take() {
            None => None,
            Some((kind, field)) => {
                let find =
                    |list: &[ConfigField]| list.iter().find(|f| f.name == field).map(|f| f.kind);
                let (level, field_kind) = match (find(&self.settings), find(&self.fields)) {
                    (Some(k), _) => (ConfigLevel::Plugin, k),
                    (None, Some(k)) => (ConfigLevel::Instance, k),
                    (None, None) => {
                        return Err(ManifestError(tr!("manifest.login_no_field", field = field)));
                    }
                };
                if !field_kind.is_textual() {
                    return Err(ManifestError(tr!(
                        "manifest.login_field_kind",
                        field = field
                    )));
                }
                Some(LoginSpec { kind, field, level })
            }
        };

        let mut names: Vec<&str> = self
            .settings
            .iter()
            .chain(&self.fields)
            .map(|f| f.name.as_str())
            .collect();
        names.sort_unstable();
        if let Some(pair) = names.windows(2).find(|w| w[0] == w[1]) {
            return Err(ManifestError(tr!(
                "manifest.duplicate_setting",
                name = pair[0]
            )));
        }
        config::attach_options(
            &mut self.settings,
            &mut self.fields,
            std::mem::take(&mut self.options),
        )?;

        for (language, tr_block) in &self.translations {
            for (level, name, _) in &tr_block.labels {
                let (items, key) = match level {
                    ConfigLevel::Plugin => (&self.settings, "setting"),
                    ConfigLevel::Instance => (&self.fields, "field"),
                };
                if !items.iter().any(|f| &f.name == name) {
                    return Err(ManifestError(tr!(
                        "manifest.translation_unknown",
                        key = key,
                        language = language,
                        name = name
                    )));
                }
            }
            for (name, value, _) in &tr_block.options {
                let exists = self
                    .settings
                    .iter()
                    .chain(&self.fields)
                    .find(|f| &f.name == name)
                    .is_some_and(|f| f.options.iter().any(|o| &o.value == value));
                if !exists {
                    return Err(ManifestError(tr!(
                        "manifest.translation_option",
                        language = language,
                        name = name,
                        value = value
                    )));
                }
            }
        }
        let manifest = PluginManifest {
            id: self.id,
            name: self.name,
            version,
            api,
            provides: self.provides,
            description: self.description,
            hosts: self.hosts,
            image_referer: self.image_referer,
            settings: self.settings,
            fields: self.fields,
            matches: self.matches,
            login,
        };
        Ok((manifest, self.translations))
    }
}

/// Reports whether `stem` matches a reserved Windows DOS device name (case-insensitive).
pub(crate) fn is_windows_reserved_name(stem: &str) -> bool {
    matches!(
        stem.to_ascii_uppercase().as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::FieldKind;

    const HEAD: &str = "// ==NTVPlugin==\n// @id douban\n// @name 豆瓣\n// @version 2\n// @api 2\n";
    const BILINGUAL: &str = "// @provides source\n// @description 中文说明\n// @name:en Douban\n// @setting TOKEN secret 访问令牌\n// @setting:en TOKEN Access token\n// @field region select 地区\n// @option region cn 中国\n// @option region us 美国\n// @option:en region cn China\n// @hosts:en ignored.example\n";

    fn parse(body: &str) -> Result<PluginManifest, String> {
        PluginManifest::parse(&format!("{HEAD}{body}// ==/NTVPlugin==\n"))
            .map_err(|e| e.to_string())
    }

    fn parse_in(body: &str, language: &str) -> Result<PluginManifest, String> {
        PluginManifest::parse_in(&format!("{HEAD}{body}// ==/NTVPlugin==\n"), language)
            .map_err(|e| e.to_string())
    }

    fn texts(m: &PluginManifest) -> (String, Option<String>, Vec<String>, Vec<String>) {
        let items = m.settings.iter().chain(&m.fields);
        (
            m.name.clone(),
            m.description.clone(),
            items.clone().map(|f| f.label.clone()).collect(),
            items
                .flat_map(|f| f.options.iter().map(|o| o.label.clone()))
                .collect(),
        )
    }

    #[test]
    fn manifest_texts_follow_the_language_line_by_line() {
        let english = parse_in(BILINGUAL, "en").unwrap();
        assert_eq!(
            texts(&english),
            (
                "Douban".to_owned(),
                Some("中文说明".to_owned()),
                vec!["Access token".to_owned(), "地区".to_owned()],
                vec!["China".to_owned(), "美国".to_owned()],
            )
        );
        assert_eq!(
            texts(&parse_in(BILINGUAL, "en-US").unwrap()),
            texts(&english)
        );
        let chinese = texts(&parse_in(BILINGUAL, "zh-CN").unwrap());
        assert_eq!(chinese.0, "豆瓣");
        assert_eq!(chinese.2, ["访问令牌", "地区"]);
        assert_eq!(texts(&parse(BILINGUAL).unwrap()), chinese);
        assert_eq!(english.hosts, Vec::<String>::new());
        assert_eq!(english.fields[0].options[0].value, "cn");
    }

    #[test]
    fn manifest_translations_name_existing_items_and_choices() {
        for (extra, wanted) in [
            ("// @setting:en MISSING Label\n", "@setting:en MISSING"),
            ("// @field:en TOKEN Label\n", "@field:en TOKEN"),
            ("// @option:en region jp Japan\n", "@option:en region jp"),
            ("// @setting:en TOKEN\n", "@setting:en"),
            ("// @name:english Douban\n", "@name:english"),
        ] {
            let e = parse_in(&format!("{BILINGUAL}{extra}"), "en").unwrap_err();
            assert!(e.contains(wanted), "{extra}: {e}");
        }
    }

    #[test]
    fn parses_manifest() {
        let m = parse(
            "// @provides catalog\n// @provides source catalog\n// @description  说明\n// @hosts m.douban.com\n// @hosts  API.example.com x.org\n// @imageReferer https://m.douban.com/\n// @setting TMDB_TOKEN secret TMDB 读访问令牌\n// @field api url 接口地址\n// @field note text?\n// @field mode select 模式\n// @option mode m3u8 只要 m3u8\n// @option mode all\n// @future 忽略\n",
        )
        .unwrap();
        assert_eq!(
            (m.id.as_str(), m.name.as_str(), m.version, m.api),
            ("douban", "豆瓣", 2, 2)
        );
        assert_eq!(m.provides, [Capability::Catalog, Capability::Source]);
        assert_eq!(m.description.as_deref(), Some("说明"));
        assert_eq!(m.hosts, ["m.douban.com", "api.example.com", "x.org"]);
        assert_eq!(m.image_referer.as_deref(), Some("https://m.douban.com/"));
        fn fields(v: &[ConfigField]) -> Vec<(&str, FieldKind, &str, bool)> {
            v.iter()
                .map(|f| (f.name.as_str(), f.kind, f.label.as_str(), f.optional))
                .collect()
        }
        assert_eq!(
            fields(&m.settings),
            [("TMDB_TOKEN", FieldKind::Secret, "TMDB 读访问令牌", false)]
        );
        assert_eq!(
            fields(&m.fields),
            [
                ("api", FieldKind::Url, "接口地址", false),
                ("note", FieldKind::Text, "note", true),
                ("mode", FieldKind::Select, "模式", false),
            ]
        );
        let options: Vec<_> = m.fields[2]
            .options
            .iter()
            .map(|o| (o.value.as_str(), o.label.as_str()))
            .collect();
        assert_eq!(options, [("m3u8", "只要 m3u8"), ("all", "all")]);
        assert_eq!(
            m.config_fields()
                .map(|f| f.name.as_str())
                .collect::<Vec<_>>(),
            ["TMDB_TOKEN", "api", "note", "mode"]
        );
    }

    #[test]
    fn resolver_declares_match_hosts() {
        let m =
            parse("// @provides resolver\n// @match *.site46.example\n// @match V.Example.com\n")
                .unwrap();
        assert!(m.provides(Capability::Resolver));
        assert_eq!(m.matches, ["*.site46.example", "v.example.com"]);
    }

    #[test]
    fn comments_allowed_before_header() {
        let src = format!("// 版权说明\n\n{HEAD}// @provides catalog\n// ==/NTVPlugin==\n");
        assert!(PluginManifest::parse(&src).unwrap().hosts.is_empty());
    }

    #[test]
    fn invalid_manifests() {
        for (src, expected) in [
            ("export function x() {}", "缺少 // ==NTVPlugin=="),
            (
                "// ==NTVPlugin==\n// @id d\n// @name n\n// @version 1\n// @api 1\n// @provides catalog\n",
                "结束行",
            ),
            (
                "// ==NTVPlugin==\n// @id Douban\n// @name 豆瓣\n// @version 1\n// ==/NTVPlugin==",
                "@id",
            ),
            (
                "// ==NTVPlugin==\n// @id d\n// @version 1\n// ==/NTVPlugin==",
                "@name",
            ),
            (
                "// ==NTVPlugin==\n// @id d\n// @name n\n// @version x\n// ==/NTVPlugin==",
                "@version",
            ),
            (
                "// ==NTVPlugin==\n// @id d\n// @name n\nconst a = 1;\n// ==/NTVPlugin==",
                "注释行",
            ),
        ] {
            let e = PluginManifest::parse(src).unwrap_err().to_string();
            assert!(e.contains(expected), "{src:?} -> {e}");
        }
        for (body, expected) in [
            ("", "@provides"),
            ("// @provides video\n", "@provides 不认识「video」"),
            (
                "// @provides catalog\n// @setting token text\n// @setting token secret\n",
                "重名",
            ),
            ("// @provides catalog\n// @setting 1x text\n", "名称"),
            ("// @provides catalog\n// @setting KEY number\n", "类型"),
            (
                "// @provides catalog\n// @setting KEY select\n",
                "要用 @option",
            ),
            ("// @provides catalog\n// @option KEY a\n", "没有这个配置项"),
            ("// @provides catalog\n// @setting\n", "名称"),
            ("// @provides catalog\n// @field api url\n", "@field 只用于"),
            ("// @provides resolver\n", "@match"),
            (
                "// @provides source\n// @login qrcode\n",
                "要写明凭据存进哪个配置项",
            ),
            (
                "// @provides source\n// @login qrcode COOKIE\n",
                "没有配置项「COOKIE」",
            ),
            (
                "// @provides source\n// @field D select D\n// @option D a\n// @login qrcode D\n",
                "应为文本类",
            ),
            (
                "// @provides source\n// @setting C secret C\n// @login sms C\n",
                "@login 不认识「sms」",
            ),
            (
                "// @provides catalog\n// @imageReferer m.douban.com\n",
                "@imageReferer",
            ),
        ] {
            let e = parse(body).unwrap_err();
            assert!(e.contains(expected), "{body:?} -> {e}");
        }
    }

    #[test]
    fn qr_login_declaration() {
        let m = parse(
            "// @provides source\n// @setting COOKIE secret Cookie\n// @login qrcode COOKIE\n",
        )
        .unwrap();
        let login = m.login.unwrap();
        assert_eq!(
            (login.kind, login.field.as_str(), login.level),
            (LoginKind::Qrcode, "COOKIE", ConfigLevel::Plugin)
        );
        let m = parse("// @provides source\n// @field DRIVE select 网盘\n// @option DRIVE quark 夸克\n// @field COOKIE secret Cookie\n// @login qrcode COOKIE\n").unwrap();
        assert_eq!(m.login.unwrap().level, ConfigLevel::Instance);
        assert_eq!(parse("// @provides source\n").unwrap().login, None);
    }

    #[test]
    fn plugin_api_version() {
        let check = |api: &str, expected: &str| {
            let src = format!(
                "// ==NTVPlugin==\n// @id d\n// @name n\n// @version 1\n{api}// @provides catalog\n// ==/NTVPlugin==\n"
            );
            let e = PluginManifest::parse(&src).unwrap_err().to_string();
            assert!(e.contains(expected), "{e}");
        };
        check("", "缺少 @api");
        check("// @api 3\n", "请更新应用");
        check("// @api 1\n", "请更新插件");
        check("// @api 0\n", "@api 应为正整数");
    }

    #[test]
    fn rejects_windows_reserved_and_unsafe_dot_plugin_ids() {
        let manifest_with_id = |id: &str| {
            format!(
                "// ==NTVPlugin==\n// @id {id}\n// @name n\n// @version 1\n// @api 2\n// @provides catalog\n// ==/NTVPlugin==\n"
            )
        };
        for bad in [
            "con",
            "prn",
            "aux",
            "nul",
            "com1",
            "com9",
            "lpt1",
            "lpt9",
            "con.plugin",
            "nul.v2",
            "com3.helper",
            ".hidden",
            "trailing.",
            "a..b",
            "..",
        ] {
            let err = PluginManifest::parse(&manifest_with_id(bad))
                .unwrap_err()
                .to_string();
            assert!(
                err.contains("@id"),
                "expected @id rejection for {bad}: {err}"
            );
        }
        // Valid reverse-DNS / dotted and non-reserved ids remain accepted.
        for good in ["com.example.demo", "console", "nullify", "com10", "lpt0"] {
            assert!(
                PluginManifest::parse(&manifest_with_id(good)).is_ok(),
                "expected valid id {good}"
            );
        }
    }
}
