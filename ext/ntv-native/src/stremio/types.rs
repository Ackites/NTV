//! Public Stremio Protocol v3 domain and IPC types exported to TSX via `nsh_core`.
//!
//! Every struct here mirrors the exact TypeScript contract in the Stremio blueprint:
//! `JsObject` / `PropEnum` generate `.nsh/types/ntv-native.d.ts` automatically while
//! `Serialize` / `Deserialize` keep JSON representations identical for tests and caching.

use std::collections::BTreeMap;

use nsh_core::{
    element::{JsHost, JsIn, JsKind, JsOwned, JsValue, PropError, TsTypes},
    prelude::*,
};
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;

use crate::domain::{Media, MediaDetail, MediaKind};

/// Extra query parameters passed to a Stremio catalog endpoint (`search`, `genre`, `skip`, or
/// addon-defined keys). Accepts both strings and numbers from JS and stores stringified values.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct StremioExtraMap(pub BTreeMap<String, String>);

impl StremioExtraMap {
    /// Returns true when no extra parameters are present.
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Borrows the underlying key-value map.
    pub fn as_map(&self) -> &BTreeMap<String, String> {
        &self.0
    }
}

impl JsValue for StremioExtraMap {
    fn ts_type(_types: &mut TsTypes) -> String {
        "{ search?: string; genre?: string; skip?: number; [key: string]: string | number | undefined }".to_owned()
    }

    fn from_js(value: JsIn<'_>) -> Result<Self, PropError> {
        if value.kind() != JsKind::Object {
            return Err(value.expected("an object of string or number extra parameters"));
        }
        let JsonValue::Object(fields) = value.to_json()? else {
            return Err(value.expected("an object of string or number extra parameters"));
        };
        let mut out = BTreeMap::new();
        for (key, val) in fields {
            match val {
                JsonValue::Null => {}
                JsonValue::String(s) => {
                    out.insert(key, s);
                }
                JsonValue::Number(n) => {
                    out.insert(key, n.to_string());
                }
                other => return Err(PropError::expected("a string or number", &other)),
            }
        }
        Ok(Self(out))
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        let object = JsOwned::new(host, host.new_object()?);
        for (key, value) in &self.0 {
            host.set_field(object.get().raw(), key, host.new_string(value)?)?;
        }
        Ok(object)
    }
}

/// Supported native `manifest.config` field types in Stremio Protocol v3.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StremioConfigKind {
    Text,
    Number,
    Password,
    Checkbox,
    Select,
}

/// One normalized field from `manifest.config`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StremioConfigField {
    pub key: String,
    #[prop(rename = "type")]
    #[serde(rename = "type")]
    pub field_type: StremioConfigKind,
    pub default: Option<String>,
    pub title: Option<String>,
    pub options: Vec<String>,
    pub required: bool,
}

/// Normalized `manifest.behaviorHints`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StremioBehaviorHints {
    pub adult: bool,
    pub p2p: bool,
    pub configurable: bool,
    pub configuration_required: bool,
}

/// One normalized extra parameter descriptor on a Stremio catalog.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StremioExtraSpec {
    pub name: String,
    pub is_required: bool,
    pub options: Vec<String>,
    pub options_limit: Option<u32>,
}

/// Normalized resource descriptor (covers both string and object entries in `manifest.resources`).
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StremioResourceSpec {
    pub name: String,
    pub types: Vec<String>,
    /// Resource-level ID prefix filter; `None` inherits `manifest.idPrefixes`.
    pub id_prefixes: Option<Vec<String>>,
}

/// Normalized catalog or addon-catalog declaration.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StremioCatalogSpec {
    #[prop(rename = "type")]
    #[serde(rename = "type")]
    pub media_type: String,
    pub id: String,
    pub name: Option<String>,
    pub extra: Vec<StremioExtraSpec>,
}

/// Normalized Stremio Protocol v3 addon manifest.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StremioManifest {
    pub id: String,
    pub version: String,
    pub name: String,
    pub description: Option<String>,
    pub logo: Option<String>,
    pub background: Option<String>,
    pub types: Vec<String>,
    pub resources: Vec<StremioResourceSpec>,
    pub catalogs: Vec<StremioCatalogSpec>,
    pub addon_catalogs: Vec<StremioCatalogSpec>,
    pub id_prefixes: Option<Vec<String>>,
    pub behavior_hints: StremioBehaviorHints,
    pub config: Vec<StremioConfigField>,
}

