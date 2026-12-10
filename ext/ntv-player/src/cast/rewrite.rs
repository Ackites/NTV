//! Rewrites the HLS playlist handed to the TV (through the casting proxy on the phone).
//!
//! - A multi-bitrate master playlist: each bitrate's media playlist (and the audio and subtitle playlists of `#EXT-X-MEDIA`) becomes a proxy URL so the ads can be stripped in the proxy;
//! - a media playlist: ads are stripped first ([`crate::ads::strip`]) and then the segments, keys and initialization segments become absolute URLs.
//!   **Direct** (the default) has the TV fetch segments straight from the CDN so the phone only hands over a small playlist;
//!   **Relayed** (headers are needed, or the episode is downloaded locally) sends the segments through the proxy too, the phone fetching them with the headers (or reading them from the download cache) and passing them on to the TV.
//!
//! The proxy paths carry container extensions (`{base}/m.m3u8?u=<url>` for playlists and `{base}/s.<ext>?u=<url>` for segments, keys, init maps, or single files, where `base` is `http://phone IP:port/session`)
//! so DLNA renderers that sniff path extensions identify the format cleanly.
//! Rewriting also hands back the proxy URLs written into the playlist ([`Rewritten::targets`]): the proxy only allows those and this episode's own URL,
//! so a device that learns the session URL cannot use the phone (with this episode's headers) to reach anywhere else.
//!
//! When resolving targets that go back through the proxy (and therefore look up Media3's `SimpleCache`), RFC 3986 string resolution matching Media3's `UriUtil.resolve` is used
//! so non-ASCII UTF-8 paths, explicit default ports (`:80`/`:443`), and uppercase hostnames keep the exact cache key `HlsDownloader` wrote.

use url::Url;

/// The proxy's two canonical routes (matching the allow-list prefix in Java `CastProxy`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Route {
    /// `m`: a playlist, fetched and rewritten by the proxy before being handed out.
    List,
    /// `s`: a segment, key, initialization segment or whole file relayed unchanged by the proxy.
    Relay,
}

impl Route {
    /// The canonical route name in `CastProxy`'s allow-list (`m` or `s`).
    pub(crate) fn path(self) -> &'static str {
        match self {
            Self::List => "m",
            Self::Relay => "s",
        }
    }
}

/// The result of rewriting.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Rewritten {
    /// The playlist handed to the TV.
    pub(crate) playlist: String,
    /// The original URLs written into the playlist as proxy ones, in order of appearance: the sub-playlists of a master playlist plus, when relaying, the segments, keys and initialization segments.
    pub(crate) targets: Vec<(Route, String)>,
}

/// Rewrites a playlist. `url` is its effective (post-redirect) URL, `base` the proxy session prefix and `relay` whether segments go through the proxy too.
pub(crate) fn rewrite(url: &str, text: &str, base: &str, relay: bool) -> Rewritten {
    let url = url.trim();
    let Ok(origin) = Url::parse(url) else {
        return Rewritten {
            playlist: text.to_owned(),
            targets: Vec::new(),
        };
    };
    let master = text.contains("#EXT-X-STREAM-INF");
    let stripped;
    let text = if master {
        text
    } else {
        stripped = crate::ads::strip(url, text).map(|s| s.playlist);
        stripped.as_deref().unwrap_or(text)
    };
    // Sub-playlists of a master playlist always go through the proxy (for ad stripping) while media segments follow `relay`.
    let route = if master {
        Some(Route::List)
    } else {
        relay.then_some(Route::Relay)
    };

    let mut targets = Vec::new();
    let mut out = String::with_capacity(text.len() + text.len() / 2);

    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if !line.starts_with('#') {
            write_target(
                url,
                &origin,
                base,
                route,
                None,
                line,
                &mut out,
                &mut targets,
            );
        } else if !rewrite_uri_attr(line, url, &origin, base, route, &mut out, &mut targets) {
            out.push_str(line);
        }
        out.push('\n');
    }
    Rewritten {
        playlist: out,
        targets,
    }
}

