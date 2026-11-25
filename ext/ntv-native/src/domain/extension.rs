//!
//! ```js
//! // ==NTVExtension==
//! // @id           douban
//! // @name         Douban
//! // @version      1
//! // @description  Douban movie and series lists, media details and search
//! // @hosts        m.douban.com
//! // @imageReferer https://m.douban.com/
//! // ==/NTVExtension==
//! ```
//!

use std::fmt;

use nsh_core::prelude::*;

const BEGIN: &str = "==NTVExtension==";
const END: &str = "==/NTVExtension==";

#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct ExtensionManifest {
    pub id: String,
    /// The display name.
    pub name: String,
    /// The version number (a positive integer), compared when updating a subscription.
    pub version: u32,
    /// The description.
    pub description: Option<String>,
    pub hosts: Vec<String>,
    /// The Referer sent when loading images.
    pub image_referer: Option<String>,
    pub env: Vec<EnvSpec>,
}

#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct EnvSpec {
    pub name: String,
    pub label: String,
}

/// Why a manifest is invalid.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestError(pub String);

impl fmt::Display for ManifestError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "扩展清单无效：{}", self.0)
    }
}

impl ExtensionManifest {
    pub fn parse(source: &str) -> Result<Self, ManifestError> {
        let err = |m: &str| ManifestError(m.to_owned());
        let mut lines = source
            .lines()
            .map(str::trim)
            .skip_while(|l| comment(l) != Some(BEGIN));
        if lines.next().is_none() {
            return Err(err("缺少 // ==NTVExtension== 声明块"));
        }
        let mut manifest = Self::default();
        let mut version = None;
        let mut closed = false;
        for line in lines {
            let Some(text) = comment(line) else {
                return Err(err("声明块只能由 // 注释行组成"));
            };
            if text == END {
                closed = true;
                break;
            }
            let Some(rest) = text.strip_prefix('@') else {
                continue;
            };
            let (key, value) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
            let value = value.trim();
            match key {
                "id" => manifest.id = value.to_owned(),
                "name" => manifest.name = value.to_owned(),
                "version" => {
                    version = Some(
                        value
                            .parse::<u32>()
                            .map_err(|_| err("@version 应为正整数"))?,
                    )
                }
                "description" => {
                    manifest.description = Some(value.to_owned()).filter(|s| !s.is_empty())
                }
                "hosts" => manifest
                    .hosts
                    .extend(value.split_whitespace().map(str::to_ascii_lowercase)),
                "imageReferer" => {
                    manifest.image_referer = Some(value.to_owned()).filter(|s| !s.is_empty())
                }
                "env" => manifest.env.push(
                    env_spec(value).ok_or_else(|| err("@env 名称应由大写字母、数字、_ 组成"))?,
                ),
                _ => {}
            }
        }
        if !closed {
            return Err(err("缺少 // ==/NTVExtension== 结束行"));
        }
        let id_ok = !manifest.id.is_empty()
            && manifest
                .id
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || "-_.".contains(c));
        if !id_ok {
            return Err(err("@id 应由小写字母、数字、-、_、. 组成"));
        }
        if manifest.name.is_empty() {
            return Err(err("缺少 @name"));
        }
        manifest.version = version
            .filter(|v| *v > 0)
            .ok_or_else(|| err("缺少 @version（正整数）"))?;
        if let Some(referer) = &manifest.image_referer
            && !(referer.starts_with("https://") || referer.starts_with("http://"))
        {
            return Err(err("@imageReferer 应为 http(s) 地址"));
        }
        Ok(manifest)
    }
}

fn env_spec(value: &str) -> Option<EnvSpec> {
    let (name, label) = value.split_once(char::is_whitespace).unwrap_or((value, ""));
    let valid = !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_');
    let label = label.trim();
    valid.then(|| EnvSpec {
        name: name.to_owned(),
        label: if label.is_empty() { name } else { label }.to_owned(),
    })
}

/// The text of a `// text` line.
fn comment(line: &str) -> Option<&str> {
    line.strip_prefix("//").map(str::trim)
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEAD: &str = "// ==NTVExtension==\n// @id douban\n// @name 豆瓣\n// @version 2\n";

    #[test]
    fn 读出清单() {
        let src = format!(
            "{HEAD}// @description  说明\n// @hosts m.douban.com\n// @hosts  API.example.com x.org\n// @imageReferer https://m.douban.com/\n// @env TMDB_TOKEN TMDB 读访问令牌\n// @env KEY\n// @future 忽略\n// ==/NTVExtension==\nexport function lists() {{}}"
        );
        let m = ExtensionManifest::parse(&src).unwrap();
        assert_eq!(
            (m.id.as_str(), m.name.as_str(), m.version),
            ("douban", "豆瓣", 2)
        );
        assert_eq!(m.description.as_deref(), Some("说明"));
        assert_eq!(m.hosts, ["m.douban.com", "api.example.com", "x.org"]);
        assert_eq!(m.image_referer.as_deref(), Some("https://m.douban.com/"));
        let env: Vec<_> = m
            .env
            .iter()
            .map(|e| (e.name.as_str(), e.label.as_str()))
            .collect();
        assert_eq!(env, [("TMDB_TOKEN", "TMDB 读访问令牌"), ("KEY", "KEY")]);
    }

    #[test]
    fn 声明块前可以有其他注释() {
        let src = format!("// 版权说明\n\n{HEAD}// ==/NTVExtension==\n");
        assert_eq!(
            ExtensionManifest::parse(&src).unwrap().hosts,
            Vec::<String>::new()
        );
    }

    #[test]
    fn 无效清单() {
        let cases = [
            ("export function x() {}", "缺少 // ==NTVExtension=="),
            (HEAD, "结束行"),
            (
                "// ==NTVExtension==\n// @id Douban\n// @name 豆瓣\n// @version 1\n// ==/NTVExtension==",
                "@id",
            ),
            (
                "// ==NTVExtension==\n// @id d\n// @version 1\n// ==/NTVExtension==",
                "@name",
            ),
            (
                "// ==NTVExtension==\n// @id d\n// @name n\n// @version x\n// ==/NTVExtension==",
                "@version",
            ),
            (
                "// ==NTVExtension==\n// @id d\n// @name n\n// ==/NTVExtension==",
                "@version",
            ),
            (
                "// ==NTVExtension==\n// @id d\n// @name n\nconst a = 1;\n// ==/NTVExtension==",
                "注释行",
            ),
            (
                "// ==NTVExtension==\n// @id d\n// @name n\n// @version 1\n// @env token 小写\n// ==/NTVExtension==",
                "@env",
            ),
            (
                "// ==NTVExtension==\n// @id d\n// @name n\n// @version 1\n// @env\n// ==/NTVExtension==",
                "@env",
            ),
        ];
        for (src, expected) in cases {
            let e = ExtensionManifest::parse(src).unwrap_err().to_string();
            assert!(e.contains(expected), "{src:?} -> {e}");
        }
    }
}
