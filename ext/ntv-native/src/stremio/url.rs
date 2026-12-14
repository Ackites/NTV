//! Strict Stremio URL canonicalization, RFC 3986 path-segment encoding, SSRF validation,
//! configuration URL construction, and secret-segment redaction.
//!
//! Security invariants:
//! - Only `http://`, `https://`, and `stremio://` (normalized to `https://`) are accepted for
//!   addon transport URLs; embedded credentials (`user:pass@host`) are rejected.
//! - Link-local / cloud metadata, unspecified, multicast, broadcast, and private LAN IPs/domains
//!   are always blocked on both initial requests and redirect hops. Loopback (`127.0.0.1`, `[::1]`,
//!   `localhost`) is permitted on desktop builds for local Stremio addons and blocked on Android
//!   ([`DEFAULT_ALLOW_LOOPBACK`]); remote addons may never redirect onto loopback.
//! - [`redact_url`] masks all non-static config path segments and every query value, and
//!   [`sanitize_error_text`] scrubs embedded raw URLs and secret segments from error strings so
//!   debrid API keys and addon config tokens never appear in UI, logs, or error messages.

use std::{
    collections::BTreeMap,
    fmt,
    net::{Ipv4Addr, Ipv6Addr},
};

use url::{Host, Url};

use crate::i18n::tr;

/// Placeholder used in place of redacted path segments and query token values.
pub const REDACTED: &str = "[redacted]";

/// Platform default for Stremio loopback addon allowance: enabled on desktop so users can connect
/// to locally hosted Stremio addons / streaming servers, kept blocked on Android.
pub const DEFAULT_ALLOW_LOOPBACK: bool = !cfg!(target_os = "android");

/// Benign, non-secret static path prefixes that may appear before `/manifest.json` or a resource.
const SAFE_STATIC_PREFIXES: &[&str] =
    &["api", "stremio", "addon", "addons", "v1", "v2", "v3", "v4"];

/// Protocol v3 resource path heads.
const STREMIO_RESOURCES: &[&str] = &["catalog", "meta", "stream", "subtitles", "addon_catalog"];

/// Direct playback schemes allowed on `StremioStream.url`.
const SAFE_STREAM_SCHEMES: &[&str] = &["http", "https", "rtmp", "rtsp", "rtsps", "ftp", "ftps"];

/// Normalized representation of a validated Stremio addon manifest URL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NormalizedAddonUrl {
    /// Full manifest URL used for fetching the manifest and deriving resource requests.
    pub transport_url: String,
    /// Base URL without the trailing `/manifest.json` suffix and without query string.
    pub base_url: String,
    /// Optional query string preserved from the manifest URL.
    pub query: Option<String>,
    /// Canonical normalized manifest URL (`stremio://` -> `https://`, default port stripped,
    /// fragment dropped, ending with `/manifest.json`).
    pub canonical_url: String,
    /// Secret-safe redacted URL suitable for UI, logs, and errors.
    pub redacted_url: String,
}

/// Why URL normalization or resource URL construction failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UrlError {
    Empty,
    Invalid,
    Scheme,
    Userinfo,
    BlockedHost(String),
    InvalidResource,
}

impl fmt::Display for UrlError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Empty => f.write_str(&tr!("stremio.url_empty")),
            Self::Invalid => f.write_str(&tr!("stremio.url_invalid")),
            Self::Scheme => f.write_str(&tr!("stremio.url_scheme")),
            Self::Userinfo => f.write_str(&tr!("stremio.url_userinfo")),
            Self::BlockedHost(host) => f.write_str(&tr!("stremio.url_blocked_host", host = host)),
            Self::InvalidResource => f.write_str(&tr!("stremio.resource_invalid")),
        }
    }
}