/// Resolves `raw` against `base_url` / `origin` and appends either the absolute or proxied URL to `out`.
///
/// Proxied URLs (`route.is_some()`) resolve with Media3-compatible RFC 3986 resolution ([`resolve_rfc3986`]) so cache keys match `HlsDownloader` bit-for-bit;
/// direct CDN URLs (`route.is_none()`) resolve with WHATWG [`Url::join`] so non-ASCII paths and spaces are percent-encoded for TV HTTP clients.
#[allow(clippy::too_many_arguments)]
fn write_target(
    base_url: &str,
    origin: &Url,
    base: &str,
    route: Option<Route>,
    tag_ext: Option<&str>,
    raw: &str,
    out: &mut String,
    targets: &mut Vec<(Route, String)>,
) {
    let raw = raw.trim();
    if let Some(route) = route {
        let abs = resolve_rfc3986(base_url, origin.scheme(), raw);
        let ext = match route {
            Route::List => "m3u8",
            Route::Relay => tag_ext.unwrap_or_else(|| hls_relay_ext(&abs)),
        };
        out.push_str(&proxied(base, route, ext, &abs));
        targets.push((route, abs));
    } else if let Ok(abs) = origin.join(raw) {
        out.push_str(abs.as_str());
    } else {
        out.push_str(raw);
    }
}

/// A proxy URL with a clean file extension: `{base}/{route}.{ext}?u=<encoded url>`.
/// A space is encoded as `%20` rather than `+` because Android's `Uri.getQueryParameter` does not turn `+` back into a space
/// (a `+` in the original URL is itself encoded as `%2B`, so a `+` in the output only ever means a space).
pub(crate) fn proxied(base: &str, route: Route, ext: &str, url: &str) -> String {
    let encoded: String = form_urlencoded::byte_serialize(url.as_bytes()).collect();
    let suffix = if ext.is_empty() {
        route.path().to_owned()
    } else {
        format!("{}.{ext}", route.path())
    };
    format!("{base}/{suffix}?u={}", encoded.replace('+', "%20"))
}

/// Picks a clean path extension for a relayed HLS resource (segment or map); disguised/extensionless segments default to `ts`.
fn hls_relay_ext(url: &str) -> &'static str {
    let path = url.split(['?', '#']).next().unwrap_or(url);
    let lower = path.rsplit('/').next().unwrap_or("");
    let Some((_, ext)) = lower.rsplit_once('.') else {
        return "ts";
    };
    if ext.eq_ignore_ascii_case("ts")
        || ext.eq_ignore_ascii_case("m2ts")
        || ext.eq_ignore_ascii_case("mts")
    {
        "ts"
    } else if ext.eq_ignore_ascii_case("m4s") {
        "m4s"
    } else if ext.eq_ignore_ascii_case("mp4") || ext.eq_ignore_ascii_case("m4v") {
        "mp4"
    } else if ext.eq_ignore_ascii_case("aac") {
        "aac"
    } else if ext.eq_ignore_ascii_case("m4a") {
        "m4a"
    } else if ext.eq_ignore_ascii_case("vtt") {
        "vtt"
    } else if ext.eq_ignore_ascii_case("key") {
        "key"
    } else {
        // Resource sites frequently disguise TS segments as .jpg/.png/.html; expose .ts to the TV.
        "ts"
    }
}

/// Rewrites the `URI="..."` attribute in a tag (`#EXT-X-KEY`, `#EXT-X-MAP`, `#EXT-X-MEDIA`, etc.) into `out`; returns `false` when untouched.
fn rewrite_uri_attr(
    line: &str,
    base_url: &str,
    origin: &Url,
    base: &str,
    route: Option<Route>,
    out: &mut String,
    targets: &mut Vec<(Route, String)>,
) -> bool {
    let Some(idx) = line.find("URI=\"") else {
        return false;
    };
    let start = idx + "URI=\"".len();
    let Some(len) = line[start..].find('"') else {
        return false;
    };
    let uri = &line[start..start + len];
    // With key method NONE there is no URL to change; data: and skd: are kept as-is.
    if uri.is_empty() || uri.starts_with("data:") || uri.starts_with("skd:") {
        return false;
    }
    let tag_ext = if line.starts_with("#EXT-X-KEY") {
        Some("key")
    } else if line.starts_with("#EXT-X-MAP") {
        Some("mp4")
    } else {
        None
    };
    out.push_str(&line[..start]);
    write_target(base_url, origin, base, route, tag_ext, uri, out, targets);
    out.push_str(&line[start + len..]);
    true
}

