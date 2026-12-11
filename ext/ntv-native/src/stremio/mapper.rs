//! Pure Stremio Protocol v3 JSON normalizers and NTV domain mappers.
//!
//! Converts raw addon payloads (`manifest.json`, `catalog`, `meta`, `stream`, `subtitles`,
//! `addon_catalog`) into strictly typed, sanitized structures without mutating display strings
//! such as `stream.name`, `stream.description`, or `stream.title`.

use std::{
    collections::{BTreeMap, HashSet},
    fmt,
};

use serde::Deserialize;
use serde_json::Value;

use super::{
    types::{
        StremioAddonDescriptor, StremioBehaviorHints, StremioCatalogPage, StremioCatalogSpec,
        StremioConfigField, StremioConfigKind, StremioExtraSpec, StremioLink, StremioManifest,
        StremioMetaDetail, StremioMetaPreview, StremioResourceSpec, StremioStream,
        StremioStreamKind, StremioSubtitle, StremioSubtitleFormat, StremioTrailer,
        StremioUnsupportedReason, StremioVideo,
    },
    url::{normalize_manifest_url, sanitize_http_url, sanitize_stream_url},
};
use crate::{
    domain::{Media, MediaDetail, MediaKind, Person, Season, default_detail_sections},
    i18n::tr,
};

/// Upper bound on normalized subtitles returned per Stremio subtitle response.
pub const MAX_STREMIO_SUBTITLES: usize = 200;

/// Base URL used to expand TMDB-style relative `profile_path` values (e.g. `/abc123.jpg`).
const TMDB_PROFILE_BASE_URL: &str = "https://image.tmdb.org/t/p/w185";

/// Maximum filename length accepted for relative TMDB `profile_path` segments.
const MAX_TMDB_PROFILE_PATH_LEN: usize = 256;

/// Upper bounds on normalized cast and crew entries per Stremio meta detail response.
const MAX_STREMIO_CAST: usize = 50;
const MAX_STREMIO_CREW: usize = 20;

/// Stremio protocol response-level cache directives (in seconds).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CacheHints {
    pub cache_max_age: Option<u64>,
    pub stale_revalidate: Option<u64>,
    pub stale_error: Option<u64>,
}

/// Why a raw `manifest.json` payload failed validation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestParseError(pub String);

impl fmt::Display for ManifestParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&tr!("stremio.invalid_manifest", reason = self.0))
    }
}

/// Extracts optional Stremio v3 top-level cache hints (`cacheMaxAge`, `staleRevalidate`,
/// `staleError`) from a JSON response body.
pub fn extract_cache_hints(bytes: &[u8]) -> CacheHints {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct RawCacheHints {
        #[serde(default)]
        cache_max_age: Option<Value>,
        #[serde(default)]
        stale_revalidate: Option<Value>,
        #[serde(default)]
        stale_error: Option<Value>,
    }

    let Ok(raw) = serde_json::from_slice::<RawCacheHints>(bytes) else {
        return CacheHints::default();
    };
    CacheHints {
        cache_max_age: raw.cache_max_age.as_ref().and_then(value_to_u64),
        stale_revalidate: raw.stale_revalidate.as_ref().and_then(value_to_u64),
        stale_error: raw.stale_error.as_ref().and_then(value_to_u64),
    }
}

/// Parses and validates a raw Stremio Protocol v3 `manifest.json` payload.
pub fn parse_manifest(bytes: &[u8]) -> Result<StremioManifest, ManifestParseError> {
    let value: Value =
        serde_json::from_slice(bytes).map_err(|e| ManifestParseError(e.to_string()))?;
    normalize_manifest_value(value)
}

/// Validates and normalizes an already-parsed JSON `Value` into a [`StremioManifest`].
pub fn normalize_manifest_value(value: Value) -> Result<StremioManifest, ManifestParseError> {
    let Value::Object(mut obj) = value else {
        return Err(ManifestParseError(tr!("stremio.manifest_not_object")));
    };

    let id = required_string(&mut obj, "id")?;
    let version = required_scalar_string(&mut obj, "version")?;
    let name = required_string(&mut obj, "name")?;

    let description = obj.remove("description").and_then(value_to_trimmed_string);
    let logo = obj
        .remove("logo")
        .and_then(value_to_trimmed_string)
        .and_then(|u| sanitize_http_url(&u));
    let background = obj
        .remove("background")
        .and_then(value_to_trimmed_string)
        .and_then(|u| sanitize_http_url(&u));

    let types = parse_string_array_field(&mut obj, "types")?;
    let id_prefixes = parse_opt_string_array_field(&mut obj, "idPrefixes")?;
    let behavior_hints = parse_behavior_hints(obj.remove("behaviorHints"));
    let resources = parse_resources_field(&mut obj, &types)?;
    let catalogs = parse_catalogs_field(&mut obj, "catalogs")?;
    let addon_catalogs = parse_catalogs_field(&mut obj, "addonCatalogs")?;
    let config = parse_config_field(&mut obj)?;

    if resources.is_empty()
        && catalogs.is_empty()
        && addon_catalogs.is_empty()
        && !behavior_hints.configuration_required
    {
        return Err(ManifestParseError(tr!("stremio.manifest_empty")));
    }

    Ok(StremioManifest {
        id,
        version,
        name,
        description,
        logo,
        background,
        types,
        resources,
        catalogs,
        addon_catalogs,
        id_prefixes,
        behavior_hints,
        config,
    })
}

/// Parses a Stremio catalog endpoint JSON response (`{ metas: [...] }`).
pub fn parse_catalog_page(bytes: &[u8]) -> Result<StremioCatalogPage, serde_json::Error> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct RawCatalogResponse {
        #[serde(default)]
        metas: Vec<Value>,
        #[serde(default)]
        has_more: Option<bool>,
        #[serde(default)]
        cache_max_age: Option<Value>,
    }

    let raw: RawCatalogResponse = serde_json::from_slice(bytes)?;
    let items: Vec<StremioMetaPreview> = raw
        .metas
        .into_iter()
        .filter_map(|v| serde_json::from_value::<RawMeta>(v).ok())
        .filter_map(map_meta_preview)
        .collect();
    let has_more = raw.has_more.unwrap_or(!items.is_empty());
    let cache_max_age = raw.cache_max_age.as_ref().and_then(value_to_u64);

    Ok(StremioCatalogPage {
        items,
        has_more,
        cache_max_age,
    })
}

/// Parses a Stremio meta endpoint JSON response (`{ meta: { ... } | null }`).
pub fn parse_meta_detail(bytes: &[u8]) -> Result<Option<StremioMetaDetail>, serde_json::Error> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct RawMetaResponse {
        #[serde(default)]
        meta: Option<Value>,
        #[serde(default)]
        cache_max_age: Option<Value>,
    }

    let raw: RawMetaResponse = serde_json::from_slice(bytes)?;
    let cache_max_age = raw.cache_max_age.as_ref().and_then(value_to_u64);
    let Some(meta_val) = raw.meta.filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let parsed: RawMeta = serde_json::from_value(meta_val)?;
    Ok(map_meta_detail(parsed, cache_max_age))
}

/// Parses a Stremio streams endpoint JSON response (`{ streams: [...] }`).
pub fn parse_streams(bytes: &[u8]) -> Result<Vec<StremioStream>, serde_json::Error> {
    #[derive(Deserialize)]
    struct RawStreamsResponse {
        #[serde(default)]
        streams: Vec<Value>,
    }

    let raw: RawStreamsResponse = serde_json::from_slice(bytes)?;
    Ok(raw
        .streams
        .into_iter()
        .filter_map(|v| serde_json::from_value::<RawStream>(v).ok())
        .map(map_stream)
        .collect())
}

/// Parses a Stremio subtitles endpoint JSON response (`{ subtitles: [...] }`).
pub fn parse_subtitles(bytes: &[u8]) -> Result<Vec<StremioSubtitle>, serde_json::Error> {
    #[derive(Deserialize)]
    struct RawSubtitlesResponse {
        #[serde(default)]
        subtitles: Vec<Value>,
    }
    #[derive(Deserialize)]
    struct RawSub {
        #[serde(default)]
        id: Option<Value>,
        #[serde(default)]
        url: Option<String>,
        #[serde(default)]
        lang: Option<String>,
    }

    let raw: RawSubtitlesResponse = serde_json::from_slice(bytes)?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for entry in raw.subtitles {
        let Ok(sub) = serde_json::from_value::<RawSub>(entry) else {
            continue;
        };
        let Some(url) = sub.url.as_deref().and_then(sanitize_http_url) else {
            continue;
        };
        if !seen.insert(url.clone()) {
            continue;
        }
        let id = sub
            .id
            .and_then(value_to_scalar_string)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| url.clone());
        let lang = sub
            .lang
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("und")
            .to_owned();
        let format = subtitle_format_of_url(&url);
        out.push(StremioSubtitle {
            id,
            url,
            lang,
            format,
        });
        if out.len() >= MAX_STREMIO_SUBTITLES {
            break;
        }
    }
    Ok(out)
}

