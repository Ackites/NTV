//! Minimal, strict HTTP/1.1 loopback request parser and response serializer.
//!
//! Provides exact wire-level control over `Content-Range`, `Connection: keep-alive` vs `close`,
//! sanitized `response_headers` overrides, and query parameter percent-decoding.

use std::{borrow::Cow, collections::BTreeMap, path::Path, time::Duration};

use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt},
    time::timeout,
};
use url::Url;

/// Maximum total size of an incoming loopback HTTP request header block (16 KiB).
pub(crate) const MAX_HEADER_BYTES: usize = 16 * 1024;
/// Maximum time to wait for a client to send the first or next request on a connection.
pub(crate) const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(30);

/// Supported HTTP methods on the loopback gateway.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HttpMethod {
    Get,
    Head,
}

/// Parsed loopback HTTP/1.1 request head.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HttpRequest {
    pub(crate) method: HttpMethod,
    /// Origin-form request target (`/{token}/...` including optional `?query`).
    pub(crate) target: String,
    /// Raw `Range` header value if supplied by the client.
    pub(crate) range: Option<String>,
    /// Whether the client requested HTTP keep-alive for this connection.
    pub(crate) keep_alive: bool,
}

/// Failure modes while reading an HTTP/1.1 request head from a loopback client.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RequestReadError {
    /// Malformed request line, invalid UTF-8, or headers exceeding [`MAX_HEADER_BYTES`].
    BadRequest,
    /// Method other than `GET` or `HEAD`.
    MethodNotAllowed,
    /// Socket I/O error or abrupt disconnect.
    Io,
}

/// Reads and parses one HTTP/1.1 request head from `reader`.
///
/// Returns `Ok(None)` on clean EOF or idle timeout between keep-alive requests.
pub(crate) async fn read_http_request<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    read_timeout: Duration,
) -> Result<Option<HttpRequest>, RequestReadError> {
    let mut total_bytes = 0usize;
    let mut request_line = String::new();

    // RFC 9112 §2.2: ignore leading empty lines before the request line.
    loop {
        request_line.clear();
        let n =
            read_bounded_line(reader, &mut request_line, &mut total_bytes, read_timeout).await?;
        if n == 0 {
            return Ok(None);
        }
        let trimmed = trim_crlf(&request_line);
        if !trimmed.is_empty() {
            break;
        }
    }

    let trimmed_line = trim_crlf(&request_line);
    let mut parts = trimmed_line.split_whitespace();
    let Some(method_str) = parts.next() else {
        return Err(RequestReadError::BadRequest);
    };
    let Some(raw_target) = parts.next() else {
        return Err(RequestReadError::BadRequest);
    };
    let version = parts.next().unwrap_or("HTTP/1.0");
    if parts.next().is_some() {
        return Err(RequestReadError::BadRequest);
    }

    let method = match method_str {
        "GET" => HttpMethod::Get,
        "HEAD" => HttpMethod::Head,
        _ => return Err(RequestReadError::MethodNotAllowed),
    };

    let mut range = None;
    let mut keep_alive = version.eq_ignore_ascii_case("HTTP/1.1");

    let mut line = String::new();
    loop {
        line.clear();
        let n = read_bounded_line(reader, &mut line, &mut total_bytes, read_timeout).await?;
        if n == 0 {
            return Err(RequestReadError::BadRequest);
        }
        let trimmed = trim_crlf(&line);
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, value)) = trimmed.split_once(':') {
            let name = name.trim();
            let value = value.trim();
            if name.eq_ignore_ascii_case("range") {
                range = Some(value.to_owned());
            } else if name.eq_ignore_ascii_case("connection") {
                if value
                    .split(',')
                    .any(|tok| tok.trim().eq_ignore_ascii_case("close"))
                {
                    keep_alive = false;
                } else if value
                    .split(',')
                    .any(|tok| tok.trim().eq_ignore_ascii_case("keep-alive"))
                {
                    keep_alive = true;
                }
            }
        }
    }

    let target = normalize_request_target(raw_target)?;
    Ok(Some(HttpRequest {
        method,
        target,
        range,
        keep_alive,
    }))
}

async fn read_bounded_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    out: &mut String,
    total_bytes: &mut usize,
    read_timeout: Duration,
) -> Result<usize, RequestReadError> {
    let mut raw = Vec::with_capacity(128);
    loop {
        let step = timeout(read_timeout, reader.fill_buf()).await;
        let available = match step {
            Ok(Ok(buf)) => buf,
            Ok(Err(_)) => return Err(RequestReadError::Io),
            Err(_) => {
                // Idle timeout before any bytes of the next request arrived closes cleanly.
                return if *total_bytes == 0 && raw.is_empty() {
                    Ok(0)
                } else {
                    Err(RequestReadError::Io)
                };
            }
        };
        if available.is_empty() {
            break;
        }
        let newline = available.iter().position(|&b| b == b'\n');
        let take = newline.map_or(available.len(), |idx| idx + 1);
        *total_bytes = total_bytes.saturating_add(take);
        if *total_bytes > MAX_HEADER_BYTES {
            reader.consume(take);
            return Err(RequestReadError::BadRequest);
        }
        raw.extend_from_slice(&available[..take]);
        reader.consume(take);
        if newline.is_some() {
            break;
        }
    }
    let len = raw.len();
    let text = String::from_utf8(raw).map_err(|_| RequestReadError::BadRequest)?;
    out.push_str(&text);
    Ok(len)
}