/// Resolves `reference` against `base_url` using RFC 3986 string resolution matching Media3's `UriUtil.resolve`
/// (preserving raw UTF-8, spaces, explicit default ports `:80`/`:443`, and host casing so `SimpleCache` keys match `HlsDownloader` bit-for-bit).
/// Same-scheme relative references without `//` (e.g. `http:seg0.ts` against `http://...`) are stripped to relative paths first.
pub(crate) fn resolve_rfc3986(base_url: &str, base_scheme: &str, reference: &str) -> String {
    // Same-scheme relative URL (`http:seg0.ts` against `http://...`) behaves as a relative path.
    let reference = strip_same_scheme_relative(base_scheme, reference);
    let ref_idx = uri_indices(reference);
    if ref_idx.scheme_colon.is_some() {
        let mut buf = reference.to_owned();
        remove_dot_segments(&mut buf, ref_idx.path, ref_idx.query);
        return buf;
    }
    let base_idx = uri_indices(base_url);
    // Fragment-only reference (`#foo`) or empty reference.
    if ref_idx.fragment == 0 {
        let mut buf = String::with_capacity(base_idx.fragment + reference.len());
        buf.push_str(&base_url[..base_idx.fragment]);
        buf.push_str(reference);
        return buf;
    }
    // Query-only reference (`?a=1`).
    if ref_idx.query == 0 {
        let mut buf = String::with_capacity(base_idx.query + reference.len());
        buf.push_str(&base_url[..base_idx.query]);
        buf.push_str(reference);
        return buf;
    }
    // Network-path reference (`//host/path`).
    if ref_idx.path != 0 {
        let base_limit = base_idx.scheme_colon.map_or(0, |c| c + 1);
        let mut buf = String::with_capacity(base_limit + reference.len());
        buf.push_str(&base_url[..base_limit]);
        buf.push_str(reference);
        remove_dot_segments(
            &mut buf,
            base_limit + ref_idx.path,
            base_limit + ref_idx.query,
        );
        return buf;
    }
    // Root-relative path (`/abs/seg.ts`).
    if reference.as_bytes().get(ref_idx.path) == Some(&b'/') {
        let mut buf = String::with_capacity(base_idx.path + reference.len());
        buf.push_str(&base_url[..base_idx.path]);
        buf.push_str(reference);
        remove_dot_segments(&mut buf, base_idx.path, base_idx.path + ref_idx.query);
        return buf;
    }
    // Base has an authority and an empty path (`http://host` + `seg.ts` -> `http://host/seg.ts`).
    if let Some(colon) = base_idx.scheme_colon
        && colon + 2 < base_idx.path
        && base_idx.path == base_idx.query
    {
        let mut buf = String::with_capacity(base_idx.path + 1 + reference.len());
        buf.push_str(&base_url[..base_idx.path]);
        buf.push('/');
        buf.push_str(reference);
        remove_dot_segments(&mut buf, base_idx.path, base_idx.path + ref_idx.query + 1);
        return buf;
    }
    // Relative path merged with base's directory.
    let last_slash = base_url[..base_idx.query].rfind('/');
    let base_limit = match last_slash {
        Some(pos) if pos >= base_idx.path => pos + 1,
        _ => base_idx.path,
    };
    let mut buf = String::with_capacity(base_limit + reference.len());
    buf.push_str(&base_url[..base_limit]);
    buf.push_str(reference);
    remove_dot_segments(&mut buf, base_idx.path, base_limit + ref_idx.query);
    buf
}