/// Normalizes a Stremio addon URL (`stremio://` -> `https://`, canonical `/manifest.json` suffix)
/// and enforces safe scheme + SSRF host rules.
pub fn normalize_manifest_url(
    raw: &str,
    allow_loopback: bool,
) -> Result<NormalizedAddonUrl, UrlError> {
    let mut parsed = parse_and_validate_http_url(raw, allow_loopback)?;
    parsed.set_fragment(None);
    let query = parsed.query().filter(|q| !q.is_empty()).map(str::to_owned);
    parsed.set_query(None);

    let mut segments: Vec<String> = parsed
        .path_segments()
        .map(|s| s.filter(|seg| !seg.is_empty()).map(str::to_owned).collect())
        .unwrap_or_default();

    if segments
        .last()
        .is_some_and(|last| last.eq_ignore_ascii_case("manifest.json"))
    {
        // Canonicalize casing on the final manifest segment.
        if let Some(last) = segments.last_mut() {
            *last = "manifest.json".to_owned();
        }
    } else if segments
        .last()
        .is_some_and(|last| last.eq_ignore_ascii_case("configure"))
    {
        if let Some(last) = segments.last_mut() {
            *last = "manifest.json".to_owned();
        }
    } else {
        segments.push("manifest.json".to_owned());
    }

    let origin = origin_string(&parsed);
    let base_segments = &segments[..segments.len() - 1];
    let base_url = if base_segments.is_empty() {
        origin.clone()
    } else {
        format!("{origin}/{}", base_segments.join("/"))
    };
    let manifest_no_query = format!("{base_url}/manifest.json");
    let transport_url = match &query {
        Some(q) => format!("{manifest_no_query}?{q}"),
        None => manifest_no_query,
    };
    let redacted_url = redact_url(&transport_url);

    Ok(NormalizedAddonUrl {
        canonical_url: transport_url.clone(),
        transport_url,
        base_url,
        query,
        redacted_url,
    })
}

/// Validates an arbitrary HTTP(S) fetch URL (used for initial requests and every redirect hop).
pub fn validate_fetch_url(raw: &str, allow_loopback: bool) -> Result<Url, UrlError> {
    let mut parsed = parse_and_validate_http_url(raw, allow_loopback)?;
    parsed.set_fragment(None);
    Ok(parsed)
}

/// Derives the addon's `/configure` URL from its normalized `transport_url`, preserving any
/// existing config path prefix so web configuration opens with current values pre-filled.
pub fn derive_configure_url(transport_url: &str) -> Option<String> {
    let parsed = Url::parse(transport_url).ok()?;
    let origin = origin_string(&parsed);
    let mut segments: Vec<&str> = parsed
        .path_segments()
        .map(|s| s.filter(|seg| !seg.is_empty()).collect())
        .unwrap_or_default();
    if segments
        .last()
        .is_some_and(|last| last.eq_ignore_ascii_case("manifest.json"))
    {
        segments.pop();
    }
    let path = if segments.is_empty() {
        "/configure".to_owned()
    } else {
        format!("/{}/configure", segments.join("/"))
    };
    Some(match parsed.query().filter(|q| !q.is_empty()) {
        Some(q) => format!("{origin}{path}?{q}"),
        None => format!("{origin}{path}"),
    })
}