/// Parses a Stremio `addon_catalog` endpoint JSON response (`{ addons: [...] }`).
pub fn parse_addon_catalog(
    bytes: &[u8],
    allow_loopback: bool,
) -> Result<Vec<StremioAddonDescriptor>, serde_json::Error> {
    #[derive(Deserialize)]
    struct RawAddonCatalogResponse {
        #[serde(default)]
        addons: Vec<Value>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct RawAddonDescriptor {
        #[serde(default)]
        transport_url: Option<String>,
        #[serde(default)]
        transport_name: Option<String>,
        #[serde(default)]
        manifest: Option<Value>,
    }

    let raw: RawAddonCatalogResponse = serde_json::from_slice(bytes)?;
    let mut out = Vec::new();
    for entry in raw.addons {
        let Ok(desc) = serde_json::from_value::<RawAddonDescriptor>(entry) else {
            continue;
        };
        let Some(raw_url) = desc.transport_url.as_deref() else {
            continue;
        };
        let Ok(norm_url) = normalize_manifest_url(raw_url, allow_loopback) else {
            continue;
        };
        let Some(manifest_val) = desc.manifest else {
            continue;
        };
        let Ok(manifest) = normalize_manifest_value(manifest_val) else {
            continue;
        };
        let transport_name = desc
            .transport_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("http")
            .to_owned();
        out.push(StremioAddonDescriptor {
            transport_url: norm_url.transport_url,
            redacted_url: norm_url.redacted_url,
            transport_name,
            manifest,
        });
    }
    Ok(out)
}

/// Maps a Stremio content type string (`movie`, `series`, `anime`, `tv`, `channel`, ...) to NTV's
/// [`MediaKind`].
pub fn stremio_type_to_media_kind(stremio_type: &str) -> MediaKind {
    match stremio_type.trim().to_ascii_lowercase().as_str() {
        "series" | "tv" | "channel" | "anime" => MediaKind::Tv,
        _ => MediaKind::Movie,
    }
}

/// Extracts a 4-digit release year (`1880..=2100`) from an optional year/releaseInfo/ISO date string.
pub fn extract_year_from_str(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    if bytes.len() < 4 {
        return None;
    }
    for i in 0..=bytes.len() - 4 {
        if bytes[i..i + 4].iter().all(u8::is_ascii_digit) {
            // Avoid matching 5+ digit numbers like timestamps or IDs.
            let prev_digit = i > 0 && bytes[i - 1].is_ascii_digit();
            let next_digit = i + 4 < bytes.len() && bytes[i + 4].is_ascii_digit();
            if prev_digit || next_digit {
                continue;
            }
            if let Ok(s) = std::str::from_utf8(&bytes[i..i + 4])
                && let Ok(n) = s.parse::<u32>()
                && (1880..=2100).contains(&n)
            {
                return Some(s.to_owned());
            }
        }
    }
    None
}

// ---------- Manifest Normalization Helpers ----------

fn required_string(
    obj: &mut serde_json::Map<String, Value>,
    field: &str,
) -> Result<String, ManifestParseError> {
    let Some(val) = obj.remove(field) else {
        return Err(ManifestParseError(tr!(
            "stremio.manifest_missing_field",
            field = field
        )));
    };
    let Value::String(s) = val else {
        return Err(ManifestParseError(tr!(
            "stremio.manifest_bad_field",
            field = field
        )));
    };
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Err(ManifestParseError(tr!(
            "stremio.manifest_missing_field",
            field = field
        )));
    }
    Ok(trimmed.to_owned())
}

fn required_scalar_string(
    obj: &mut serde_json::Map<String, Value>,
    field: &str,
) -> Result<String, ManifestParseError> {
    let Some(val) = obj.remove(field) else {
        return Err(ManifestParseError(tr!(
            "stremio.manifest_missing_field",
            field = field
        )));
    };
    let Some(s) = value_to_scalar_string(val).filter(|s| !s.is_empty()) else {
        return Err(ManifestParseError(tr!(
            "stremio.manifest_bad_field",
            field = field
        )));
    };
    Ok(s)
}

fn parse_string_array_field(
    obj: &mut serde_json::Map<String, Value>,
    field: &str,
) -> Result<Vec<String>, ManifestParseError> {
    let Some(val) = obj.remove(field) else {
        return Ok(Vec::new());
    };
    if val.is_null() {
        return Ok(Vec::new());
    }
    let Value::Array(items) = val else {
        return Err(ManifestParseError(tr!(
            "stremio.manifest_bad_field",
            field = field
        )));
    };
    Ok(dedup_strings(
        items.into_iter().filter_map(value_to_trimmed_string),
    ))
}

fn parse_opt_string_array_field(
    obj: &mut serde_json::Map<String, Value>,
    field: &str,
) -> Result<Option<Vec<String>>, ManifestParseError> {
    let Some(val) = obj.remove(field) else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let Value::Array(items) = val else {
        return Err(ManifestParseError(tr!(
            "stremio.manifest_bad_field",
            field = field
        )));
    };
    let list = dedup_strings(items.into_iter().filter_map(value_to_trimmed_string));
    Ok((!list.is_empty()).then_some(list))
}

fn parse_behavior_hints(val: Option<Value>) -> StremioBehaviorHints {
    let Some(Value::Object(map)) = val else {
        return StremioBehaviorHints::default();
    };
    let flag = |key: &str| map.get(key).and_then(Value::as_bool).unwrap_or(false);
    StremioBehaviorHints {
        adult: flag("adult"),
        p2p: flag("p2p"),
        configurable: flag("configurable"),
        configuration_required: flag("configurationRequired"),
    }
}

fn parse_resources_field(
    obj: &mut serde_json::Map<String, Value>,
    manifest_types: &[String],
) -> Result<Vec<StremioResourceSpec>, ManifestParseError> {
    let Some(val) = obj.remove("resources") else {
        return Ok(Vec::new());
    };
    if val.is_null() {
        return Ok(Vec::new());
    }
    let Value::Array(items) = val else {
        return Err(ManifestParseError(tr!(
            "stremio.manifest_bad_field",
            field = "resources"
        )));
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        match item {
            Value::String(name) => {
                let name = name.trim();
                if !name.is_empty() {
                    out.push(StremioResourceSpec {
                        name: name.to_owned(),
                        types: manifest_types.to_vec(),
                        id_prefixes: None,
                    });
                }
            }
            Value::Object(mut map) => {
                let Some(name) = map.remove("name").and_then(value_to_trimmed_string) else {
                    continue;
                };
                let spec_types = match map.remove("types") {
                    Some(Value::Array(arr)) => {
                        dedup_strings(arr.into_iter().filter_map(value_to_trimmed_string))
                    }
                    _ => Vec::new(),
                };
                let types = if spec_types.is_empty() {
                    manifest_types.to_vec()
                } else {
                    spec_types
                };
                let id_prefixes = match map.remove("idPrefixes") {
                    Some(Value::Array(arr)) => {
                        let list =
                            dedup_strings(arr.into_iter().filter_map(value_to_trimmed_string));
                        (!list.is_empty()).then_some(list)
                    }
                    _ => None,
                };
                out.push(StremioResourceSpec {
                    name,
                    types,
                    id_prefixes,
                });
            }
            _ => {}
        }
    }
    Ok(out)
}