fn strip_same_scheme_relative<'a>(base_scheme: &str, reference: &'a str) -> &'a str {
    let prefix_len = base_scheme.len();
    if reference.len() > prefix_len
        && reference
            .get(..prefix_len)
            .is_some_and(|s| s.eq_ignore_ascii_case(base_scheme))
        && reference.as_bytes()[prefix_len] == b':'
        && !reference[prefix_len + 1..].starts_with("//")
    {
        &reference[prefix_len + 1..]
    } else {
        reference
    }
}

/// Byte offsets matching Media3 `UriUtil.getUriIndices` (`SCHEME_COLON`, `PATH`, `QUERY`, `FRAGMENT`).
struct UriIndices {
    scheme_colon: Option<usize>,
    path: usize,
    query: usize,
    fragment: usize,
}

fn uri_indices(uri: &str) -> UriIndices {
    if uri.is_empty() {
        return UriIndices {
            scheme_colon: None,
            path: 0,
            query: 0,
            fragment: 0,
        };
    }
    let len = uri.len();
    let fragment = uri.find('#').unwrap_or(len);
    let query = uri[..fragment].find('?').unwrap_or(fragment);
    let slash = uri[..query].find('/').unwrap_or(query);
    let scheme_colon = uri[..slash].find(':');
    let has_authority = match scheme_colon {
        Some(c) => c + 2 < query && uri.as_bytes()[c + 1] == b'/' && uri.as_bytes()[c + 2] == b'/',
        None => query >= 2 && uri.as_bytes()[0] == b'/' && uri.as_bytes()[1] == b'/',
    };
    let path = if has_authority {
        let authority_start = scheme_colon.map_or(2, |c| c + 3);
        uri[authority_start..query]
            .find('/')
            .map_or(query, |rel| authority_start + rel)
    } else {
        scheme_colon.map_or(0, |c| c + 1)
    };
    UriIndices {
        scheme_colon,
        path,
        query,
        fragment,
    }
}