/// Builds a configured manifest URL by encoding `values` as a compact JSON object in an RFC 3986
/// percent-encoded path segment immediately preceding `/manifest.json`.
///
/// Replaces any previous JSON-object config segment instead of nesting a second one. When all
/// values are empty, returns the unconfigured manifest URL.
pub fn build_configured_url(
    manifest_url: &str,
    values: &BTreeMap<String, String>,
) -> Result<String, UrlError> {
    let normalized = normalize_manifest_url(manifest_url, DEFAULT_ALLOW_LOOPBACK)?;
    let parsed = Url::parse(&normalized.transport_url).map_err(|_| UrlError::Invalid)?;
    let origin = origin_string(&parsed);

    let mut base_segments: Vec<String> = parsed
        .path_segments()
        .map(|s| s.filter(|seg| !seg.is_empty()).map(str::to_owned).collect())
        .unwrap_or_default();
    if base_segments
        .last()
        .is_some_and(|last| last.eq_ignore_ascii_case("manifest.json"))
    {
        base_segments.pop();
    }
    if base_segments
        .last()
        .is_some_and(|seg| looks_like_json_config_segment(seg))
    {
        base_segments.pop();
    }

    let cleaned: BTreeMap<&str, &str> = values
        .iter()
        .filter_map(|(k, v)| {
            let key = k.trim();
            (!key.is_empty() && !v.is_empty()).then_some((key, v.as_str()))
        })
        .collect();

    if !cleaned.is_empty() {
        let json = serde_json::to_string(&cleaned).map_err(|_| UrlError::Invalid)?;
        base_segments.push(encode_rfc3986(&json));
    }

    let path = if base_segments.is_empty() {
        "/manifest.json".to_owned()
    } else {
        format!("/{}/manifest.json", base_segments.join("/"))
    };
    Ok(match &normalized.query {
        Some(q) => format!("{origin}{path}?{q}"),
        None => format!("{origin}{path}"),
    })
}

/// Builds a Stremio Protocol v3 resource URL:
/// `{base_url}/{resource}/{encode(type)}/{encode(id)}[/{extra}].json[?{query}]`.
pub fn build_resource_url(
    transport_url: &str,
    resource: &str,
    media_type: &str,
    id: &str,
    extra: Option<&BTreeMap<String, String>>,
    allow_loopback: bool,
) -> Result<String, UrlError> {
    let normalized = normalize_manifest_url(transport_url, allow_loopback)?;
    let resource = resource.trim();
    let media_type = media_type.trim();
    let id = id.trim();
    if resource.is_empty()
        || !resource
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        || media_type.is_empty()
        || id.is_empty()
    {
        return Err(UrlError::InvalidResource);
    }

    let extra_segment = extra
        .map(encode_extra_segment)
        .filter(|segment| !segment.is_empty());

    let mut url = format!(
        "{}/{}/{}/{}",
        normalized.base_url,
        resource,
        encode_rfc3986(media_type),
        encode_rfc3986(id),
    );
    if let Some(extra_seg) = extra_segment {
        url.push('/');
        url.push_str(&extra_seg);
    }
    url.push_str(".json");
    if let Some(q) = &normalized.query {
        url.push('?');
        url.push_str(q);
    }
    Ok(url)
}

/// Encodes Stremio `extra` key-value pairs as `key=value&key2=value2` using RFC 3986
/// path-segment encoding (spaces become `%20`, never `+`).
pub fn encode_extra_segment(extra: &BTreeMap<String, String>) -> String {
    let mut parts = Vec::with_capacity(extra.len());
    for (k, v) in extra {
        let key = k.trim();
        if key.is_empty() || v.is_empty() {
            continue;
        }
        parts.push(format!("{}={}", encode_rfc3986(key), encode_rfc3986(v)));
    }
    parts.join("&")
}

/// RFC 3986 unreserved-only percent encoding (`A-Za-z0-9-._~` left unescaped, all other UTF-8
/// bytes encoded as uppercase `%XX`).
pub fn encode_rfc3986(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0F) as usize] as char);
        }
    }
    out
}

