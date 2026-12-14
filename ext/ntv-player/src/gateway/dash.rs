//! DASH loopback URL mapping, authority allowlisting, and `<BaseURL>` XML rewriting.
//!
//! DASH manifests and segments are served under `/{session_id}/d/{scheme}/{authority}{path}{?query}`
//! so FFmpeg resolves relative `<SegmentTemplate>`, `<SegmentList>`, and `<Initialization>` URLs
//! naturally against the loopback manifest URL while every upstream host remains gated by the
//! session's authority allowlist.

use url::Url;

/// Parsed DASH loopback route targeting an upstream `http://` or `https://` resource.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DashRoute {
    /// Lowercased `host` or `host:port` authority checked against the session's `allowed_hosts`.
    pub(crate) authority: String,
    /// Reconstructed upstream URL preserving path and query.
    pub(crate) upstream_url: String,
    /// Canonicalized upstream URL matching [`canonical_dash_upstream_url`].
    pub(crate) canonical_url: String,
    /// Whether the path ends with `.mpd` (case-insensitive).
    pub(crate) is_mpd_ext: bool,
}

/// Extracts a normalized lowercased `host` or `host:port` authority from an HTTP(S) URL.
///
/// Preserves brackets for IPv6 literals (`[::1]:8080`) and omits default ports consistently with
/// WHATWG `Url` parsing.
pub(crate) fn authority_of(url: &Url) -> Option<String> {
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    let host = url.host_str()?;
    if host.is_empty() {
        return None;
    }
    let lower_host = host.to_ascii_lowercase();
    match url.port() {
        Some(port) => Some(format!("{lower_host}:{port}")),
        None => Some(lower_host),
    }
}

/// Canonicalizes an HTTP(S) DASH upstream URL with the exact scheme, authority, path, and query
/// encoding used by [`dash_proxy_url`] so extensionless manifests match before and after redirects.
pub(crate) fn canonical_dash_upstream_url(url: &Url) -> Option<String> {
    let authority = authority_of(url)?;
    let scheme = url.scheme();
    let path = if url.path().is_empty() {
        "/"
    } else {
        url.path()
    };
    let mut out = format!("{scheme}://{authority}{path}");
    if let Some(query) = url.query()
        && !query.is_empty()
    {
        out.push('?');
        out.push_str(query);
    }
    Some(out)
}

/// Builds `{base}/d/{scheme}/{authority}{path}{?query}` for a DASH upstream URL.
pub(crate) fn dash_proxy_url(base: &str, url: &Url) -> Option<String> {
    let canonical = canonical_dash_upstream_url(url)?;
    let (scheme, rest) = canonical.split_once("://")?;
    Some(format!("{base}/d/{scheme}/{rest}"))
}

/// Parses an incoming loopback target `/{session_id}/d/{scheme}/{authority}{path}{?query}`.
///
/// Returns `Err(404)` when the path structure is missing and `Err(403)` when the scheme or
/// authority is disallowed or malformed.
pub(crate) fn parse_dash_route(raw_target: &str, session_id: &str) -> Result<DashRoute, u16> {
    let prefix = format!("/{session_id}/d/");
    let Some(rest) = raw_target.strip_prefix(&prefix) else {
        return Err(404);
    };
    let Some((scheme_raw, after_scheme)) = rest.split_once('/') else {
        return Err(404);
    };
    let scheme = scheme_raw.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err(403);
    }

    let authority_end = after_scheme.find(['/', '?']).unwrap_or(after_scheme.len());
    let raw_authority = &after_scheme[..authority_end];
    if raw_authority.is_empty() || raw_authority.contains('@') || raw_authority.contains('\\') {
        return Err(403);
    }

    let upstream_url = format!("{scheme}://{after_scheme}");
    let parsed = Url::parse(&upstream_url).map_err(|_| 403u16)?;
    let authority = authority_of(&parsed).ok_or(403u16)?;
    // Reject authority confusion where URL parsing moved host boundaries or introduced credentials.
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(403);
    }
    let canonical_url = canonical_dash_upstream_url(&parsed).ok_or(403u16)?;

    let path_only = after_scheme[authority_end..]
        .split_once('?')
        .map_or(&after_scheme[authority_end..], |(p, _)| p);
    let is_mpd_ext = path_only.len() >= 4
        && path_only.as_bytes()[path_only.len() - 4..].eq_ignore_ascii_case(b".mpd");

    Ok(DashRoute {
        authority,
        upstream_url,
        canonical_url,
        is_mpd_ext,
    })
}