fn trim_crlf(line: &str) -> &str {
    line.trim_end_matches(['\r', '\n'])
}

/// Normalizes origin-form (`/a/b?c=1`) and HTTP/1.1 absolute-form (`http://127.0.0.1:8080/a/b?c=1`)
/// request targets into origin-form path + query (stripping any `#fragment`).
fn normalize_request_target(raw: &str) -> Result<String, RequestReadError> {
    if raw.starts_with('/') {
        let no_frag = raw.split_once('#').map_or(raw, |(before, _)| before);
        return Ok(no_frag.to_owned());
    }
    let parsed = Url::parse(raw).map_err(|_| RequestReadError::BadRequest)?;
    let mut out = parsed.path().to_owned();
    if let Some(q) = parsed.query() {
        out.push('?');
        out.push_str(q);
    }
    if !out.starts_with('/') {
        return Err(RequestReadError::BadRequest);
    }
    Ok(out)
}

/// Extracts and strictly percent-decodes a single query parameter from a request target.
///
/// Unlike `application/x-www-form-urlencoded`, raw `+` is preserved literally as `+` (spaces are
/// encoded as `%20` by [`crate::cast::rewrite::proxied`]).
pub(crate) fn extract_query_param(target: &str, name: &str) -> Option<String> {
    let (_, query) = target.split_once('?')?;
    let query = query.split_once('#').map_or(query, |(q, _)| q);
    for pair in query.split('&') {
        let Some((k, v)) = pair.split_once('=') else {
            continue;
        };
        if k == name {
            return percent_decode_utf8(v);
        }
    }
    None
}

/// Strictly percent-decodes `%XX` escape sequences into UTF-8, preserving literal `+`.
pub(crate) fn percent_decode_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_nibble(bytes[i + 1])?;
            let lo = hex_nibble(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Produces a URL-safe single path segment from a URL or file path (stripping directories, query,
/// and fragment, and percent-encoding non-unreserved bytes).
pub(crate) fn sanitize_url_filename(raw: &str) -> String {
    let path_only = raw.split(['?', '#']).next().unwrap_or(raw);
    let base = path_only
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim();
    let decoded = percent_decode_utf8(base);
    let candidate = decoded.as_deref().unwrap_or(base).trim();
    let source = if candidate.is_empty() || candidate == "." || candidate == ".." {
        "stream.bin"
    } else {
        candidate
    };
    let mut encoded = String::with_capacity(source.len());
    for byte in source.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(char::from(byte));
        } else {
            use std::fmt::Write as _;
            let _ = write!(encoded, "%{byte:02X}");
        }
    }
    if encoded.is_empty() {
        "stream.bin".to_owned()
    } else {
        encoded
    }
}

/// Infers an HTTP `Content-Type` from a filename or URL path extension.
pub(crate) fn content_type_for_name(name: &str) -> &'static str {
    let clean = name.split(['?', '#']).next().unwrap_or(name);
    let ext = Path::new(clean)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    match ext.as_deref() {
        Some("mkv") => "video/x-matroska",
        Some("mp4" | "m4v" | "m4s") => "video/mp4",
        Some("webm") => "video/webm",
        Some("avi") => "video/x-msvideo",
        Some("mov") => "video/quicktime",
        Some("ts" | "m2ts" | "mts") => "video/mp2t",
        Some("flv" | "f4v") => "video/x-flv",
        Some("wmv") => "video/x-ms-wmv",
        Some("mpg" | "mpeg" | "vob") => "video/mpeg",
        Some("3gp") => "video/3gpp",
        Some("aac") => "audio/aac",
        Some("m4a") => "audio/mp4",
        Some("mp3") => "audio/mpeg",
        Some("flac") => "audio/flac",
        Some("ogg" | "opus") => "audio/ogg",
        Some("m3u8") => "application/vnd.apple.mpegurl",
        Some("mpd") => "application/dash+xml",
        Some("srt") => "application/x-subrip",
        Some("vtt") => "text/vtt; charset=utf-8",
        Some("ass" | "ssa") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Strips CR, LF, and NUL bytes from a header name/value to prevent HTTP response splitting.
pub(crate) fn sanitize_header_value(raw: &str) -> String {
    raw.chars()
        .filter(|&c| c != '\r' && c != '\n' && c != '\0')
        .collect::<String>()
        .trim()
        .to_owned()
}

/// Resolves the effective `Content-Type`, preferring any non-empty override in `overrides`.
pub(crate) fn override_content_type<'a>(
    overrides: Option<&'a BTreeMap<String, String>>,
    fallback: &'a str,
) -> Cow<'a, str> {
    if let Some(map) = overrides {
        for (k, v) in map {
            if k.eq_ignore_ascii_case("content-type") {
                let clean = sanitize_header_value(v);
                if !clean.is_empty() {
                    return Cow::Owned(clean);
                }
            }
        }
    }
    Cow::Borrowed(fallback)
}