/// Redacts potentially sensitive configuration path segments, query tokens, and embedded
/// credentials from a Stremio URL for safe display in UI, logs, and errors.
///
/// Infallible: returns `"[invalid-url]"` if `raw` cannot be parsed so secrets in malformed
/// inputs are never echoed verbatim.
pub fn redact_url(raw: &str) -> String {
    let normalized = replace_stremio_scheme(raw.trim());
    let Ok(parsed) = Url::parse(&normalized) else {
        return "[invalid-url]".to_owned();
    };
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return "[invalid-url]".to_owned();
    }

    let origin = origin_string(&parsed);
    let segments: Vec<&str> = parsed
        .path_segments()
        .map(|s| s.filter(|seg| !seg.is_empty()).collect())
        .unwrap_or_default();

    let redacted_segments: Vec<&str> = match find_stremio_endpoint_index(&segments) {
        Some(endpoint_idx) => segments
            .iter()
            .enumerate()
            .map(|(i, seg)| {
                if i < endpoint_idx && !is_safe_static_prefix(seg) {
                    REDACTED
                } else {
                    *seg
                }
            })
            .collect(),
        None => segments
            .iter()
            .map(|seg| {
                if looks_sensitive_segment(seg) {
                    REDACTED
                } else {
                    *seg
                }
            })
            .collect(),
    };

    let mut out = origin;
    if !redacted_segments.is_empty() {
        out.push('/');
        out.push_str(&redacted_segments.join("/"));
    } else if parsed.path() == "/" {
        out.push('/');
    }

    if let Some(query) = parsed.query().filter(|q| !q.is_empty()) {
        out.push('?');
        out.push_str(&redact_query(query));
    }

    out
}

/// Scrubs any raw URLs or sensitive path/query fragments from an arbitrary error or log message.
pub fn sanitize_error_text(text: &str, sensitive_urls: &[&str]) -> String {
    let mut sanitized = text.to_owned();
    for raw in sensitive_urls {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let redacted = redact_url(trimmed);
        sanitized = sanitized.replace(trimmed, &redacted);

        // Also scrub individual non-static config segments and query values extracted from the URL.
        let normalized = replace_stremio_scheme(trimmed);
        if let Ok(parsed) = Url::parse(&normalized) {
            if let Some(segs) = parsed.path_segments() {
                let list: Vec<&str> = segs.filter(|s| !s.is_empty()).collect();
                let limit = find_stremio_endpoint_index(&list).unwrap_or(list.len());
                for seg in &list[..limit] {
                    if !is_safe_static_prefix(seg) && seg.len() >= 4 {
                        sanitized = sanitized.replace(seg, REDACTED);
                        if let Some(decoded) = percent_decode_utf8(seg)
                            && decoded.len() >= 4
                        {
                            sanitized = sanitized.replace(&decoded, REDACTED);
                        }
                    }
                }
            }
            if let Some(q) = parsed.query() {
                for pair in q.split('&') {
                    let secret = pair.split_once('=').map_or(pair, |(_, v)| v);
                    if secret.len() >= 4 {
                        sanitized = sanitized.replace(secret, REDACTED);
                    }
                }
            }
        }
    }

    // Finally redact any remaining embedded http(s):// or stremio:// URLs in the message.
    scrub_embedded_urls(&sanitized)
}

/// Validates an HTTP(S) URL for display/metadata/subtitle/external links (rejects dangerous
/// schemes like `javascript:`, `file:`, `data:`, and embedded userinfo).
pub fn sanitize_http_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    (matches!(parsed.scheme(), "http" | "https")
        && parsed.host_str().is_some()
        && parsed.username().is_empty()
        && parsed.password().is_none())
    .then(|| trimmed.to_owned())
}

/// Validates a playable stream URL (allows `http`, `https`, `rtmp`, `rtsp`, `rtsps`, `ftp`, `ftps`).
pub fn sanitize_stream_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    (SAFE_STREAM_SCHEMES.contains(&parsed.scheme()) && parsed.host_str().is_some())
        .then(|| trimmed.to_owned())
}

fn parse_and_validate_http_url(raw: &str, allow_loopback: bool) -> Result<Url, UrlError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(UrlError::Empty);
    }
    let normalized = replace_stremio_scheme(trimmed);
    let parsed = Url::parse(&normalized).map_err(|_| UrlError::Invalid)?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(UrlError::Scheme);
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(UrlError::Userinfo);
    }
    validate_host(&parsed, allow_loopback)?;
    Ok(parsed)
}

fn replace_stremio_scheme(input: &str) -> String {
    if input.len() >= 10 && input[..10].eq_ignore_ascii_case("stremio://") {
        format!("https://{}", &input[10..])
    } else {
        input.to_owned()
    }
}