fn parse_catalogs_field(
    obj: &mut serde_json::Map<String, Value>,
    field: &str,
) -> Result<Vec<StremioCatalogSpec>, ManifestParseError> {
    let Some(val) = obj.remove(field) else {
        return Ok(Vec::new());
    };
    if val.is_null() {
        return Ok(Vec::new());
    }
    let Value::Array(items) = val else {
        return Err(ManifestParseError(tr!(
            "stremio.manifest_bad_field",
            field = field
        )));
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Ok(raw) = serde_json::from_value::<RawCatalogSpec>(item) else {
            continue;
        };
        let Some(media_type) = clean_string(Some(raw.media_type)) else {
            continue;
        };
        let Some(id) = clean_string(Some(raw.id)) else {
            continue;
        };
        let extra = normalize_catalog_extra(
            raw.extra,
            raw.extra_supported,
            raw.extra_required,
            raw.genres,
        );
        out.push(StremioCatalogSpec {
            media_type,
            id,
            name: clean_string(raw.name),
            extra,
        });
    }
    Ok(out)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCatalogSpec {
    #[serde(rename = "type", default)]
    media_type: String,
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    extra: Vec<RawExtraSpec>,
    #[serde(default)]
    extra_supported: Vec<String>,
    #[serde(default)]
    extra_required: Vec<String>,
    #[serde(default)]
    genres: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawExtraSpec {
    #[serde(default)]
    name: String,
    #[serde(default)]
    is_required: bool,
    #[serde(default)]
    options: Vec<Value>,
    #[serde(default)]
    options_limit: Option<Value>,
}

/// Merges modern `extra[]` declarations with legacy `extraSupported`, `extraRequired`, and `genres`.
fn normalize_catalog_extra(
    modern: Vec<RawExtraSpec>,
    supported: Vec<String>,
    required: Vec<String>,
    genres: Vec<String>,
) -> Vec<StremioExtraSpec> {
    let mut out: Vec<StremioExtraSpec> = Vec::new();
    for raw in modern {
        let Some(name) = clean_string(Some(raw.name)) else {
            continue;
        };
        if out.iter().any(|e| e.name == name) {
            continue;
        }
        let options = dedup_strings(raw.options.into_iter().filter_map(value_to_scalar_string));
        let options_limit = raw
            .options_limit
            .as_ref()
            .and_then(value_to_u64)
            .and_then(|n| u32::try_from(n).ok())
            .filter(|&n| n > 0);
        out.push(StremioExtraSpec {
            name,
            is_required: raw.is_required,
            options,
            options_limit,
        });
    }

    let clean_genres = dedup_strings(genres.into_iter().filter_map(|g| clean_string(Some(g))));
    if !clean_genres.is_empty() {
        if let Some(existing) = out.iter_mut().find(|e| e.name == "genre") {
            if existing.options.is_empty() {
                existing.options = clean_genres;
            }
        } else {
            out.push(StremioExtraSpec {
                name: "genre".to_owned(),
                is_required: false,
                options: clean_genres,
                options_limit: None,
            });
        }
    }

    for name in supported.into_iter().filter_map(|s| clean_string(Some(s))) {
        if !out.iter().any(|e| e.name == name) {
            out.push(StremioExtraSpec {
                name,
                is_required: false,
                options: Vec::new(),
                options_limit: None,
            });
        }
    }

    for name in required.into_iter().filter_map(|s| clean_string(Some(s))) {
        if let Some(existing) = out.iter_mut().find(|e| e.name == name) {
            existing.is_required = true;
        } else {
            out.push(StremioExtraSpec {
                name,
                is_required: true,
                options: Vec::new(),
                options_limit: None,
            });
        }
    }

    out
}

fn parse_config_field(
    obj: &mut serde_json::Map<String, Value>,
) -> Result<Vec<StremioConfigField>, ManifestParseError> {
    let Some(val) = obj.remove("config") else {
        return Ok(Vec::new());
    };
    if val.is_null() {
        return Ok(Vec::new());
    }
    let Value::Array(items) = val else {
        return Err(ManifestParseError(tr!(
            "stremio.manifest_bad_field",
            field = "config"
        )));
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        let Value::Object(mut map) = item else {
            continue;
        };
        let Some(key) = map.remove("key").and_then(value_to_trimmed_string) else {
            continue;
        };
        if !seen.insert(key.clone()) {
            continue;
        }
        let kind_str = map
            .remove("type")
            .and_then(value_to_trimmed_string)
            .unwrap_or_default()
            .to_ascii_lowercase();
        let field_type = match kind_str.as_str() {
            "text" => StremioConfigKind::Text,
            "number" => StremioConfigKind::Number,
            "password" => StremioConfigKind::Password,
            "checkbox" => StremioConfigKind::Checkbox,
            "select" => StremioConfigKind::Select,
            _ => continue,
        };
        let default = map.remove("default").and_then(value_to_config_default);
        let title = map.remove("title").and_then(value_to_trimmed_string);
        let options = match map.remove("options") {
            Some(Value::Array(arr)) => {
                dedup_strings(arr.into_iter().filter_map(value_to_scalar_string))
            }
            _ => Vec::new(),
        };
        let required = map
            .remove("required")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        out.push(StremioConfigField {
            key,
            field_type,
            default,
            title,
            options,
            required,
        });
    }
    Ok(out)
}

// ---------- Meta Mapping ----------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawMeta {
    #[serde(default)]
    id: Option<Value>,
    #[serde(rename = "type", default)]
    media_type: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    poster: Option<String>,
    #[serde(default)]
    poster_shape: Option<String>,
    #[serde(default)]
    background: Option<String>,
    #[serde(default)]
    logo: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    release_info: Option<Value>,
    #[serde(default)]
    year: Option<Value>,
    #[serde(default)]
    released: Option<String>,
    #[serde(default)]
    imdb_rating: Option<Value>,
    #[serde(default, rename = "imdb_id")]
    imdb_id: Option<String>,
    #[serde(default)]
    genres: Option<Value>,
    #[serde(default)]
    genre: Option<Value>,
    #[serde(default)]
    runtime: Option<Value>,
    #[serde(default)]
    country: Option<Value>,
    #[serde(default)]
    director: Option<Value>,
    #[serde(default)]
    cast: Option<Value>,
    #[serde(default, rename = "credits_cast", alias = "creditsCast")]
    credits_cast: Option<Value>,
    #[serde(default, rename = "credits_crew", alias = "creditsCrew")]
    credits_crew: Option<Value>,
    #[serde(default)]
    website: Option<String>,
    #[serde(default)]
    links: Vec<Value>,
    #[serde(default)]
    videos: Vec<Value>,
    #[serde(default)]
    trailers: Vec<Value>,
    #[serde(default)]
    trailer_streams: Vec<Value>,
    #[serde(default)]
    behavior_hints: Option<RawMetaBehaviorHints>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RawMetaBehaviorHints {
    #[serde(default)]
    default_video_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawVideo {
    #[serde(default)]
    id: Option<Value>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    season: Option<Value>,
    #[serde(default)]
    episode: Option<Value>,
    #[serde(default)]
    number: Option<Value>,
    #[serde(default)]
    released: Option<String>,
    #[serde(default)]
    overview: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    thumbnail: Option<String>,
    #[serde(default)]
    streams: Vec<Value>,
}

#[derive(Deserialize)]
struct RawLink {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    category: Option<String>,
    #[serde(default)]
    url: Option<String>,
}

#[derive(Deserialize)]
struct RawTrailer {
    #[serde(default)]
    source: Option<String>,
    #[serde(rename = "type", default)]
    trailer_type: Option<String>,
}

#[derive(Deserialize)]
struct RawCreditCast {
    #[serde(default)]
    name: Option<Value>,
    #[serde(default)]
    character: Option<Value>,
    #[serde(default)]
    role: Option<Value>,
    #[serde(default, alias = "profilePath")]
    profile_path: Option<Value>,
    #[serde(default)]
    photo: Option<Value>,
    #[serde(default)]
    image: Option<Value>,
    #[serde(default)]
    avatar: Option<Value>,
}

#[derive(Deserialize)]
struct RawCreditCrew {
    #[serde(default)]
    name: Option<Value>,
    #[serde(default)]
    job: Option<Value>,
    #[serde(default)]
    role: Option<Value>,
    #[serde(default)]
    department: Option<Value>,
    #[serde(default, alias = "profilePath")]
    profile_path: Option<Value>,
    #[serde(default)]
    photo: Option<Value>,
    #[serde(default)]
    image: Option<Value>,
    #[serde(default)]
    avatar: Option<Value>,
}

fn map_meta_preview(raw: RawMeta) -> Option<StremioMetaPreview> {
    let id = raw.id.and_then(value_to_scalar_string)?;
    let media_type = clean_string(raw.media_type)?;
    let name = clean_string(raw.name)?;
    let kind = stremio_type_to_media_kind(&media_type);
    let poster = raw.poster.as_deref().and_then(sanitize_http_url);
    let poster_shape = clean_string(raw.poster_shape);
    let background = raw.background.as_deref().and_then(sanitize_http_url);
    let logo = raw.logo.as_deref().and_then(sanitize_http_url);
    let description = clean_string(raw.description);
    let release_info = raw.release_info.and_then(value_to_scalar_string);
    let raw_year = raw.year.and_then(value_to_scalar_string);
    let year = raw_year
        .as_deref()
        .and_then(extract_year_from_str)
        .or_else(|| release_info.as_deref().and_then(extract_year_from_str))
        .or_else(|| raw.released.as_deref().and_then(extract_year_from_str));
    let rating = raw.imdb_rating.as_ref().and_then(parse_rating);
    let genres = collect_string_field(raw.genres)
        .or_else(|| collect_string_field(raw.genre))
        .unwrap_or_default();

    let media = Media {
        id: format!("{media_type}/{id}"),
        kind,
        title: name.clone(),
        original_title: None,
        year: year.clone(),
        rating,
        poster: poster.clone(),
        backdrop: background.clone(),
        logo: logo.clone(),
        subtitle: release_info.clone(),
        overview: description.clone(),
    };

    Some(StremioMetaPreview {
        id,
        media_type,
        kind,
        name,
        poster,
        poster_shape,
        background,
        logo,
        description,
        release_info,
        year,
        rating,
        genres,
        media,
    })
}

fn map_meta_detail(raw: RawMeta, cache_max_age: Option<u64>) -> Option<StremioMetaDetail> {
    let id = raw.id.and_then(value_to_scalar_string)?;
    let media_type = clean_string(raw.media_type)?;
    let name = clean_string(raw.name)?;
    let kind = stremio_type_to_media_kind(&media_type);
    let poster = raw.poster.as_deref().and_then(sanitize_http_url);
    let background = raw.background.as_deref().and_then(sanitize_http_url);
    let logo = raw.logo.as_deref().and_then(sanitize_http_url);
    let description = clean_string(raw.description);
    let release_info = raw.release_info.and_then(value_to_scalar_string);
    let raw_year = raw.year.and_then(value_to_scalar_string);
    let year = raw_year
        .as_deref()
        .and_then(extract_year_from_str)
        .or_else(|| release_info.as_deref().and_then(extract_year_from_str))
        .or_else(|| raw.released.as_deref().and_then(extract_year_from_str));
    let rating = raw.imdb_rating.as_ref().and_then(parse_rating);
    let runtime = raw.runtime.and_then(value_to_scalar_string);
    let website = raw.website.as_deref().and_then(sanitize_http_url);

    let mut genres = collect_string_field(raw.genres)
        .or_else(|| collect_string_field(raw.genre))
        .unwrap_or_default();
    let countries = collect_comma_or_array(raw.country);
    let mut director_names = collect_comma_or_array(raw.director);
    let mut cast_names = collect_string_field(raw.cast).unwrap_or_default();

    let mut links = Vec::new();
    for entry in raw.links {
        let Ok(link) = serde_json::from_value::<RawLink>(entry) else {
            continue;
        };
        let (Some(link_name), Some(category)) =
            (clean_string(link.name), clean_string(link.category))
        else {
            continue;
        };
        let cat_lower = category.to_ascii_lowercase();
        match cat_lower.as_str() {
            "genres" | "genre" => push_unique(&mut genres, &link_name),
            "cast" | "actor" | "actors" => push_unique(&mut cast_names, &link_name),
            "director" | "directors" => push_unique(&mut director_names, &link_name),
            _ => {}
        }
        links.push(StremioLink {
            name: link_name,
            category,
            url: clean_string(link.url),
        });
    }

    let directors = build_crew_people(raw.credits_crew, director_names);
    let cast = build_cast_people(raw.credits_cast, cast_names);

    let videos: Vec<StremioVideo> = raw
        .videos
        .into_iter()
        .filter_map(|v| serde_json::from_value::<RawVideo>(v).ok())
        .filter_map(map_video)
        .collect();

    let seasons = if kind == MediaKind::Tv {
        group_videos_into_seasons(&videos)
    } else {
        Vec::new()
    };
    let episode_count = (!videos.is_empty()).then_some(videos.len() as u32);

    let mut ids = BTreeMap::new();
    ids.insert("stremio".to_owned(), id.clone());
    if let Some(imdb) = clean_string(raw.imdb_id).filter(|s| is_imdb_id(s)) {
        ids.insert("imdb".to_owned(), imdb);
    } else if is_imdb_id(&id) {
        ids.insert("imdb".to_owned(), id.clone());
    }
    extract_prefixed_id(&id, &mut ids);

    let backdrops: Vec<String> = background.iter().cloned().collect();
    let media = Media {
        id: format!("{media_type}/{id}"),
        kind,
        title: name,
        original_title: None,
        year,
        rating,
        poster,
        backdrop: background,
        logo,
        subtitle: release_info.clone(),
        overview: description,
    };
    let detail = MediaDetail {
        media,
        genres,
        countries,
        runtime,
        episode_count,
        directors,
        cast,
        backdrops,
        aliases: Vec::new(),
        ids,
        seasons,
        sections: default_detail_sections(),
    };

    let trailers = raw
        .trailers
        .into_iter()
        .filter_map(|v| serde_json::from_value::<RawTrailer>(v).ok())
        .filter_map(|t| {
            let source = clean_string(t.source)?;
            let trailer_type = clean_string(t.trailer_type).unwrap_or_else(|| "Trailer".to_owned());
            Some(StremioTrailer {
                source,
                trailer_type,
            })
        })
        .collect();

    let trailer_streams = raw
        .trailer_streams
        .into_iter()
        .filter_map(|v| serde_json::from_value::<RawStream>(v).ok())
        .map(map_stream)
        .collect();

    let default_video_id = raw
        .behavior_hints
        .and_then(|h| clean_string(h.default_video_id));

    Some(StremioMetaDetail {
        id,
        media_type,
        detail,
        videos,
        default_video_id,
        links,
        trailers,
        trailer_streams,
        release_info,
        website,
        cache_max_age,
    })
}

fn map_video(raw: RawVideo) -> Option<StremioVideo> {
    let id = raw.id.and_then(value_to_scalar_string)?;
    let season = raw
        .season
        .as_ref()
        .and_then(value_to_u64)
        .and_then(|n| u32::try_from(n).ok());
    let episode = raw
        .episode
        .as_ref()
        .or(raw.number.as_ref())
        .and_then(value_to_u64)
        .and_then(|n| u32::try_from(n).ok());
    let title = clean_string(raw.title)
        .or_else(|| clean_string(raw.name))
        .unwrap_or_else(|| match episode {
            Some(ep) => format!("Episode {ep}"),
            None => id.clone(),
        });
    let released = clean_string(raw.released);
    let overview = clean_string(raw.overview).or_else(|| clean_string(raw.description));
    let thumbnail = raw.thumbnail.as_deref().and_then(sanitize_http_url);
    let streams = raw
        .streams
        .into_iter()
        .filter_map(|v| serde_json::from_value::<RawStream>(v).ok())
        .map(map_stream)
        .collect();

    Some(StremioVideo {
        id,
        title,
        season,
        episode,
        released,
        overview,
        thumbnail,
        streams,
    })
}

fn group_videos_into_seasons(videos: &[StremioVideo]) -> Vec<Season> {
    let mut by_season: BTreeMap<u32, (u32, Option<String>)> = BTreeMap::new();
    for video in videos {
        let Some(season_num) = video.season.filter(|&n| n > 0) else {
            continue;
        };
        let entry = by_season.entry(season_num).or_insert((0, None));
        entry.0 += 1;
        if let Some(year) = video.released.as_deref().and_then(extract_year_from_str) {
            match &entry.1 {
                Some(existing) if existing.as_str() <= year.as_str() => {}
                _ => entry.1 = Some(year),
            }
        }
    }
    by_season
        .into_iter()
        .take(100)
        .map(|(number, (count, year))| Season {
            number,
            title: None,
            year,
            episode_count: Some(count),
            poster: None,
        })
        .collect()
}

/// Builds the normalized cast list, preferring richer `credits_cast` entries (character + photo)
/// and falling back to plain `cast` / `links` names without duplicates.
fn build_cast_people(raw_credits: Option<Value>, fallback_names: Vec<String>) -> Vec<Person> {
    let mut out = Vec::new();
    if let Some(Value::Array(entries)) = raw_credits {
        for entry in entries {
            let Ok(raw) = serde_json::from_value::<RawCreditCast>(entry) else {
                continue;
            };
            let Some(name) = raw.name.and_then(value_to_trimmed_string) else {
                continue;
            };
            let role = raw
                .character
                .and_then(value_to_trimmed_string)
                .or_else(|| raw.role.and_then(value_to_trimmed_string));
            let avatar = resolve_credit_photo(&[
                raw.profile_path.as_ref(),
                raw.photo.as_ref(),
                raw.image.as_ref(),
                raw.avatar.as_ref(),
            ]);
            push_or_enrich_person(&mut out, Person { name, role, avatar }, MAX_STREMIO_CAST);
        }
    }
    for name in fallback_names {
        push_or_enrich_person(
            &mut out,
            Person {
                name,
                role: None,
                avatar: None,
            },
            MAX_STREMIO_CAST,
        );
    }
    out
}

/// Builds the normalized directors/crew list, preferring richer `credits_crew` entries (job /
/// department + photo) with directors ordered first, deduplicating against plain `director` /
/// `links` names while falling back cleanly when `credits_crew` is absent.
fn build_crew_people(raw_credits: Option<Value>, fallback_directors: Vec<String>) -> Vec<Person> {
    let mut explicit_directors = Vec::new();
    let mut matched_directors = Vec::new();
    let mut other_crew = Vec::new();

    if let Some(Value::Array(entries)) = raw_credits {
        for entry in entries {
            let Ok(raw) = serde_json::from_value::<RawCreditCrew>(entry) else {
                continue;
            };
            let Some(name) = raw.name.and_then(value_to_trimmed_string) else {
                continue;
            };
            let job = raw.job.and_then(value_to_trimmed_string);
            let department = raw.department.and_then(value_to_trimmed_string);
            let is_director = is_director_role(job.as_deref(), department.as_deref());
            let role = job
                .or_else(|| raw.role.and_then(value_to_trimmed_string))
                .or(department);
            let avatar = resolve_credit_photo(&[
                raw.profile_path.as_ref(),
                raw.photo.as_ref(),
                raw.image.as_ref(),
                raw.avatar.as_ref(),
            ]);
            let matches_fallback = fallback_directors
                .iter()
                .any(|d| d.eq_ignore_ascii_case(&name));
            let person = Person { name, role, avatar };
            if is_director {
                explicit_directors.push(person);
            } else if matches_fallback {
                matched_directors.push(person);
            } else {
                other_crew.push(person);
            }
        }
    }

    let mut out = Vec::new();
    for person in explicit_directors {
        push_or_enrich_person(&mut out, person, MAX_STREMIO_CREW);
    }
    for person in matched_directors {
        push_or_enrich_person(&mut out, person, MAX_STREMIO_CREW);
    }
    for name in fallback_directors {
        push_or_enrich_person(
            &mut out,
            Person {
                name,
                role: None,
                avatar: None,
            },
            MAX_STREMIO_CREW,
        );
    }
    for person in other_crew {
        push_or_enrich_person(&mut out, person, MAX_STREMIO_CREW);
    }
    out
}

fn is_director_role(job: Option<&str>, department: Option<&str>) -> bool {
    if let Some(j) = job {
        matches!(
            j.to_ascii_lowercase().as_str(),
            "director" | "co-director" | "series director" | "creator"
        )
    } else {
        department.is_some_and(|d| d.eq_ignore_ascii_case("directing"))
    }
}

fn push_or_enrich_person(list: &mut Vec<Person>, person: Person, cap: usize) {
    if let Some(existing) = list
        .iter_mut()
        .find(|p| p.name.eq_ignore_ascii_case(&person.name))
    {
        if existing.role.is_none() && person.role.is_some() {
            existing.role = person.role;
        }
        if existing.avatar.is_none() && person.avatar.is_some() {
            existing.avatar = person.avatar;
        }
        return;
    }
    if list.len() < cap {
        list.push(person);
    }
}

fn resolve_credit_photo(candidates: &[Option<&Value>]) -> Option<String> {
    candidates
        .iter()
        .flatten()
        .filter_map(|v| v.as_str())
        .find_map(sanitize_person_photo)
}

/// Sanitizes a Stremio person photo reference:
/// - Expands TMDB-style single-segment relative paths (`/abc123.jpg`) to
///   `https://image.tmdb.org/t/p/w185<path>` after verifying clean ASCII filename characters.
/// - Preserves safe `http://` / `https://` URLs via [`sanitize_http_url`].
/// - Rejects protocol-relative URLs (`//...`), path traversal (`..`), nested paths, query/fragment
///   suffixes, whitespace, and non-HTTP(S) schemes (`javascript:`, `file:`, `data:`).
fn sanitize_person_photo(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(filename) = trimmed.strip_prefix('/') {
        let valid_filename = !filename.is_empty()
            && filename.len() <= MAX_TMDB_PROFILE_PATH_LEN
            && !filename.starts_with('.')
            && !filename.contains("..")
            && filename
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'));
        if !valid_filename {
            return None;
        }
        return sanitize_http_url(&format!("{TMDB_PROFILE_BASE_URL}/{filename}"));
    }
    sanitize_http_url(trimmed)
}

fn extract_prefixed_id(id: &str, out: &mut BTreeMap<String, String>) {
    for prefix in ["tmdb", "tvdb", "kitsu", "mal"] {
        if let Some(rest) = id
            .strip_prefix(prefix)
            .and_then(|s| s.strip_prefix(':'))
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            out.insert(prefix.to_owned(), rest.to_owned());
        }
    }
}

/// Checks whether `id` looks like a canonical IMDb title ID (`tt` followed by >= 6 digits).
pub fn is_imdb_id(id: &str) -> bool {
    id.strip_prefix("tt")
        .is_some_and(|digits| digits.len() >= 6 && digits.bytes().all(|b| b.is_ascii_digit()))
}

// ---------- Stream Classification ----------

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RawStream {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    info_hash: Option<String>,
    #[serde(default)]
    file_idx: Option<Value>,
    #[serde(default)]
    sources: Vec<Value>,
    #[serde(default)]
    yt_id: Option<String>,
    #[serde(default)]
    external_url: Option<String>,
    #[serde(default)]
    nzb_url: Option<String>,
    #[serde(default)]
    rar_urls: Vec<Value>,
    #[serde(default)]
    zip_urls: Vec<Value>,
    #[serde(default, rename = "7zipUrls")]
    seven_zip_urls: Vec<Value>,
    #[serde(default)]
    tar_urls: Vec<Value>,
    #[serde(default)]
    tgz_urls: Vec<Value>,
    #[serde(default)]
    behavior_hints: Option<RawStreamBehaviorHints>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RawStreamBehaviorHints {
    #[serde(default)]
    not_web_ready: Option<bool>,
    #[serde(default)]
    binge_group: Option<String>,
    #[serde(default)]
    proxy_headers: Option<RawProxyHeaders>,
    #[serde(default)]
    video_hash: Option<String>,
    #[serde(default)]
    video_size: Option<Value>,
    #[serde(default)]
    filename: Option<String>,
    #[serde(default)]
    country_whitelist: Vec<Value>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RawProxyHeaders {
    #[serde(default)]
    request: BTreeMap<String, Value>,
    #[serde(default)]
    response: BTreeMap<String, Value>,
}

fn map_stream(raw: RawStream) -> StremioStream {
    let name = keep_non_blank(raw.name);
    // Preserve `description ?? title` verbatim without mutating internal formatting.
    let title = keep_non_blank(raw.description).or_else(|| keep_non_blank(raw.title));

    let hints = raw.behavior_hints.unwrap_or_default();
    let not_web_ready = hints.not_web_ready.unwrap_or(false);
    let binge_group = clean_string(hints.binge_group);
    let (headers, response_headers) = match hints.proxy_headers {
        Some(proxy) => (
            clean_header_map(proxy.request),
            clean_header_map(proxy.response),
        ),
        None => (None, None),
    };
    let video_hash = clean_string(hints.video_hash);
    let video_size = hints
        .video_size
        .as_ref()
        .and_then(value_to_u64)
        .filter(|&size| size > 0);
    let filename = clean_string(hints.filename);
    let country_whitelist = dedup_strings(
        hints
            .country_whitelist
            .into_iter()
            .filter_map(value_to_trimmed_string)
            .map(|c| c.to_ascii_lowercase()),
    );
    let sources = dedup_strings(raw.sources.into_iter().filter_map(value_to_trimmed_string));
    let file_idx = raw
        .file_idx
        .as_ref()
        .and_then(value_to_u64)
        .and_then(|n| u32::try_from(n).ok());

    let (quality, size_label, seeders) =
        parse_stream_hints(name.as_deref(), title.as_deref(), filename.as_deref());

    let mut stream = StremioStream {
        kind: StremioStreamKind::Unsupported,
        unsupported_reason: None,
        name,
        title,
        url: None,
        info_hash: None,
        file_idx: None,
        sources: Vec::new(),
        yt_id: None,
        external_url: None,
        not_web_ready,
        binge_group,
        headers,
        response_headers,
        video_hash,
        video_size,
        filename,
        country_whitelist,
        quality,
        size_label,
        seeders,
    };

    if let Some(raw_url) = clean_string(raw.url) {
        if let Some(safe) = sanitize_stream_url(&raw_url) {
            stream.kind = StremioStreamKind::Url;
            stream.url = Some(safe);
            return stream;
        }
        stream.unsupported_reason = Some(StremioUnsupportedReason::Empty);
        return stream;
    }

    if let Some(raw_hash) = clean_string(raw.info_hash) {
        if let Some(hex_hash) = normalize_info_hash(&raw_hash) {
            stream.kind = StremioStreamKind::Torrent;
            stream.info_hash = Some(hex_hash);
            stream.file_idx = file_idx;
            stream.sources = sources;
            return stream;
        }
        stream.unsupported_reason = Some(StremioUnsupportedReason::Empty);
        return stream;
    }

    if let Some(yt) = clean_string(raw.yt_id)
        && is_valid_youtube_id(&yt)
    {
        stream.kind = StremioStreamKind::Youtube;
        stream.yt_id = Some(yt);
        return stream;
    }

    if let Some(ext) = clean_string(raw.external_url)
        && let Some(safe) = sanitize_http_url(&ext)
    {
        stream.kind = StremioStreamKind::External;
        stream.external_url = Some(safe);
        return stream;
    }

    if clean_string(raw.nzb_url).is_some() {
        stream.kind = StremioStreamKind::Unsupported;
        stream.unsupported_reason = Some(StremioUnsupportedReason::Nzb);
        return stream;
    }

    let has_archive = !raw.rar_urls.is_empty()
        || !raw.zip_urls.is_empty()
        || !raw.seven_zip_urls.is_empty()
        || !raw.tar_urls.is_empty()
        || !raw.tgz_urls.is_empty();
    if has_archive {
        stream.kind = StremioStreamKind::Unsupported;
        stream.unsupported_reason = Some(StremioUnsupportedReason::Archive);
        return stream;
    }

    stream.kind = StremioStreamKind::Unsupported;
    stream.unsupported_reason = Some(StremioUnsupportedReason::Empty);
    stream
}

/// Normalizes a BitTorrent info-hash to 40 lowercase hex characters (accepting either 40-char hex
/// or 32-char RFC 4648 base32).
fn normalize_info_hash(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.len() == 40 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Some(trimmed.to_ascii_lowercase());
    }
    if trimmed.len() == 32 {
        return decode_base32_info_hash(trimmed);
    }
    None
}

fn decode_base32_info_hash(input: &str) -> Option<String> {
    let mut bytes = [0u8; 20];
    let mut acc: u32 = 0;
    let mut bits: u32 = 0;
    let mut idx = 0usize;
    for b in input.bytes() {
        let val = match b {
            b'A'..=b'Z' => (b - b'A') as u32,
            b'a'..=b'z' => (b - b'a') as u32,
            b'2'..=b'7' => (b - b'2' + 26) as u32,
            _ => return None,
        };
        acc = (acc << 5) | val;
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            if idx >= bytes.len() {
                return None;
            }
            bytes[idx] = ((acc >> bits) & 0xFF) as u8;
            idx += 1;
        }
    }
    (idx == 20 && bits == 0).then(|| hex::encode(bytes))
}

fn is_valid_youtube_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 32
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Drops malformed header names (empty, whitespace, `:`) and values with CRLF injection.
fn clean_header_map(raw: BTreeMap<String, Value>) -> Option<BTreeMap<String, String>> {
    let cleaned: BTreeMap<String, String> = raw
        .into_iter()
        .filter_map(|(k, v)| {
            let val = value_to_scalar_string(v)?;
            let k = k.trim().to_owned();
            let v = val.trim().to_owned();
            let ok = !k.is_empty()
                && !k.contains(char::is_whitespace)
                && !k.contains(':')
                && !v.contains(['\r', '\n']);
            ok.then_some((k, v))
        })
        .collect();
    (!cleaned.is_empty()).then_some(cleaned)
}

/// Extracts non-mutating display hints (`quality`, `size_label`, `seeders`) from stream metadata.
fn parse_stream_hints(
    name: Option<&str>,
    title: Option<&str>,
    filename: Option<&str>,
) -> (Option<String>, Option<String>, Option<u32>) {
    let mut combined = String::new();
    for part in [name, title, filename].into_iter().flatten() {
        if !combined.is_empty() {
            combined.push(' ');
        }
        combined.push_str(part);
    }
    if combined.is_empty() {
        return (None, None, None);
    }
    (
        extract_quality_hint(&combined),
        extract_size_hint(&combined),
        extract_seeders_hint(&combined),
    )
}

fn extract_quality_hint(text: &str) -> Option<String> {
    let lower = text.to_ascii_lowercase();
    for (needle, canonical) in [
        ("2160p", "2160p"),
        ("4k", "4K"),
        ("uhd", "4K"),
        ("1440p", "1440p"),
        ("1080p", "1080p"),
        ("1080i", "1080p"),
        ("720p", "720p"),
        ("480p", "480p"),
        ("360p", "360p"),
    ] {
        if has_word_token(&lower, needle) {
            return Some(canonical.to_owned());
        }
    }
    None
}

fn has_word_token(haystack: &str, needle: &str) -> bool {
    let bytes = haystack.as_bytes();
    let nlen = needle.len();
    let mut start = 0;
    while let Some(rel) = haystack[start..].find(needle) {
        let pos = start + rel;
        let before_ok = pos == 0 || !bytes[pos - 1].is_ascii_alphanumeric();
        let after_pos = pos + nlen;
        let after_ok = after_pos >= bytes.len() || !bytes[after_pos].is_ascii_alphanumeric();
        if before_ok && after_ok {
            return true;
        }
        start = pos + 1;
    }
    false
}

fn extract_size_hint(text: &str) -> Option<String> {
    let tokens: Vec<&str> = text
        .split(|c: char| c.is_whitespace() || matches!(c, '|' | '[' | ']' | '(' | ')' | ','))
        .filter(|s| !s.is_empty())
        .collect();
    for i in 0..tokens.len() {
        let tok = tokens[i];
        // Compact form like `12.4GB` or `850MB`
        if let Some(parsed) = parse_size_unit_attached(tok) {
            return Some(parsed);
        }
        // Split form like `12.4 GB` or `850 MiB`
        if i + 1 < tokens.len()
            && is_positive_decimal(tok)
            && let Some(unit) = normalize_size_unit(tokens[i + 1])
        {
            return Some(format!("{tok} {unit}"));
        }
    }
    None
}

fn parse_size_unit_attached(token: &str) -> Option<String> {
    let idx = token.find(|c: char| c.is_ascii_alphabetic())?;
    let (num, unit_raw) = token.split_at(idx);
    if !is_positive_decimal(num) {
        return None;
    }
    let unit = normalize_size_unit(unit_raw)?;
    Some(format!("{num} {unit}"))
}

fn is_positive_decimal(s: &str) -> bool {
    !s.is_empty()
        && s.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        && s.parse::<f64>().is_ok_and(|n| n.is_finite() && n > 0.0)
}

fn normalize_size_unit(raw: &str) -> Option<&'static str> {
    match raw.to_ascii_uppercase().as_str() {
        "TB" | "TIB" => Some("TB"),
        "GB" | "GIB" => Some("GB"),
        "MB" | "MIB" => Some("MB"),
        "KB" | "KIB" => Some("KB"),
        _ => None,
    }
}

fn extract_seeders_hint(text: &str) -> Option<u32> {
    // Emoji markers used by Torrentio/Comet/MediaFusion: `👤 142` or `🌱 50`
    for marker in ['👤', '🌱'] {
        if let Some(idx) = text.find(marker) {
            let after = &text[idx + marker.len_utf8()..];
            if let Some(n) = leading_u32(after) {
                return Some(n);
            }
        }
    }
    // Text markers like `Seeds: 42` or `S: 42`
    let lower = text.to_ascii_lowercase();
    for prefix in ["seeders:", "seeds:", "s:"] {
        if let Some(idx) = lower.find(prefix) {
            let before_ok = idx == 0 || !lower.as_bytes()[idx - 1].is_ascii_alphanumeric();
            if before_ok && let Some(n) = leading_u32(&text[idx + prefix.len()..]) {
                return Some(n);
            }
        }
    }
    None
}

fn leading_u32(s: &str) -> Option<u32> {
    let trimmed = s.trim_start();
    let digits: String = trimmed.chars().take_while(|c| c.is_ascii_digit()).collect();
    (!digits.is_empty()).then(|| digits.parse().ok()).flatten()
}

// ---------- Subtitle Format Inference ----------

fn subtitle_format_of_url(url: &str) -> StremioSubtitleFormat {
    let path = url.split(['?', '#']).next().unwrap_or_default();
    let Some(after_host) = path
        .split_once("://")
        .and_then(|(_, rest)| rest.split_once('/'))
        .map(|(_, p)| p)
    else {
        return StremioSubtitleFormat::Auto;
    };
    let Some((before, ext)) = after_host.rsplit_once('.') else {
        return StremioSubtitleFormat::Auto;
    };
    if ext.contains('/') || before.is_empty() || before.ends_with('/') {
        return StremioSubtitleFormat::Auto;
    }
    match ext.to_ascii_lowercase().as_str() {
        "srt" => StremioSubtitleFormat::Srt,
        "ass" => StremioSubtitleFormat::Ass,
        "ssa" => StremioSubtitleFormat::Ssa,
        "vtt" => StremioSubtitleFormat::Vtt,
        "sup" => StremioSubtitleFormat::Sup,
        "sub" => StremioSubtitleFormat::Sub,
        "idx" => StremioSubtitleFormat::Idx,
        "smi" | "sami" => StremioSubtitleFormat::Smi,
        "ttml" | "dfxp" => StremioSubtitleFormat::Ttml,
        "lrc" => StremioSubtitleFormat::Lrc,
        _ => StremioSubtitleFormat::Auto,
    }
}

// ---------- Generic JSON Extraction Helpers ----------

fn clean_string(value: Option<String>) -> Option<String> {
    value.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

fn keep_non_blank(value: Option<String>) -> Option<String> {
    value.filter(|s| !s.trim().is_empty())
}

fn value_to_trimmed_string(value: Value) -> Option<String> {
    match value {
        Value::String(s) => clean_string(Some(s)),
        _ => None,
    }
}

fn value_to_scalar_string(value: Value) -> Option<String> {
    match value {
        Value::String(s) => clean_string(Some(s)),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn value_to_config_default(value: Value) -> Option<String> {
    match value {
        Value::String(s) => Some(s),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn value_to_u64(value: &Value) -> Option<u64> {
    match value {
        Value::Number(n) => n.as_u64().or_else(|| {
            n.as_f64()
                .filter(|f| f.is_finite() && *f >= 0.0)
                .map(|f| f as u64)
        }),
        Value::String(s) => s.trim().parse::<u64>().ok(),
        _ => None,
    }
}

fn parse_rating(value: &Value) -> Option<f64> {
    let n = match value {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }?;
    (n.is_finite() && n > 0.0 && n <= 10.0).then_some(n)
}

fn collect_string_field(val: Option<Value>) -> Option<Vec<String>> {
    let list = match val? {
        Value::Array(items) => dedup_strings(items.into_iter().filter_map(value_to_trimmed_string)),
        Value::String(s) => clean_string(Some(s)).into_iter().collect(),
        _ => Vec::new(),
    };
    (!list.is_empty()).then_some(list)
}

fn collect_comma_or_array(val: Option<Value>) -> Vec<String> {
    match val {
        Some(Value::Array(items)) => {
            dedup_strings(items.into_iter().filter_map(value_to_trimmed_string))
        }
        Some(Value::String(s)) => dedup_strings(
            s.split(',')
                .map(str::trim)
                .filter(|part| !part.is_empty())
                .map(str::to_owned),
        ),
        _ => Vec::new(),
    }
}

fn dedup_strings(iter: impl Iterator<Item = String>) -> Vec<String> {
    let mut out = Vec::new();
    for item in iter {
        if !out.contains(&item) {
            out.push(item);
        }
    }
    out
}

fn push_unique(list: &mut Vec<String>, item: &str) {
    if !list
        .iter()
        .any(|existing| existing.eq_ignore_ascii_case(item))
    {
        list.push(item.to_owned());
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn parses_manifest_with_string_and_object_resources_legacy_extra_and_config() {
        let raw = json!({
            "id": "org.example.addon",
            "version": "1.2.3",
            "name": "Example Addon",
            "description": "Test addon",
            "logo": "https://example.com/logo.png",
            "background": "javascript:alert(1)",
            "types": ["movie", "series"],
            "idPrefixes": ["tt"],
            "resources": [
                "catalog",
                { "name": "stream", "types": ["movie", "anime"], "idPrefixes": ["tt", "kitsu:"] },
                { "name": "meta" }
            ],
            "catalogs": [
                {
                    "type": "movie",
                    "id": "top",
                    "name": "Popular",
                    "extraSupported": ["search", "skip"],
                    "extraRequired": ["search"],
                    "genres": ["Action", "Drama"]
                },
                {
                    "type": "series",
                    "id": "modern",
                    "extra": [
                        { "name": "genre", "isRequired": false, "options": ["Sci-Fi"], "optionsLimit": 2 }
                    ]
                }
            ],
            "behaviorHints": {
                "adult": false,
                "p2p": true,
                "configurable": true,
                "configurationRequired": false
            },
            "config": [
                { "key": "apiKey", "type": "password", "title": "API Key", "required": true },
                { "key": "quality", "type": "select", "options": ["1080p", "4K"], "default": "1080p" },
                { "key": "hd", "type": "checkbox", "default": true }
            ]
        });

        let m = parse_manifest(&serde_json::to_vec(&raw).unwrap()).unwrap();
        assert_eq!(m.id, "org.example.addon");
        assert_eq!(m.logo.as_deref(), Some("https://example.com/logo.png"));
        assert_eq!(m.background, None); // unsafe scheme stripped
        assert!(m.behavior_hints.p2p && m.behavior_hints.configurable && !m.behavior_hints.adult);
        assert!(m.is_configurable());

        // String resource inherits manifest types + leaves idPrefixes as None (inherits manifest).
        assert_eq!(m.resources[0].name, "catalog");
        assert_eq!(m.resources[0].types, ["movie", "series"]);
        assert_eq!(m.resources[0].id_prefixes, None);

        // Object resource preserves its own types & idPrefixes.
        assert_eq!(m.resources[1].name, "stream");
        assert_eq!(m.resources[1].types, ["movie", "anime"]);
        assert_eq!(
            m.resources[1].id_prefixes.as_deref(),
            Some(&["tt".to_owned(), "kitsu:".to_owned()][..])
        );

        // Routing matrix checks:
        assert!(m.handles("stream", "movie", "tt0133093"));
        assert!(m.handles("stream", "anime", "kitsu:123"));
        assert!(!m.handles("stream", "series", "tt0903747")); // stream doesn't list series
        assert!(!m.handles("stream", "movie", "tmdb:550")); // prefix mismatch
        assert!(m.handles("meta", "series", "tt0903747")); // inherits manifest types + tt prefix
        assert!(!m.handles("meta", "series", "kitsu:1")); // inherits manifest tt prefix

        // Legacy extraSupported / extraRequired / genres merged cleanly.
        let top_extra = &m.catalogs[0].extra;
        assert!(
            top_extra
                .iter()
                .any(|e| e.name == "genre" && e.options == ["Action", "Drama"])
        );
        assert!(
            top_extra
                .iter()
                .any(|e| e.name == "search" && e.is_required)
        );
        assert!(top_extra.iter().any(|e| e.name == "skip" && !e.is_required));

        // Modern extra preserved with optionsLimit.
        assert_eq!(m.catalogs[1].extra[0].options_limit, Some(2));

        // Config fields normalized.
        assert_eq!(m.config.len(), 3);
        assert_eq!(m.config[0].field_type, StremioConfigKind::Password);
        assert!(m.config[0].required);
        assert_eq!(m.config[2].default.as_deref(), Some("true"));
    }

    #[test]
    fn rejects_malformed_manifests() {
        for bad in [
            json!("not an object"),
            json!({ "version": "1.0.0", "name": "No ID", "resources": ["stream"] }),
            json!({ "id": " ", "version": "1.0.0", "name": "Blank ID", "resources": ["stream"] }),
            json!({ "id": "a", "name": "No Version", "resources": ["stream"] }),
            json!({ "id": "a", "version": "1.0.0", "resources": ["stream"] }),
            json!({ "id": "a", "version": "1.0.0", "name": "Bad Res", "resources": "stream" }),
            json!({ "id": "a", "version": "1.0.0", "name": "Empty" }),
        ] {
            assert!(
                parse_manifest(&serde_json::to_vec(&bad).unwrap()).is_err(),
                "expected error for {bad}"
            );
        }

        // Unconfigured addon with configurationRequired=true is accepted even with empty resources.
        let unconfigured = json!({
            "id": "org.debrid.addon",
            "version": "0.1.0",
            "name": "Debrid",
            "resources": [],
            "types": [],
            "catalogs": [],
            "behaviorHints": { "configurable": true, "configurationRequired": true }
        });
        assert!(parse_manifest(&serde_json::to_vec(&unconfigured).unwrap()).is_ok());
    }

    #[test]
    fn classifies_all_stream_variants_and_preserves_original_text() {
        let payload = json!({
            "streams": [
                {
                    "name": "RD+ 4K",
                    "description": "The.Matrix.1999.2160p.REMUX\n💾 62.5 GB 👤 142",
                    "title": "fallback title",
                    "url": "https://cdn.example/video.mkv",
                    "behaviorHints": {
                        "notWebReady": true,
                        "bingeGroup": "torrentio-4k",
                        "videoHash": "8e245d9679d31e12",
                        "videoSize": 67108864000u64,
                        "filename": "The.Matrix.1999.2160p.mkv",
                        "countryWhitelist": ["US", "gb"],
                        "proxyHeaders": {
                            "request": { "Referer": "https://site.example/", "Bad\r\nHeader": "x", "X-Ok": "a\nb" },
                            "response": { "Content-Type": "video/x-matroska" }
                        }
                    }
                },
                {
                    "name": "Torrentio\n1080p",
                    "title": "Movie.1080p.WEB-DL 4.2GB S: 88",
                    "infoHash": "ABCDEF0123456789ABCDEF0123456789ABCDEF01",
                    "fileIdx": 2,
                    "sources": ["tracker:udp://tracker.opentrackr.org:1337/announce", "dht:abc"]
                },
                {
                    "name": "Trailer",
                    "ytId": "vKQi3bBA1y8"
                },
                {
                    "name": "Netflix",
                    "externalUrl": "https://www.netflix.com/title/20557937"
                },
                {
                    "name": "Usenet",
                    "nzbUrl": "https://nzb.example/file.nzb"
                },
                {
                    "name": "RAR Release",
                    "rarUrls": [{ "url": "https://files.example/part1.rar" }]
                },
                {
                    "name": "ZIP Release",
                    "zipUrls": [{ "url": "https://files.example/movie.zip" }]
                },
                {
                    "name": "Empty"
                },
                {
                    "name": "Unsafe JS",
                    "url": "javascript:alert(1)"
                }
            ]
        });

        let streams = parse_streams(&serde_json::to_vec(&payload).unwrap()).unwrap();
        assert_eq!(streams.len(), 9);

        // 0: Direct URL stream
        assert_eq!(streams[0].kind, StremioStreamKind::Url);
        assert_eq!(
            streams[0].url.as_deref(),
            Some("https://cdn.example/video.mkv")
        );
        assert_eq!(streams[0].name.as_deref(), Some("RD+ 4K"));
        assert_eq!(
            streams[0].title.as_deref(),
            Some("The.Matrix.1999.2160p.REMUX\n💾 62.5 GB 👤 142")
        );
        assert!(streams[0].not_web_ready);
        assert_eq!(streams[0].binge_group.as_deref(), Some("torrentio-4k"));
        assert_eq!(streams[0].video_hash.as_deref(), Some("8e245d9679d31e12"));
        assert_eq!(streams[0].video_size, Some(67108864000));
        assert_eq!(
            streams[0].filename.as_deref(),
            Some("The.Matrix.1999.2160p.mkv")
        );
        assert_eq!(streams[0].country_whitelist, ["us", "gb"]);
        assert_eq!(
            streams[0].headers,
            Some(BTreeMap::from([(
                "Referer".to_owned(),
                "https://site.example/".to_owned()
            )]))
        );
        assert_eq!(
            streams[0].response_headers,
            Some(BTreeMap::from([(
                "Content-Type".to_owned(),
                "video/x-matroska".to_owned()
            )]))
        );
        assert_eq!(streams[0].quality.as_deref(), Some("2160p"));
        assert_eq!(streams[0].size_label.as_deref(), Some("62.5 GB"));
        assert_eq!(streams[0].seeders, Some(142));

        // 1: Torrent stream (lowercased 40-char infoHash)
        assert_eq!(streams[1].kind, StremioStreamKind::Torrent);
        assert_eq!(
            streams[1].info_hash.as_deref(),
            Some("abcdef0123456789abcdef0123456789abcdef01")
        );
        assert_eq!(streams[1].file_idx, Some(2));
        assert_eq!(streams[1].sources.len(), 2);
        assert_eq!(streams[1].quality.as_deref(), Some("1080p"));
        assert_eq!(streams[1].size_label.as_deref(), Some("4.2 GB"));
        assert_eq!(streams[1].seeders, Some(88));

        // 2: YouTube
        assert_eq!(streams[2].kind, StremioStreamKind::Youtube);
        assert_eq!(streams[2].yt_id.as_deref(), Some("vKQi3bBA1y8"));

        // 3: External
        assert_eq!(streams[3].kind, StremioStreamKind::External);
        assert_eq!(
            streams[3].external_url.as_deref(),
            Some("https://www.netflix.com/title/20557937")
        );

        // 4: NZB -> Unsupported(Nzb)
        assert_eq!(streams[4].kind, StremioStreamKind::Unsupported);
        assert_eq!(
            streams[4].unsupported_reason,
            Some(StremioUnsupportedReason::Nzb)
        );

        // 5 & 6: RAR / ZIP -> Unsupported(Archive)
        assert_eq!(streams[5].kind, StremioStreamKind::Unsupported);
        assert_eq!(
            streams[5].unsupported_reason,
            Some(StremioUnsupportedReason::Archive)
        );
        assert_eq!(streams[6].kind, StremioStreamKind::Unsupported);
        assert_eq!(
            streams[6].unsupported_reason,
            Some(StremioUnsupportedReason::Archive)
        );

        // 7 & 8: Empty / unsafe scheme -> Unsupported(Empty)
        assert_eq!(streams[7].kind, StremioStreamKind::Unsupported);
        assert_eq!(
            streams[7].unsupported_reason,
            Some(StremioUnsupportedReason::Empty)
        );
        assert_eq!(streams[8].kind, StremioStreamKind::Unsupported);
        assert_eq!(
            streams[8].unsupported_reason,
            Some(StremioUnsupportedReason::Empty)
        );
    }

    #[test]
    fn maps_meta_detail_with_seasons_ids_links_and_videos() {
        let payload = json!({
            "cacheMaxAge": 3600,
            "meta": {
                "id": "tt0903747",
                "type": "series",
                "name": "Breaking Bad",
                "poster": "https://img.example/bb.jpg",
                "background": "https://img.example/bb-bg.jpg",
                "releaseInfo": "2008-2013",
                "imdbRating": "9.5",
                "runtime": "49 min",
                "country": "United States",
                "genres": ["Crime"],
                "links": [
                    { "name": "Drama", "category": "Genres", "url": "stremio:///discover" },
                    { "name": "Bryan Cranston", "category": "Cast" },
                    { "name": "Vince Gilligan", "category": "Directors" }
                ],
                "behaviorHints": { "defaultVideoId": "tt0903747:1:1" },
                "videos": [
                    { "id": "tt0903747:0:1", "title": "Special", "season": 0, "episode": 1 },
                    { "id": "tt0903747:1:1", "title": "Pilot", "season": 1, "episode": 1, "released": "2008-01-20T00:00:00.000Z" },
                    { "id": "tt0903747:1:2", "title": "Cat's in the Bag...", "season": 1, "episode": 2, "released": "2008-01-27T00:00:00.000Z" },
                    { "id": "tt0903747:2:1", "name": "Seven Thirty-Seven", "season": 2, "number": 1, "released": "2009-03-08T00:00:00.000Z" }
                ],
                "trailers": [{ "source": "HhesaQXLuRY", "type": "Trailer" }]
            }
        });

        let meta = parse_meta_detail(&serde_json::to_vec(&payload).unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(meta.cache_max_age, Some(3600));
        assert_eq!(meta.default_video_id.as_deref(), Some("tt0903747:1:1"));
        assert_eq!(meta.detail.media.id, "series/tt0903747");
        assert_eq!(meta.detail.media.kind, MediaKind::Tv);
        assert_eq!(meta.detail.media.year.as_deref(), Some("2008"));
        assert_eq!(meta.detail.media.rating, Some(9.5));
        assert_eq!(meta.detail.genres, ["Crime", "Drama"]);
        assert_eq!(meta.detail.cast[0].name, "Bryan Cranston");
        assert_eq!(meta.detail.directors[0].name, "Vince Gilligan");
        assert_eq!(
            meta.detail.ids.get("imdb").map(String::as_str),
            Some("tt0903747")
        );
        assert_eq!(
            meta.detail.ids.get("stremio").map(String::as_str),
            Some("tt0903747")
        );
        // Season 0 specials excluded from Season[] while all 4 videos remain in `videos`.
        assert_eq!(meta.videos.len(), 4);
        assert_eq!(meta.detail.seasons.len(), 2);
        assert_eq!(meta.detail.seasons[0].number, 1);
        assert_eq!(meta.detail.seasons[0].episode_count, Some(2));
        assert_eq!(meta.detail.seasons[0].year.as_deref(), Some("2008"));
        assert_eq!(meta.detail.seasons[1].number, 2);
        assert_eq!(meta.detail.seasons[1].episode_count, Some(1));
        assert_eq!(meta.detail.seasons[1].year.as_deref(), Some("2009"));
    }

    #[test]
    fn parses_subtitles_with_auto_fallback_and_dedup() {
        let payload = json!({
            "subtitles": [
                { "id": "1", "url": "https://subs.example/dl/12345", "lang": "eng" },
                { "id": "2", "url": "https://subs.example/dl/12345", "lang": "eng" },
                { "id": "3", "url": "https://subs.example/movie.chs.ass?sig=1", "lang": "zho" },
                { "id": "4", "url": "file:///etc/passwd", "lang": "eng" }
            ]
        });
        let subs = parse_subtitles(&serde_json::to_vec(&payload).unwrap()).unwrap();
        assert_eq!(subs.len(), 2);
        assert_eq!(subs[0].format, StremioSubtitleFormat::Auto);
        assert_eq!(subs[1].format, StremioSubtitleFormat::Ass);

        // Enforces MAX_STREMIO_SUBTITLES cap (200).
        let many: Vec<_> = (0..(MAX_STREMIO_SUBTITLES + 25))
            .map(|i| json!({ "id": i, "url": format!("https://subs.example/{i}.srt"), "lang": "eng" }))
            .collect();
        let capped =
            parse_subtitles(&serde_json::to_vec(&json!({ "subtitles": many })).unwrap()).unwrap();
        assert_eq!(capped.len(), MAX_STREMIO_SUBTITLES);
    }

    #[test]
    fn normalizes_base32_infohash_direct_protocols_archives_and_open_prefixes() {
        let payload = json!({
            "streams": [
                { "name": "Base32", "infoHash": "MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U" },
                { "name": "RTSP", "url": "rtsp://cam.example/live" },
                { "name": "RTMP", "url": "rtmp://tv.example/channel1" },
                { "name": "7z", "7zipUrls": [{ "url": "https://a.example/x.7z" }] },
                { "name": "Tar", "tarUrls": [{ "url": "https://a.example/x.tar" }] },
                { "name": "BadExt", "externalUrl": "javascript:alert(1)" }
            ]
        });
        let streams = parse_streams(&serde_json::to_vec(&payload).unwrap()).unwrap();
        assert_eq!(streams[0].kind, StremioStreamKind::Torrent);
        assert_eq!(
            streams[0].info_hash.as_deref(),
            Some("6162636465666768696a6b6c6d6e6f7071727374")
        );
        assert_eq!(streams[1].kind, StremioStreamKind::Url);
        assert_eq!(streams[2].kind, StremioStreamKind::Url);
        assert_eq!(streams[3].kind, StremioStreamKind::Unsupported);
        assert_eq!(
            streams[3].unsupported_reason,
            Some(StremioUnsupportedReason::Archive)
        );
        assert_eq!(streams[4].kind, StremioStreamKind::Unsupported);
        assert_eq!(
            streams[4].unsupported_reason,
            Some(StremioUnsupportedReason::Archive)
        );
        assert_eq!(streams[5].kind, StremioStreamKind::Unsupported);
        assert_eq!(
            streams[5].unsupported_reason,
            Some(StremioUnsupportedReason::Empty)
        );

        // Open manifest (no idPrefixes) matches arbitrary IDs.
        let open = parse_manifest(
            &serde_json::to_vec(&json!({
                "id": "org.open",
                "version": "1.0.0",
                "name": "Open",
                "types": ["movie"],
                "resources": ["stream"]
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(open.handles("stream", "movie", "custom:999"));
        assert!(!open.handles("stream", "series", "custom:999"));
    }

    #[test]
    fn maps_cinemeta_people_without_photos_seamlessly() {
        let payload = json!({
            "meta": {
                "id": "tt0133093",
                "type": "movie",
                "name": "The Matrix",
                "director": ["Lana Wachowski", "Lilly Wachowski"],
                "cast": ["Keanu Reeves", "Laurence Fishburne"],
                "links": [
                    { "name": "Lana Wachowski", "category": "Directors" },
                    { "name": "Keanu Reeves", "category": "Cast" },
                    { "name": "Carrie-Anne Moss", "category": "Cast" }
                ]
            }
        });

        let meta = parse_meta_detail(&serde_json::to_vec(&payload).unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(
            meta.detail.directors,
            [
                Person {
                    name: "Lana Wachowski".into(),
                    role: None,
                    avatar: None,
                },
                Person {
                    name: "Lilly Wachowski".into(),
                    role: None,
                    avatar: None,
                },
            ]
        );
        assert_eq!(
            meta.detail.cast,
            [
                Person {
                    name: "Keanu Reeves".into(),
                    role: None,
                    avatar: None,
                },
                Person {
                    name: "Laurence Fishburne".into(),
                    role: None,
                    avatar: None,
                },
                Person {
                    name: "Carrie-Anne Moss".into(),
                    role: None,
                    avatar: None,
                },
            ]
        );
    }

    #[test]
    fn maps_tmdb_addon_credits_cast_and_crew_with_photos_and_deduplicates() {
        let payload = json!({
            "meta": {
                "id": "tmdb:603",
                "type": "movie",
                "name": "The Matrix",
                "director": ["Lana Wachowski", "Lilly Wachowski"],
                "cast": ["keanu reeves", "Laurence Fishburne"],
                "links": [
                    { "name": "Lana Wachowski", "category": "Directors" },
                    { "name": "Keanu Reeves", "category": "Cast" },
                    { "name": "Hugo Weaving", "category": "Cast" }
                ],
                "credits_crew": [
                    {
                        "name": "Joel Silver",
                        "department": "Production",
                        "image": "https://cdn.example/joel.jpg"
                    },
                    {
                        "name": "Lana Wachowski",
                        "job": "Writer",
                        "profile_path": "/lana_123.jpg"
                    },
                    {
                        "name": "Lana Wachowski",
                        "job": "Director",
                        "profile_path": null
                    }
                ],
                "credits_cast": [
                    {
                        "name": "Keanu Reeves",
                        "character": "Neo",
                        "profile_path": "/keanu_profile-1.jpg"
                    },
                    {
                        "name": "Carrie-Anne Moss",
                        "character": "Trinity",
                        "photo": "https://cdn.example/people/trinity.png?w=185"
                    }
                ]
            }
        });

        let meta = parse_meta_detail(&serde_json::to_vec(&payload).unwrap())
            .unwrap()
            .unwrap();

        // Directors ordered first (explicit Director role preserved + photo enriched from duplicate
        // Writer entry), followed by fallback plain director, then non-director credits_crew.
        assert_eq!(
            meta.detail.directors,
            [
                Person {
                    name: "Lana Wachowski".into(),
                    role: Some("Director".into()),
                    avatar: Some("https://image.tmdb.org/t/p/w185/lana_123.jpg".into()),
                },
                Person {
                    name: "Lilly Wachowski".into(),
                    role: None,
                    avatar: None,
                },
                Person {
                    name: "Joel Silver".into(),
                    role: Some("Production".into()),
                    avatar: Some("https://cdn.example/joel.jpg".into()),
                },
            ]
        );

        // Rich credits_cast entries preferred, deduplicated case-insensitively against cast & links,
        // with remaining fallback names appended cleanly.
        assert_eq!(
            meta.detail.cast,
            [
                Person {
                    name: "Keanu Reeves".into(),
                    role: Some("Neo".into()),
                    avatar: Some("https://image.tmdb.org/t/p/w185/keanu_profile-1.jpg".into()),
                },
                Person {
                    name: "Carrie-Anne Moss".into(),
                    role: Some("Trinity".into()),
                    avatar: Some("https://cdn.example/people/trinity.png?w=185".into()),
                },
                Person {
                    name: "Laurence Fishburne".into(),
                    role: None,
                    avatar: None,
                },
                Person {
                    name: "Hugo Weaving".into(),
                    role: None,
                    avatar: None,
                },
            ]
        );
    }

    #[test]
    fn rejects_invalid_and_unsafe_credit_photo_urls_and_handles_null_credits() {
        let payload = json!({
            "meta": {
                "id": "tt0133093",
                "type": "movie",
                "name": "The Matrix",
                "creditsCast": [
                    { "name": "JS Scheme", "character": "A", "profile_path": "javascript:alert(1)" },
                    { "name": "File Scheme", "character": "B", "photo": "file:///etc/passwd" },
                    { "name": "Data URI", "character": "C", "image": "data:image/png;base64,AAAA" },
                    { "name": "Proto Relative", "character": "D", "profile_path": "//evil.example/a.jpg" },
                    { "name": "Traversal", "character": "E", "profile_path": "/../secret.jpg" },
                    { "name": "Nested Path", "character": "F", "profile_path": "/a/b.jpg" },
                    { "name": "Query Injection", "character": "G", "profile_path": "/ok.jpg?token=1" },
                    { "name": "Userinfo URL", "character": "H", "photo": "https://user:pass@cdn.example/x.jpg" },
                    { "name": "Bare Relative", "character": "I", "profile_path": "no_leading_slash.jpg" },
                    {
                        "name": "Fallback Valid",
                        "character": "J",
                        "profilePath": "javascript:bad()",
                        "photo": "https://image.tmdb.org/t/p/w185/fallback.jpg"
                    }
                ],
                "creditsCrew": null
            }
        });

        let meta = parse_meta_detail(&serde_json::to_vec(&payload).unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(meta.detail.cast.len(), 10);
        for person in &meta.detail.cast[..9] {
            assert_eq!(
                person.avatar, None,
                "unsafe photo must be rejected for {}",
                person.name
            );
        }
        assert_eq!(
            meta.detail.cast[9].avatar.as_deref(),
            Some("https://image.tmdb.org/t/p/w185/fallback.jpg")
        );
        assert!(meta.detail.directors.is_empty());
    }
}