/// Appends safe non-framing response header overrides from `PlayMedia::response_headers`.
pub(crate) fn append_response_header_overrides(
    out: &mut String,
    overrides: Option<&BTreeMap<String, String>>,
) {
    let Some(map) = overrides else {
        return;
    };
    for (k, v) in map {
        let key = sanitize_header_value(k);
        let val = sanitize_header_value(v);
        if key.is_empty() || val.is_empty() || !is_valid_header_token(&key) {
            continue;
        }
        if key.eq_ignore_ascii_case("content-type")
            || key.eq_ignore_ascii_case("content-length")
            || key.eq_ignore_ascii_case("content-range")
            || key.eq_ignore_ascii_case("transfer-encoding")
            || key.eq_ignore_ascii_case("connection")
            || key.eq_ignore_ascii_case("accept-ranges")
            || key.eq_ignore_ascii_case("cache-control")
        {
            continue;
        }
        use std::fmt::Write as _;
        let _ = write!(out, "{key}: {val}\r\n");
    }
}

fn is_valid_header_token(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// Serializes an empty status response (always closing the connection).
pub(crate) fn build_status_response(code: u16, reason: &str, extra: &[(&str, &str)]) -> Vec<u8> {
    use std::fmt::Write as _;
    let mut out = format!("HTTP/1.1 {code} {reason}\r\n");
    for (k, v) in extra {
        let _ = write!(out, "{k}: {v}\r\n");
    }
    out.push_str("Content-Length: 0\r\nConnection: close\r\n\r\n");
    out.into_bytes()
}

/// Serializes a `416 Range Not Satisfiable` response with `Content-Range: bytes */<total|*>`.
pub(crate) fn build_416_response(total: Option<u64>) -> Vec<u8> {
    let cr = match total {
        Some(t) => format!("bytes */{t}"),
        None => "bytes */*".to_owned(),
    };
    build_status_response(
        416,
        "Range Not Satisfiable",
        &[("Content-Range", &cr), ("Accept-Ranges", "bytes")],
    )
}

/// Serializes a `302 Found` redirect response (used when a DASH manifest redirects upstream).
pub(crate) fn build_302_response(location: &str) -> Vec<u8> {
    let clean = sanitize_header_value(location);
    build_status_response(302, "Found", &[("Location", &clean)])
}

/// Serializes `200 OK` headers for an HLS playlist or DASH manifest response.
pub(crate) fn build_manifest_headers(
    fallback_mime: &str,
    body_len: usize,
    keep_alive: bool,
    overrides: Option<&BTreeMap<String, String>>,
) -> Vec<u8> {
    use std::fmt::Write as _;
    let ct = override_content_type(overrides, fallback_mime);
    let conn = if keep_alive { "keep-alive" } else { "close" };
    let mut out = String::with_capacity(256);
    let _ = write!(
        out,
        "HTTP/1.1 200 OK\r\n\
         Content-Type: {ct}\r\n\
         Content-Length: {body_len}\r\n\
         Cache-Control: no-cache\r\n"
    );
    append_response_header_overrides(&mut out, overrides);
    let _ = write!(out, "Connection: {conn}\r\n\r\n");
    out.into_bytes()
}

/// Serializes `200 OK` or `206 Partial Content` headers for a media segment, SMB file, or relay body.
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_media_headers(
    partial: bool,
    range_start: u64,
    size: Option<u64>,
    total: Option<u64>,
    keep_alive: bool,
    overrides: Option<&BTreeMap<String, String>>,
    fallback_mime: &str,
) -> Vec<u8> {
    use std::fmt::Write as _;
    let status = if partial {
        "HTTP/1.1 206 Partial Content"
    } else {
        "HTTP/1.1 200 OK"
    };
    let ct = override_content_type(overrides, fallback_mime);
    let conn = if keep_alive { "keep-alive" } else { "close" };
    let mut out = String::with_capacity(256);
    let _ = write!(
        out,
        "{status}\r\n\
         Content-Type: {ct}\r\n\
         Accept-Ranges: bytes\r\n"
    );
    if let Some(len) = size {
        let _ = write!(out, "Content-Length: {len}\r\n");
        if partial && len > 0 {
            let end = range_start.saturating_add(len - 1);
            match total {
                Some(t) => {
                    let _ = write!(out, "Content-Range: bytes {range_start}-{end}/{t}\r\n");
                }
                None => {
                    let _ = write!(out, "Content-Range: bytes {range_start}-{end}/*\r\n");
                }
            }
        }
    }
    append_response_header_overrides(&mut out, overrides);
    let _ = write!(out, "Connection: {conn}\r\n\r\n");
    out.into_bytes()
}
