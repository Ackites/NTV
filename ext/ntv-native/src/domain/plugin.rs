//! The plugin manifest: the declaration block at the top of a plugin's source declaring who the plugin is, which extension points it provides, what it may reach and what the user has to fill in.
//!
//! ```js
//! // ==NTVPlugin==
//! // @id           douban
//! // @name         Douban
//! // @version      1
//! // @api          2
//! // @provides     catalog
//! // @description  Douban movie and series lists, media details and search
//! // @hosts        m.douban.com
//! // @imageReferer https://m.douban.com/
//! // ==/NTVPlugin==
//! ```
//!
//! - `@provides`: the extension points provided (`catalog` media library, `source` playback source, `resolver` web resolver, `theme` theme), space separated, possibly over several lines;
//! - `@hosts`: the hosts the script may reach through `http.get` (subdomains included; `*` for any host);
//! - `@setting name type description`: plugin-level config items, filled in once by the user (such as an API token);
//! - `@field name type description`: instance-level config items (`source` only): one filled in per instance (such as a resource site's API URL);
//! - `@option name value display name`: the choices of a `select` config item;
//! - `@match`: the hosts of the URLs a `resolver` can resolve (same notation as `@hosts`);
//! - `@login qrcode config item`: scan login is supported and the credential it yields is written into this config item (plugin level or instance level, see [`super::login`]).
//!
//! The types and values of config items are in [`super::config`]; the values are only stored on the user's device and the script reads them from the global `config`.
//!
//! A plugin exports an object named after each extension point (`export const catalog = { lists, ... }`) and the host calls "extension point.function name";
//! the plugin-level `validate` is exported at the top level.

use std::fmt;

use nsh_core::prelude::*;

use super::{
    config::{self, ConfigField, ConfigOption},
    login::{ConfigLevel, LoginKind, LoginSpec},
};
use crate::i18n::tr;

const BEGIN: &str = "==NTVPlugin==";
const END: &str = "==/NTVPlugin==";

/// The plugin API version the host implements: the manifest's `@api` must equal it (older plugin versions are not supported).
pub const API_VERSION: u32 = 2;

/// The extension points a plugin can provide.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
pub enum Capability {
    /// Media library: lists, media details and search.
    Catalog,
    /// Playback source: searching playable videos by title and fetching their lines and episodes.
    Source,
    /// Web resolver: turning web play pages and the like into directly playable media URLs.
    Resolver,
    /// Theme: colors and the glass material (frosted glass, shader effects such as Liquid Glass).
    Theme,
}

impl Capability {
    /// The name in the manifest and the script: how `@provides` writes it, and the name of the object the plugin exports.
    pub fn key(self) -> &'static str {
        match self {
            Self::Catalog => "catalog",
            Self::Source => "source",
            Self::Resolver => "resolver",
            Self::Theme => "theme",
        }
    }

    /// Reads an extension point from its [`Self::key`] notation; `None` when unrecognized.
    pub(crate) fn parse(value: &str) -> Option<Self> {
        match value {
            "catalog" => Some(Self::Catalog),
            "source" => Some(Self::Source),
            "resolver" => Some(Self::Resolver),
            "theme" => Some(Self::Theme),
            _ => None,
        }
    }

    /// The name shown to the user, in the app's language.
    pub fn label(self) -> String {
        match self {
            Self::Catalog => tr!("plugins.capability.catalog"),
            Self::Source => tr!("plugins.capability.source"),
            Self::Resolver => tr!("plugins.capability.resolver"),
            Self::Theme => tr!("plugins.capability.theme"),
        }
    }
}

/// A plugin manifest.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct PluginManifest {
    /// The plugin id: lowercase letters, digits, `-`, `_` and `.`; plugins with the same id are the same plugin.
    pub id: String,
    /// The display name.
    pub name: String,
    /// The version number (a positive integer), compared when updating a subscription.
    pub version: u32,
    /// The plugin API version.
    pub api: u32,
    /// The extension points provided (at least one, no duplicates).
    pub provides: Vec<Capability>,
    /// The description.
    pub description: Option<String>,
    /// The reachable hosts (`*` for any host).
    pub hosts: Vec<String>,
    /// The Referer sent when loading images.
    pub image_referer: Option<String>,
    /// The plugin-level config items.
    pub settings: Vec<ConfigField>,
    /// The instance-level config items (`source` plugins).
    pub fields: Vec<ConfigField>,
    /// The hosts of the URLs a `resolver` can resolve.
    pub matches: Vec<String>,
    /// Scan login: the method and the config item the credential goes into; `None` without one.
    pub login: Option<LoginSpec>,
}