fn origin_string(url: &Url) -> String {
    let scheme = url.scheme();
    let host = url.host_str().unwrap_or_default();
    match url.port() {
        Some(port) => format!("{scheme}://{host}:{port}"),
        None => format!("{scheme}://{host}"),
    }
}

/// Reports whether `url` targets a loopback host (`127.0.0.0/8`, `[::1]`, IPv4-mapped loopback,
/// `localhost`, or `*.localhost`).
pub fn is_loopback_url(url: &Url) -> bool {
    match url.host() {
        Some(Host::Ipv4(v4)) => v4.is_loopback(),
        Some(Host::Ipv6(v6)) => {
            v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
        }
        Some(Host::Domain(domain)) => {
            let clean = domain.trim_end_matches('.').to_ascii_lowercase();
            clean == "localhost" || clean.ends_with(".localhost")
        }
        None => false,
    }
}

fn validate_host(url: &Url, allow_loopback: bool) -> Result<(), UrlError> {
    let Some(host) = url.host() else {
        return Err(UrlError::Invalid);
    };
    match host {
        Host::Ipv4(v4) => {
            if is_blocked_ipv4(v4, allow_loopback) {
                return Err(UrlError::BlockedHost(v4.to_string()));
            }
        }
        Host::Ipv6(v6) => {
            if is_blocked_ipv6(v6, allow_loopback) {
                return Err(UrlError::BlockedHost(format!("[{v6}]")));
            }
        }
        Host::Domain(domain) => {
            let clean = domain.trim_end_matches('.').to_ascii_lowercase();
            if clean.is_empty() {
                return Err(UrlError::Invalid);
            }
            if is_blocked_domain(&clean, allow_loopback) {
                return Err(UrlError::BlockedHost(clean));
            }
        }
    }
    Ok(())
}

fn is_blocked_ipv4(ip: Ipv4Addr, allow_loopback: bool) -> bool {
    if ip.is_loopback() {
        return !allow_loopback;
    }
    let octets = ip.octets();
    let is_cgnat = octets[0] == 100 && (octets[1] & 0b1100_0000) == 64; // 100.64.0.0/10
    let is_benchmark = octets[0] == 198 && (octets[1] == 18 || octets[1] == 19); // 198.18.0.0/15
    let is_reserved = octets[0] >= 240; // 240.0.0.0/4
    let is_this_network = octets[0] == 0; // 0.0.0.0/8

    ip.is_unspecified()
        || is_this_network
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_multicast()
        || ip.is_broadcast()
        || ip.is_documentation()
        || is_cgnat
        || is_benchmark
        || is_reserved
}

fn is_blocked_ipv6(ip: Ipv6Addr, allow_loopback: bool) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_blocked_ipv4(v4, allow_loopback);
    }
    if let Some(v4) = ip.to_ipv4()
        && !ip.is_loopback()
        && !ip.is_unspecified()
    {
        return is_blocked_ipv4(v4, allow_loopback);
    }
    if ip.is_loopback() {
        return !allow_loopback;
    }
    let segs = ip.segments();
    let is_unique_local = (segs[0] & 0xFE00) == 0xFC00; // fc00::/7
    let is_link_local = (segs[0] & 0xFFC0) == 0xFE80; // fe80::/10
    let is_site_local = (segs[0] & 0xFFC0) == 0xFEC0; // fec0::/10

    ip.is_unspecified() || ip.is_multicast() || is_unique_local || is_link_local || is_site_local
}

fn is_blocked_domain(domain: &str, allow_loopback: bool) -> bool {
    if domain == "localhost" || domain.ends_with(".localhost") {
        return !allow_loopback;
    }
    matches!(
        domain,
        "metadata.google.internal" | "metadata.goog" | "instance-data" | "metadata"
    ) || domain.ends_with(".local")
        || domain.ends_with(".internal")
        || domain.ends_with(".home.arpa")
        || domain.ends_with(".localdomain")
}