impl StremioManifest {
    /// Reports whether this addon exposes a `/configure` flow (native or web).
    pub fn is_configurable(&self) -> bool {
        self.behavior_hints.configurable
            || self.behavior_hints.configuration_required
            || !self.config.is_empty()
    }

    /// Exact resource routing predicate: returns true iff a matching [`StremioResourceSpec`]
    /// supports `media_type` (falling back to top-level `manifest.types`) and `id` starts with
    /// at least one prefix in `resource.idPrefixes ?? manifest.idPrefixes` (empty/absent matches all).
    pub fn handles(&self, resource: &str, media_type: &str, id: &str) -> bool {
        self.resources.iter().any(|spec| {
            if spec.name != resource {
                return false;
            }
            let effective_types = if spec.types.is_empty() {
                self.types.as_slice()
            } else {
                spec.types.as_slice()
            };
            if !effective_types.iter().any(|t| t == media_type) {
                return false;
            }
            let effective_prefixes = spec.id_prefixes.as_deref().or(self.id_prefixes.as_deref());
            match effective_prefixes {
                Some(prefixes) if !prefixes.is_empty() => {
                    prefixes.iter().any(|prefix| id.starts_with(prefix))
                }
                _ => true,
            }
        })
    }
}

/// Result returned by `Stremio.fetchManifest`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StremioManifestResult {
    pub transport_url: String,
    pub canonical_url: String,
    pub redacted_url: String,
    pub configure_url: Option<String>,
    pub manifest: StremioManifest,
}

/// Request payload for `Stremio.fetchCatalog`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StremioCatalogRequest {
    pub transport_url: String,
    #[prop(rename = "type")]
    #[serde(rename = "type")]
    pub media_type: String,
    pub id: String,
    pub extra: Option<StremioExtraMap>,
}

/// One normalized catalog entry with an NTV [`Media`] projection attached.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StremioMetaPreview {
    pub id: String,
    #[prop(rename = "type")]
    #[serde(rename = "type")]
    pub media_type: String,
    pub kind: MediaKind,
    pub name: String,
    pub poster: Option<String>,
    pub poster_shape: Option<String>,
    pub background: Option<String>,
    pub logo: Option<String>,
    pub description: Option<String>,
    pub release_info: Option<String>,
    pub year: Option<String>,
    pub rating: Option<f64>,
    pub genres: Vec<String>,
    pub media: Media,
}

/// Page returned by `Stremio.fetchCatalog`.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StremioCatalogPage {
    pub items: Vec<StremioMetaPreview>,
    pub has_more: bool,
    pub cache_max_age: Option<u64>,
}

/// Request payload for `Stremio.fetchMeta`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StremioMetaRequest {
    pub transport_url: String,
    #[prop(rename = "type")]
    #[serde(rename = "type")]
    pub media_type: String,
    pub id: String,
}

/// Metadata link entry (genre, cast, director, IMDb/share link).
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StremioLink {
    pub name: String,
    pub category: String,
    pub url: Option<String>,
}

/// Trailer descriptor from `meta.trailers`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StremioTrailer {
    pub source: String,
    #[prop(rename = "type")]
    #[serde(rename = "type")]
    pub trailer_type: String,
}

/// One episode or video entry inside `meta.videos`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StremioVideo {
    pub id: String,
    pub title: String,
    pub season: Option<u32>,
    pub episode: Option<u32>,
    pub released: Option<String>,
    pub overview: Option<String>,
    pub thumbnail: Option<String>,
    pub streams: Vec<StremioStream>,
}

/// Normalized detail returned by `Stremio.fetchMeta`, pairing an NTV [`MediaDetail`] projection
/// with Stremio's episode `videos[]`, `defaultVideoId`, `links`, and `trailers`.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StremioMetaDetail {
    pub id: String,
    #[prop(rename = "type")]
    #[serde(rename = "type")]
    pub media_type: String,
    pub detail: MediaDetail,
    pub videos: Vec<StremioVideo>,
    pub default_video_id: Option<String>,
    pub links: Vec<StremioLink>,
    pub trailers: Vec<StremioTrailer>,
    pub trailer_streams: Vec<StremioStream>,
    pub release_info: Option<String>,
    pub website: Option<String>,
    pub cache_max_age: Option<u64>,
}