/// Why a manifest is invalid.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestError(pub String);

impl fmt::Display for ManifestError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&tr!("manifest.invalid", reason = self.0))
    }
}

impl PluginManifest {
    /// Whether the extension point `capability` is provided.
    pub fn provides(&self, capability: Capability) -> bool {
        self.provides.contains(&capability)
    }

    /// All the config items, plugin level and instance level.
    pub fn config_fields(&self) -> impl Iterator<Item = &ConfigField> {
        self.settings.iter().chain(&self.fields)
    }

    /// Reads the manifest out of a plugin's source.
    pub fn parse(source: &str) -> Result<Self, ManifestError> {
        let err = |m: &str| ManifestError(m.to_owned());
        let mut lines = source
            .lines()
            .map(str::trim)
            .skip_while(|l| comment(l) != Some(BEGIN));
        if lines.next().is_none() {
            return Err(err(&tr!("manifest.no_block")));
        }
        let mut draft = Draft::default();
        let mut closed = false;
        for line in lines {
            let Some(text) = comment(line) else {
                return Err(err(&tr!("manifest.block_lines")));
            };
            if text == END {
                closed = true;
                break;
            }
            let Some(rest) = text.strip_prefix('@') else {
                continue;
            };
            let (key, value) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
            draft.set(key, value.trim())?;
        }
        if !closed {
            return Err(err(&tr!("manifest.no_end")));
        }
        draft.finish()
    }
}

/// What is accumulated line by line while reading the declaration block.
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
    /// The `@login` method and config item name (the config item is only found in `finish`).
    login: Option<(LoginKind, String)>,
}

impl Draft {
    /// Records one `@key value` line; unknown fields are ignored.
    fn set(&mut self, key: &str, value: &str) -> Result<(), ManifestError> {
        let err = |m: String| ManifestError(m);
        let number = |what: &str| {
            value
                .parse::<u32>()
                .ok()
                .filter(|v| *v > 0)
                .ok_or_else(|| err(tr!("manifest.positive", what = what)))
        };
        match key {
            "id" => self.id = value.to_owned(),
            "name" => self.name = value.to_owned(),
            "version" => self.version = Some(number("@version")?),
            "api" => self.api = Some(number("@api")?),
            "provides" => {
                for word in value.split_whitespace() {
                    let capability = Capability::parse(word)
                        .ok_or_else(|| err(tr!("manifest.unknown_provides", word = word)))?;
                    if !self.provides.contains(&capability) {
                        self.provides.push(capability);
                    }
                }
            }
            "description" => self.description = Some(value.to_owned()).filter(|s| !s.is_empty()),
            "hosts" => self.hosts.extend(domains(value)),
            "imageReferer" => self.image_referer = Some(value.to_owned()).filter(|s| !s.is_empty()),
            "setting" => self.settings.push(ConfigField::parse(value, "@setting")?),
            "field" => self.fields.push(ConfigField::parse(value, "@field")?),
            "option" => self.options.push(config::parse_option(value)?),
            "match" => self.matches.extend(domains(value)),
            "login" => {
                let mut words = value.split_whitespace();
                let kind = words.next().unwrap_or_default();
                let kind = LoginKind::parse(kind)
                    .ok_or_else(|| err(tr!("manifest.unknown_login", kind = kind)))?;
                let field = words
                    .next()
                    .ok_or_else(|| err(tr!("manifest.login_field")))?;
                self.login = Some((kind, field.to_owned()));
            }
            // Unknown fields are left for a later API version
            _ => {}
        }
        Ok(())
    }