fn find_stremio_endpoint_index(segments: &[&str]) -> Option<usize> {
    if segments.is_empty() {
        return None;
    }
    if segments.last().is_some_and(|s| {
        s.eq_ignore_ascii_case("manifest.json") || s.eq_ignore_ascii_case("configure")
    }) {
        return Some(segments.len() - 1);
    }
    // Resource endpoint: `<resource>/<type>/<id>[/<extra>].json` (at least 3 segments from resource).
    for (idx, seg) in segments.iter().enumerate() {
        if STREMIO_RESOURCES.contains(seg)
            && segments.len().saturating_sub(idx) >= 3
            && segments.last().is_some_and(|last| last.ends_with(".json"))
        {
            return Some(idx);
        }
    }
    None
}

fn is_safe_static_prefix(segment: &str) -> bool {
    SAFE_STATIC_PREFIXES
        .iter()
        .any(|allowed| segment.eq_ignore_ascii_case(allowed))
}

fn looks_sensitive_segment(segment: &str) -> bool {
    let lower = segment.to_ascii_lowercase();
    segment.len() >= 16
        || segment.contains(['=', '|', '{', '}', ':', ','])
        || lower.contains("%7b")
        || lower.contains("%22")
        || lower.contains("%3d")
}

fn redact_query(query: &str) -> String {
    query
        .split('&')
        .filter(|part| !part.is_empty())
        .map(|part| match part.split_once('=') {
            Some((key, _)) if !key.is_empty() => format!("{key}={REDACTED}"),
            _ => REDACTED.to_owned(),
        })
        .collect::<Vec<_>>()
        .join("&")
}

fn looks_like_json_config_segment(segment: &str) -> bool {
    let Some(decoded) = percent_decode_utf8(segment) else {
        return false;
    };
    let trimmed = decoded.trim();
    trimmed.starts_with('{')
        && trimmed.ends_with('}')
        && serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(trimmed).is_ok()
}

fn percent_decode_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = hex_val(bytes[i + 1])?;
            let lo = hex_val(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn scrub_embedded_urls(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(pos) = find_next_scheme(rest) {
        out.push_str(&rest[..pos]);
        let after = &rest[pos..];
        let end = after
            .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>' | ')' | ']'))
            .unwrap_or(after.len());
        let candidate = &after[..end];
        out.push_str(&redact_url(candidate));
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}