/// Request payload for `Stremio.fetchStreams`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StremioStreamRequest {
    pub transport_url: String,
    #[prop(rename = "type")]
    #[serde(rename = "type")]
    pub media_type: String,
    pub id: String,
}

/// Classified transport kind of a Stremio stream.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StremioStreamKind {
    Url,
    Torrent,
    Youtube,
    External,
    #[default]
    Unsupported,
}

/// Why a stream was classified as [`StremioStreamKind::Unsupported`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StremioUnsupportedReason {
    Nzb,
    Archive,
    Empty,
}

/// Classified and normalized Stremio stream object.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StremioStream {
    pub kind: StremioStreamKind,
    pub unsupported_reason: Option<StremioUnsupportedReason>,
    pub name: Option<String>,
    /// Merged `description ?? title` preserving original text without mutation.
    pub title: Option<String>,
    pub url: Option<String>,
    /// Normalized 40-char lowercase hex BitTorrent info-hash.
    pub info_hash: Option<String>,
    pub file_idx: Option<u32>,
    pub sources: Vec<String>,
    pub yt_id: Option<String>,
    pub external_url: Option<String>,
    pub not_web_ready: bool,
    pub binge_group: Option<String>,
    /// Cleaned request headers from `behaviorHints.proxyHeaders.request`.
    pub headers: Option<BTreeMap<String, String>>,
    /// Cleaned response headers from `behaviorHints.proxyHeaders.response`.
    pub response_headers: Option<BTreeMap<String, String>>,
    pub video_hash: Option<String>,
    pub video_size: Option<u64>,
    pub filename: Option<String>,
    pub country_whitelist: Vec<String>,
    /// Parsed quality hint (e.g. `2160p`, `1080p`, `720p`) extracted without mutating `name`/`title`.
    pub quality: Option<String>,
    /// Parsed file size hint (e.g. `12.4 GB`) extracted without mutating `name`/`title`.
    pub size_label: Option<String>,
    /// Parsed seeder count hint extracted without mutating `name`/`title`.
    pub seeders: Option<u32>,
}

/// Request payload for `Stremio.fetchSubtitles`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StremioSubtitleRequest {
    pub transport_url: String,
    #[prop(rename = "type")]
    #[serde(rename = "type")]
    pub media_type: String,
    pub id: String,
    pub video_hash: Option<String>,
    pub video_size: Option<u64>,
    pub filename: Option<String>,
}

/// Subtitle parser format (matches `MediaSubtitleFormat` in `ntv-player`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StremioSubtitleFormat {
    #[default]
    Auto,
    Srt,
    Ass,
    Ssa,
    Vtt,
    Sup,
    Sub,
    Idx,
    Smi,
    Ttml,
    Lrc,
}

/// One normalized external subtitle returned by a Stremio subtitle addon.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StremioSubtitle {
    pub id: String,
    pub url: String,
    pub lang: String,
    pub format: StremioSubtitleFormat,
}

/// Request payload for `Stremio.fetchAddonCatalog`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StremioAddonCatalogRequest {
    pub transport_url: String,
    #[prop(rename = "type")]
    #[serde(rename = "type")]
    pub media_type: String,
    pub id: String,
}

/// One addon descriptor entry returned by a Stremio `addon_catalog` directory.
#[derive(Debug, Clone, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StremioAddonDescriptor {
    pub transport_url: String,
    pub redacted_url: String,
    pub transport_name: String,
    pub manifest: StremioManifest,
}

/// Request payload for `Stremio.resolveImdbId` (Douban -> IMDb cached bridge).
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StremioImdbResolveRequest {
    pub title: String,
    pub original_title: Option<String>,
    #[prop(default)]
    pub aliases: Vec<String>,
    pub year: Option<String>,
    pub kind: MediaKind,
    pub tmdb_token: Option<String>,
}