    fn finish(mut self) -> Result<PluginManifest, ManifestError> {
        let err = |m: &str| Err(ManifestError(m.to_owned()));
        let id_ok = !self.id.is_empty()
            && self
                .id
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || "-_.".contains(c));
        if !id_ok {
            return err(&tr!("manifest.id"));
        }
        if self.name.is_empty() {
            return err(&tr!("manifest.no_name"));
        }
        let Some(version) = self.version else {
            return err(&tr!("manifest.no_version"));
        };
        let Some(api) = self.api else {
            return err(&tr!("manifest.no_api"));
        };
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
            return err(&tr!("manifest.no_provides"));
        }
        if let Some(referer) = &self.image_referer
            && !(referer.starts_with("https://") || referer.starts_with("http://"))
        {
            return err(&tr!("manifest.image_referer"));
        }
        if !self.fields.is_empty() && !self.provides.contains(&Capability::Source) {
            return err(&tr!("manifest.field_source"));
        }
        if self.provides.contains(&Capability::Resolver) && self.matches.is_empty() {
            return err(&tr!("manifest.resolver_match"));
        }
        let login = match self.login.take() {
            None => None,
            Some((kind, field)) => {
                let found =
                    |list: &[ConfigField]| list.iter().find(|f| f.name == field).map(|f| f.kind);
                let (level, field_kind) = match (found(&self.settings), found(&self.fields)) {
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
        // Names are unique, so every choice attaches to exactly one config item: plugin level and instance level are merged to attach them, then split apart again
        let settings_len = self.settings.len();
        let mut all = std::mem::take(&mut self.settings);
        all.append(&mut self.fields);
        config::attach_options(&mut all, std::mem::take(&mut self.options))?;
        self.fields = all.split_off(settings_len);
        self.settings = all;
        Ok(PluginManifest {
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
        })
    }
}

/// Space separated hosts, lowercased.
fn domains(value: &str) -> impl Iterator<Item = String> + '_ {
    value.split_whitespace().map(str::to_ascii_lowercase)
}

/// The text of a `// text` line.
fn comment(line: &str) -> Option<&str> {
    line.strip_prefix("//").map(str::trim)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::FieldKind;

    const HEAD: &str = "// ==NTVPlugin==\n// @id douban\n// @name 豆瓣\n// @version 2\n// @api 2\n";

    fn parse(body: &str) -> Result<PluginManifest, String> {
        PluginManifest::parse(&format!("{HEAD}{body}// ==/NTVPlugin==\n"))
            .map_err(|e| e.to_string())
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
        let fields = |v: &[ConfigField]| {
            v.iter()
                .map(|f| (f.name.clone(), f.kind, f.label.clone(), f.optional))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            fields(&m.settings),
            [(
                "TMDB_TOKEN".to_owned(),
                FieldKind::Secret,
                "TMDB 读访问令牌".to_owned(),
                false
            )]
        );
        assert_eq!(
            fields(&m.fields),
            [
                (
                    "api".to_owned(),
                    FieldKind::Url,
                    "接口地址".to_owned(),
                    false
                ),
                ("note".to_owned(), FieldKind::Text, "note".to_owned(), true),
                (
                    "mode".to_owned(),
                    FieldKind::Select,
                    "模式".to_owned(),
                    false
                )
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
        let cases = [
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
        ];
        for (src, expected) in cases {
            let e = PluginManifest::parse(src).unwrap_err().to_string();
            assert!(e.contains(expected), "{src:?} -> {e}");
        }
        let body_cases = [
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
        ];
        for (body, expected) in body_cases {
            let e = parse(body).unwrap_err();
            assert!(e.contains(expected), "{body:?} -> {e}");
        }
    }

    #[test]
    fn qr_login_declaration() {
        // The credential is a plugin-level config item: sign in on the plugin page
        let m = parse(
            "// @provides source\n// @setting COOKIE secret Cookie\n// @login qrcode COOKIE\n",
        )
        .unwrap();
        let login = m.login.unwrap();
        assert_eq!(
            (login.kind, login.field.as_str(), login.level),
            (LoginKind::Qrcode, "COOKIE", ConfigLevel::Plugin)
        );
        // The credential is an instance-level config item: every playback source signs in on its own
        let m = parse("// @provides source\n// @field DRIVE select 网盘\n// @option DRIVE quark 夸克\n// @field COOKIE secret Cookie\n// @login qrcode COOKIE\n").unwrap();
        assert_eq!(m.login.unwrap().level, ConfigLevel::Instance);
        assert_eq!(parse("// @provides source\n").unwrap().login, None);
    }

    #[test]
    fn plugin_api_version() {
        let src = |api: &str| {
            format!(
                "// ==NTVPlugin==\n// @id d\n// @name n\n// @version 1\n{api}// @provides catalog\n// ==/NTVPlugin==\n"
            )
        };
        let e = PluginManifest::parse(&src("")).unwrap_err().to_string();
        assert!(e.contains("缺少 @api"), "{e}");
        let e = PluginManifest::parse(&src("// @api 3\n"))
            .unwrap_err()
            .to_string();
        assert!(e.contains("请更新应用"), "{e}");
        let e = PluginManifest::parse(&src("// @api 1\n"))
            .unwrap_err()
            .to_string();
        assert!(e.contains("请更新插件"), "{e}");
        let e = PluginManifest::parse(&src("// @api 0\n"))
            .unwrap_err()
            .to_string();
        assert!(e.contains("@api 应为正整数"), "{e}");
    }
}