fn find_next_scheme(text: &str) -> Option<usize> {
    let lower = text.to_ascii_lowercase();
    ["https://", "http://", "stremio://"]
        .iter()
        .filter_map(|scheme| lower.find(scheme))
        .min()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_stremio_and_bare_manifest_urls() {
        let a = normalize_manifest_url(
            "  stremio://V3-Cinemeta.Strem.io:443/manifest.json#top ",
            false,
        )
        .unwrap();
        assert_eq!(
            a.transport_url,
            "https://v3-cinemeta.strem.io/manifest.json"
        );
        assert_eq!(
            a.canonical_url,
            "https://v3-cinemeta.strem.io/manifest.json"
        );
        assert_eq!(a.base_url, "https://v3-cinemeta.strem.io");
        assert_eq!(a.redacted_url, "https://v3-cinemeta.strem.io/manifest.json");

        let b = normalize_manifest_url("https://addon.example/v1/", false).unwrap();
        assert_eq!(b.transport_url, "https://addon.example/v1/manifest.json");
        assert_eq!(b.base_url, "https://addon.example/v1");

        let c = normalize_manifest_url("https://addon.example/realdebrid=SECRET/configure", false)
            .unwrap();
        assert_eq!(
            c.transport_url,
            "https://addon.example/realdebrid=SECRET/manifest.json"
        );
        assert_eq!(
            c.redacted_url,
            "https://addon.example/[redacted]/manifest.json"
        );
        assert!(!c.redacted_url.contains("SECRET"));
    }

    #[test]
    fn rejects_unsafe_schemes_userinfo_and_ssrf_targets() {
        assert_eq!(normalize_manifest_url("   ", false), Err(UrlError::Empty));
        for bad_scheme in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "ftp://example.com/manifest.json",
            "data:application/json,{}",
        ] {
            assert_eq!(
                normalize_manifest_url(bad_scheme, false),
                Err(UrlError::Scheme),
                "{bad_scheme}"
            );
        }
        assert_eq!(
            normalize_manifest_url("https://user:pass@example.com/manifest.json", false),
            Err(UrlError::Userinfo)
        );
        for blocked in [
            "http://127.0.0.1:7000/manifest.json",
            "http://localhost:8080/manifest.json",
            "http://sub.localhost/manifest.json",
            "http://[::1]:7000/manifest.json",
            "http://[::ffff:127.0.0.1]/manifest.json",
            "http://2130706433/manifest.json",
            "http://0.0.0.0/manifest.json",
            "http://169.254.169.254/latest/meta-data/",
            "http://[::ffff:169.254.169.254]/manifest.json",
            "http://100.100.100.200/manifest.json",
            "http://10.0.0.1/manifest.json",
            "http://172.16.0.5/manifest.json",
            "http://192.168.1.10/manifest.json",
            "http://[fe80::1]/manifest.json",
            "http://[fc00::1]/manifest.json",
            "http://metadata.google.internal/manifest.json",
            "http://nas.local/manifest.json",
        ] {
            assert!(
                matches!(
                    normalize_manifest_url(blocked, false),
                    Err(UrlError::BlockedHost(_))
                ),
                "expected BlockedHost for {blocked}"
            );
        }
        // Loopback opt-in still blocks cloud metadata and private networks.
        assert!(normalize_manifest_url("http://127.0.0.1:9000/manifest.json", true).is_ok());
        assert!(normalize_manifest_url("http://localhost:11470/manifest.json", true).is_ok());
        assert!(normalize_manifest_url("http://[::1]:7000/manifest.json", true).is_ok());
        assert!(matches!(
            normalize_manifest_url("http://169.254.169.254/manifest.json", true),
            Err(UrlError::BlockedHost(_))
        ));
        assert!(matches!(
            normalize_manifest_url("http://192.168.1.10/manifest.json", true),
            Err(UrlError::BlockedHost(_))
        ));
    }

    #[test]
    fn desktop_default_allows_loopback_while_android_blocks_it() {
        assert_eq!(DEFAULT_ALLOW_LOOPBACK, !cfg!(target_os = "android"));
        assert!(is_loopback_url(
            &Url::parse("http://127.0.0.1:11470/manifest.json").unwrap()
        ));
        assert!(is_loopback_url(
            &Url::parse("http://[::1]:7000/manifest.json").unwrap()
        ));
        assert!(is_loopback_url(
            &Url::parse("http://[::ffff:127.0.0.1]/manifest.json").unwrap()
        ));
        assert!(is_loopback_url(
            &Url::parse("http://sub.localhost:8080/manifest.json").unwrap()
        ));
        assert!(!is_loopback_url(
            &Url::parse("https://v3-cinemeta.strem.io/manifest.json").unwrap()
        ));

        let local_res = build_configured_url(
            "http://127.0.0.1:7000/manifest.json",
            &BTreeMap::from([("k".to_owned(), "v".to_owned())]),
        );
        #[cfg(not(target_os = "android"))]
        assert_eq!(
            local_res.unwrap(),
            "http://127.0.0.1:7000/%7B%22k%22%3A%22v%22%7D/manifest.json"
        );
        #[cfg(target_os = "android")]
        assert!(matches!(local_res, Err(UrlError::BlockedHost(_))));

        // Non-loopback private/metadata hosts remain blocked on every platform.
        assert!(matches!(
            build_configured_url("http://169.254.169.254/manifest.json", &BTreeMap::new()),
            Err(UrlError::BlockedHost(_))
        ));
    }

    #[test]
    fn encodes_rfc3986_extra_and_builds_resource_urls() {
        let mut extra = BTreeMap::new();
        extra.insert("search".to_owned(), "The Matrix: Reloaded".to_owned());
        extra.insert("skip".to_owned(), "20".to_owned());
        let url = build_resource_url(
            "https://v3-cinemeta.strem.io/manifest.json",
            "catalog",
            "movie",
            "top",
            Some(&extra),
            false,
        )
        .unwrap();
        assert_eq!(
            url,
            "https://v3-cinemeta.strem.io/catalog/movie/top/search=The%20Matrix%3A%20Reloaded&skip=20.json"
        );
        assert!(!url.contains('+'));

        let ep = build_resource_url(
            "https://addon.example/manifest.json?key=abc",
            "stream",
            "series",
            "tt0903747:1:1",
            None,
            false,
        )
        .unwrap();
        assert_eq!(
            ep,
            "https://addon.example/stream/series/tt0903747%3A1%3A1.json?key=abc"
        );
    }

    #[test]
    fn builds_and_replaces_configured_manifest_urls() {
        let values = BTreeMap::from([
            ("apiKey".to_owned(), "super-secret-123".to_owned()),
            ("quality".to_owned(), "1080p".to_owned()),
            ("empty".to_owned(), String::new()),
        ]);
        let configured =
            build_configured_url("https://addon.example/v1/manifest.json", &values).unwrap();
        assert_eq!(
            configured,
            "https://addon.example/v1/%7B%22apiKey%22%3A%22super-secret-123%22%2C%22quality%22%3A%221080p%22%7D/manifest.json"
        );

        // Re-configuring replaces the JSON segment instead of nesting.
        let updated = build_configured_url(
            &configured,
            &BTreeMap::from([("apiKey".to_owned(), "rotated".to_owned())]),
        )
        .unwrap();
        assert_eq!(
            updated,
            "https://addon.example/v1/%7B%22apiKey%22%3A%22rotated%22%7D/manifest.json"
        );

        // Empty config strips the JSON config segment cleanly.
        let cleared = build_configured_url(&updated, &BTreeMap::new()).unwrap();
        assert_eq!(cleared, "https://addon.example/v1/manifest.json");
    }

    #[test]
    fn redacts_secrets_in_urls_and_error_messages() {
        let secret_url = "https://torrentio.strem.fun/sort=qualitysize|realdebrid=RD_SECRET_999/stream/movie/tt0133093.json?token=QUERY_SECRET_777";
        let redacted = redact_url(secret_url);
        assert_eq!(
            redacted,
            "https://torrentio.strem.fun/[redacted]/stream/movie/tt0133093.json?token=[redacted]"
        );
        assert!(!redacted.contains("RD_SECRET_999"));
        assert!(!redacted.contains("QUERY_SECRET_777"));

        // Unconfigured standard URLs remain readable.
        assert_eq!(
            redact_url("https://v3-cinemeta.strem.io/manifest.json"),
            "https://v3-cinemeta.strem.io/manifest.json"
        );
        assert_eq!(
            redact_url("https://addon.example/api/v3/manifest.json"),
            "https://addon.example/api/v3/manifest.json"
        );

        // Malformed URLs never echo raw input.
        assert_eq!(redact_url("not a url with secret=ABC"), "[invalid-url]");

        // Error scrubbing strips raw URLs, decoded JSON config segments, and query secrets.
        let raw_err = format!(
            "connection reset while requesting {secret_url} (segment sort=qualitysize|realdebrid=RD_SECRET_999)"
        );
        let safe = sanitize_error_text(&raw_err, &[secret_url]);
        assert!(!safe.contains("RD_SECRET_999"), "{safe}");
        assert!(!safe.contains("QUERY_SECRET_777"), "{safe}");
        assert!(safe.contains("[redacted]"), "{safe}");
    }
}