/// Rewrites absolute `http://` / `https://` `<BaseURL>` elements in a DASH MPD manifest to go
/// through `{base}/d/...`, returning the rewritten XML and any newly discovered authorities.
///
/// Relative `<BaseURL>` values are left untouched so FFmpeg resolves them naturally against the
/// loopback manifest URL. XML comments (`<!-- ... -->`) are preserved verbatim.
pub(crate) fn rewrite_dash_base_urls(xml: &str, base: &str) -> (String, Vec<String>) {
    let mut out = String::with_capacity(xml.len() + 128);
    let mut hosts = Vec::new();
    let mut cursor = 0usize;

    while cursor < xml.len() {
        let rest = &xml[cursor..];
        let Some(lt_rel) = rest.find('<') else {
            out.push_str(rest);
            break;
        };
        let lt = cursor + lt_rel;
        out.push_str(&xml[cursor..lt]);

        // Preserve XML comments untouched.
        if xml[lt..].starts_with("<!--") {
            if let Some(end_rel) = xml[lt + 4..].find("-->") {
                let comment_end = lt + 4 + end_rel + 3;
                out.push_str(&xml[lt..comment_end]);
                cursor = comment_end;
                continue;
            }
            out.push_str(&xml[lt..]);
            break;
        }

        // Match `<BaseURL` (case-insensitive) followed by whitespace or `>`.
        if let Some(after_tag) = strip_ascii_ci_prefix(&xml[lt..], "<baseurl")
            && after_tag
                .as_bytes()
                .first()
                .is_some_and(|&b| b == b'>' || b.is_ascii_whitespace())
            && let Some(open_end_rel) = after_tag.find('>')
        {
            let open_tag_end = lt + "<baseurl".len() + open_end_rel + 1;
            let open_tag = &xml[lt..open_tag_end];
            // Self-closing `<BaseURL .../>` has no text body to rewrite.
            if !open_tag.ends_with("/>")
                && let Some((close_rel, close_len)) =
                    find_closing_tag_ci(&xml[open_tag_end..], "</baseurl>")
            {
                let close_start = open_tag_end + close_rel;
                let close_end = close_start + close_len;
                let raw_inner = &xml[open_tag_end..close_start];
                let trimmed = raw_inner.trim();
                let unescaped = unescape_xml_entities(trimmed);
                if (strip_ascii_ci_prefix(&unescaped, "http://").is_some()
                    || strip_ascii_ci_prefix(&unescaped, "https://").is_some())
                    && let Ok(target) = Url::parse(&unescaped)
                    && let Some(auth) = authority_of(&target)
                    && let Some(proxied) = dash_proxy_url(base, &target)
                {
                    hosts.push(auth);
                    out.push_str(open_tag);
                    out.push_str(&escape_xml_text(&proxied));
                    out.push_str(&xml[close_start..close_end]);
                    cursor = close_end;
                    continue;
                }
            }
        }

        out.push('<');
        cursor = lt + 1;
    }

    (out, hosts)
}

fn strip_ascii_ci_prefix<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    if s.len() >= prefix.len() && s.is_char_boundary(prefix.len()) {
        s[..prefix.len()]
            .eq_ignore_ascii_case(prefix)
            .then_some(&s[prefix.len()..])
    } else {
        None
    }
}

fn find_closing_tag_ci(haystack: &str, needle: &str) -> Option<(usize, usize)> {
    let needle_bytes = needle.as_bytes();
    let bytes = haystack.as_bytes();
    if bytes.len() < needle_bytes.len() {
        return None;
    }
    for i in 0..=bytes.len() - needle_bytes.len() {
        if bytes[i] == b'<' && bytes[i..i + needle_bytes.len()].eq_ignore_ascii_case(needle_bytes) {
            return Some((i, needle_bytes.len()));
        }
    }
    None
}

fn unescape_xml_entities(text: &str) -> String {
    if !text.contains('&') {
        return text.to_owned();
    }
    text.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
}

fn escape_xml_text(text: &str) -> String {
    if !text.contains(['&', '<', '>']) {
        return text.to_owned();
    }
    let mut out = String::with_capacity(text.len() + 16);
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}