/// Removes `.` and `..` path segments in `[offset, limit)` identically to Media3 `UriUtil.removeDotSegments`.
fn remove_dot_segments(buf: &mut String, mut offset: usize, mut limit: usize) {
    if offset >= limit {
        return;
    }
    if buf.as_bytes()[offset] == b'/' {
        offset += 1;
    }
    let mut seg_start = offset;
    let mut i = offset;
    while i <= limit {
        let next_start = if i == limit {
            i
        } else if buf.as_bytes()[i] == b'/' {
            i + 1
        } else {
            i += 1;
            continue;
        };
        if i == seg_start + 1 && buf.as_bytes()[seg_start] == b'.' {
            buf.drain(seg_start..next_start);
            limit -= next_start - seg_start;
            i = seg_start;
        } else if i == seg_start + 2
            && buf.as_bytes()[seg_start] == b'.'
            && buf.as_bytes()[seg_start + 1] == b'.'
        {
            let remove_from = if seg_start > offset {
                buf[offset..seg_start - 1]
                    .rfind('/')
                    .map_or(offset, |rel| offset + rel + 1)
            } else {
                offset
            };
            buf.drain(remove_from..next_start);
            limit -= next_start - remove_from;
            seg_start = remove_from;
            i = seg_start;
        } else {
            i += 1;
            seg_start = i;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &str = "http://192.168.1.5:39000/t1";

    #[test]
    fn master_playlist_variants_go_through_proxy() {
        let master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n2000k/hls/index.m3u8\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",URI=\"audio/zh.m3u8\"\n";
        let Rewritten {
            playlist: out,
            targets,
        } = rewrite("https://cdn.a.com/v/1/index.m3u8?k=1", master, BASE, false);
        assert!(
            out.contains(&format!(
                "{BASE}/m.m3u8?u=https%3A%2F%2Fcdn.a.com%2Fv%2F1%2F2000k%2Fhls%2Findex.m3u8\n"
            )),
            "{out}"
        );
        assert!(
            out.contains(&format!(
                "URI=\"{BASE}/m.m3u8?u=https%3A%2F%2Fcdn.a.com%2Fv%2F1%2Faudio%2Fzh.m3u8\""
            )),
            "{out}"
        );
        // Hands back the proxy URLs written into the playlist: the proxy only allows those
        assert_eq!(
            targets,
            [
                "https://cdn.a.com/v/1/2000k/hls/index.m3u8",
                "https://cdn.a.com/v/1/audio/zh.m3u8"
            ]
            .map(|u| (Route::List, u.to_owned()))
        );
    }

    #[test]
    fn media_playlist_segments_absolute_or_proxied() {
        let media = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.key\"\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:4,\nseg0.ts\n#EXTINF:4,\n/abs/seg1.jpg\n#EXT-X-ENDLIST\n";
        let url = "http://cdn.b.com/x/y/index.m3u8";
        let direct = rewrite(url, media, BASE, false);
        // Direct: the TV fetches by itself and there are no proxy URLs to allow
        assert!(direct.targets.is_empty());
        let direct = direct.playlist;
        assert!(direct.contains("\nhttp://cdn.b.com/x/y/seg0.ts\n"));
        assert!(direct.contains("\nhttp://cdn.b.com/abs/seg1.jpg\n"));
        assert!(direct.contains("URI=\"http://cdn.b.com/x/y/key.key\""));
        let Rewritten {
            playlist: relay,
            targets,
        } = rewrite(url, media, BASE, true);
        assert_eq!(
            targets,
            [
                "http://cdn.b.com/x/y/key.key",
                "http://cdn.b.com/x/y/init.mp4",
                "http://cdn.b.com/x/y/seg0.ts",
                "http://cdn.b.com/abs/seg1.jpg"
            ]
            .map(|u| (Route::Relay, u.to_owned()))
        );
        assert!(relay.contains(&format!(
            "\n{BASE}/s.ts?u=http%3A%2F%2Fcdn.b.com%2Fx%2Fy%2Fseg0.ts\n"
        )));
        // Disguised .jpg segment is exposed with .ts extension to the TV while preserving original URL in `?u=`.
        assert!(relay.contains(&format!(
            "\n{BASE}/s.ts?u=http%3A%2F%2Fcdn.b.com%2Fabs%2Fseg1.jpg\n"
        )));
        assert!(relay.contains(&format!(
            "URI=\"{BASE}/s.key?u=http%3A%2F%2Fcdn.b.com%2Fx%2Fy%2Fkey.key\""
        )));
        assert!(relay.contains(&format!(
            "URI=\"{BASE}/s.mp4?u=http%3A%2F%2Fcdn.b.com%2Fx%2Fy%2Finit.mp4\""
        )));
        assert!(relay.contains("#EXT-X-ENDLIST"));
    }

    #[test]
    fn relayed_hls_preserves_media3_cache_key_canonicalization() {
        let master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n第01集/index.m3u8\n";
        let master_url = "https://CDN.Example.COM:443/剧集/master.m3u8";
        let Rewritten {
            playlist: m_out,
            targets: m_targets,
        } = rewrite(master_url, master, BASE, true);
        assert_eq!(
            m_targets,
            vec![(
                Route::List,
                "https://CDN.Example.COM:443/剧集/第01集/index.m3u8".to_owned()
            )]
        );
        assert!(m_out.contains(&format!("{BASE}/m.m3u8?u=")), "{m_out}");

        let media = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\n片段 01.ts\n#EXTINF:4,\n../共享/02.ts\n#EXTINF:4,\n//OTHER.CDN:80/a/03.ts\n#EXT-X-ENDLIST\n";
        let media_url = "http://CDN.Example.COM:80/剧集/第01集/index.m3u8";
        let Rewritten { targets, .. } = rewrite(media_url, media, BASE, true);
        assert_eq!(
            targets,
            [
                "http://CDN.Example.COM:80/剧集/第01集/片段 01.ts",
                "http://CDN.Example.COM:80/剧集/共享/02.ts",
                "http://OTHER.CDN:80/a/03.ts",
            ]
            .map(|u| (Route::Relay, u.to_owned()))
        );
    }

    #[test]
    fn media_playlist_strips_ads_first() {
        let text = include_str!("../../tests/fixtures/ads/lz-164325.m3u8");
        let url = "https://v.site12.example/20261030/17659_5fa67f8e/2000k/hls/index.m3u8";
        let out = rewrite(url, text, BASE, false).playlist;
        assert!(!out.contains("84_9109598f"), "广告分片不该交给电视");
        assert!(out.contains("https://v.site12.example/20261030/17659_5fa67f8e/2000k/hls/"));
    }

    #[test]
    fn proxy_url_encoding() {
        assert_eq!(
            proxied(BASE, Route::Relay, "ts", "http://a/b c+d.ts?x=1&y=2"),
            format!("{BASE}/s.ts?u=http%3A%2F%2Fa%2Fb%20c%2Bd.ts%3Fx%3D1%26y%3D2")
        );
        assert_eq!(
            proxied(BASE, Route::List, "m3u8", "https://a/i.m3u8"),
            format!("{BASE}/m.m3u8?u=https%3A%2F%2Fa%2Fi.m3u8")
        );
    }

    #[test]
    fn non_urls_are_kept() {
        assert_eq!(
            rewrite("not a url", "#EXTM3U\nseg.ts\n", BASE, false),
            Rewritten {
                playlist: "#EXTM3U\nseg.ts\n".to_owned(),
                targets: Vec::new()
            }
        );
        let skd = "#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://abc\"\n";
        let res = rewrite("https://a.com/v/index.m3u8", skd, BASE, true);
        assert_eq!(res.playlist, skd);
        assert!(res.targets.is_empty());
    }

    #[test]
    fn scheme_without_slashes_uses_url_join() {
        let media = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd:abc\"\n#EXTINF:4,\nhttp:seg0.ts\n#EXTINF:4,\nsub/12:30.ts\n#EXT-X-ENDLIST\n";
        let url = "http://cdn.b.com/x/y/index.m3u8";
        let out = rewrite(url, media, BASE, false).playlist;
        // Same-scheme relative URL (`http:seg0.ts`) must resolve to `/x/y/seg0.ts`, not `/x/y/http:seg0.ts`.
        assert!(out.contains("\nhttp://cdn.b.com/x/y/seg0.ts\n"), "{out}");
        assert!(!out.contains("http:seg0.ts"), "{out}");
        // Non-http scheme without `//` (`skd:abc`) must be kept unmodified.
        assert!(out.contains("URI=\"skd:abc\""), "{out}");
        // Colon after `/` is part of a normal relative path.
        assert!(
            out.contains("\nhttp://cdn.b.com/x/y/sub/12:30.ts\n"),
            "{out}"
        );
        // Relayed mode resolves the same targets.
        let relayed = rewrite(url, media, BASE, true);
        assert_eq!(
            relayed.targets,
            [
                "http://cdn.b.com/x/y/seg0.ts",
                "http://cdn.b.com/x/y/sub/12:30.ts",
            ]
            .map(|u| (Route::Relay, u.to_owned()))
        );
    }

    #[test]
    fn rfc3986_resolution_edge_cases() {
        // Base with authority and empty path, query/fragment references, dot segments climbing past root.
        assert_eq!(
            resolve_rfc3986("http://HOST:80", "http", "seg.ts"),
            "http://HOST:80/seg.ts"
        );
        assert_eq!(
            resolve_rfc3986(
                "https://CDN.Example:443/a/b/index.m3u8?k=1#top",
                "https",
                ""
            ),
            "https://CDN.Example:443/a/b/index.m3u8?k=1"
        );
        assert_eq!(
            resolve_rfc3986(
                "https://CDN.Example:443/a/b/index.m3u8?k=1",
                "https",
                "?k=2"
            ),
            "https://CDN.Example:443/a/b/index.m3u8?k=2"
        );
        assert_eq!(
            resolve_rfc3986(
                "https://CDN.Example:443/a/b/index.m3u8",
                "https",
                "././../../c/d.m4s"
            ),
            "https://CDN.Example:443/c/d.m4s"
        );
        assert_eq!(
            resolve_rfc3986(
                "https://CDN.Example:443/a/b/index.m3u8",
                "https",
                "HTTPs:seg.ts"
            ),
            "https://CDN.Example:443/a/b/seg.ts"
        );
    }
}
