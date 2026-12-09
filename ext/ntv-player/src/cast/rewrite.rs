//! Rewrites the HLS playlist handed to the TV (through the casting proxy on the phone).
//!
//! - A multi-bitrate master playlist: each bitrate's media playlist (and the audio and subtitle playlists of `#EXT-X-MEDIA`) becomes a proxy URL so the ads can be stripped in the proxy;
//! - a media playlist: ads are stripped first ([`crate::ads::strip`]) and then the segments, keys and initialization segments become absolute URLs.
//!   **Direct** (the default) has the TV fetch segments straight from the CDN so the phone only hands over a small playlist;
//!   **Relayed** (headers are needed, or the episode is downloaded locally) sends the segments through the proxy too, the phone fetching them with the headers (or reading them from the download cache) and passing them on to the TV.
//!
//! The proxy paths: `{base}/m?u=<url>` is a playlist and `{base}/s?u=<url>` a segment (`base` being `http://phone IP:port/session`).
//! Rewriting also hands back the proxy URLs written into the playlist ([`Rewritten::targets`]): the proxy only allows those and this episode's own URL,
//! so a device that learns the session URL cannot use the phone (with this episode's headers) to reach anywhere else.

use url::Url;

/// The proxy's two paths.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Route {
    /// `m`: a playlist, fetched and rewritten by the proxy before being handed out.
    List,
    /// `s`: a segment, key, initialization segment or whole file relayed unchanged by the proxy.
    Relay,
}

impl Route {
    /// The path name in the proxy URL.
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

/// Rewrites a playlist. `url` is its original URL, `base` the proxy session prefix and `relay` whether segments go through the proxy too.
pub(crate) fn rewrite(url: &str, text: &str, base: &str, relay: bool) -> Rewritten {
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
    // The sub-playlists of a master playlist always go through the proxy (for ad stripping) while a media playlist's segments follow `relay`
    let route = if master {
        Some(Route::List)
    } else {
        relay.then_some(Route::Relay)
    };

    let resolver = FastResolver::new(&origin, base, route);
    let mut targets = if route.is_some() {
        Vec::with_capacity(text.len() / 40)
    } else {
        Vec::new()
    };
    let extra = if route.is_some() {
        text.len() * 2
    } else {
        text.len() / 2
    };
    let mut out = String::with_capacity(text.len() + extra);

    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if line.as_bytes()[0] != b'#' {
            resolver.write_target(line, &mut out, &mut targets);
        } else if line.starts_with("#EXTINF:") {
            // Fast path: `#EXTINF:` lines never carry a URI="..." attribute
            out.push_str(line);
        } else if !rewrite_uri_attr(line, &resolver, &mut out, &mut targets) {
            out.push_str(line);
        }
        out.push('\n');
    }
    Rewritten {
        playlist: out,
        targets,
    }
}

/// Precomputed origin and proxy prefixes for fast-path relative URL resolution without per-segment WHATWG URL parsing.
struct FastResolver<'a> {
    origin: &'a Url,
    base: &'a str,
    route: Option<Route>,
    /// Normalized `scheme://host[:port]` (empty for cannot-be-a-base URLs).
    origin_root: String,
    /// Normalized `scheme://host[:port]/dir/` ending with `/`.
    origin_dir: String,
    /// `{base}/{route}?u=` prefix when proxying.
    proxy_prefix: String,
    /// `{base}/{route}?u={encoded origin_root}` when proxying.
    proxy_root_prefix: String,
    /// `{base}/{route}?u={encoded origin_dir}` when proxying.
    proxy_dir_prefix: String,
}

impl<'a> FastResolver<'a> {
    fn new(origin: &'a Url, base: &'a str, route: Option<Route>) -> Self {
        let mut origin_root = String::new();
        let mut origin_dir = String::new();
        if !origin.cannot_be_a_base() {
            let full = origin.as_str();
            let path_start = full
                .find("://")
                .map(|i| {
                    let rest = &full[i + 3..];
                    i + 3 + rest.find(['/', '?', '#']).unwrap_or(rest.len())
                })
                .unwrap_or(full.len());
            origin_root.push_str(&full[..path_start]);
            let without_query = full.find(['?', '#']).map_or(full, |i| &full[..i]);
            if let Some(slash) = without_query[path_start..].rfind('/') {
                origin_dir.push_str(&without_query[..path_start + slash + 1]);
            } else {
                origin_dir.push_str(&origin_root);
                origin_dir.push('/');
            }
        }
        let mut proxy_prefix = String::new();
        let mut proxy_root_prefix = String::new();
        let mut proxy_dir_prefix = String::new();
        if let Some(r) = route {
            proxy_prefix.reserve(base.len() + 6);
            proxy_prefix.push_str(base);
            proxy_prefix.push('/');
            proxy_prefix.push_str(r.path());
            proxy_prefix.push_str("?u=");

            proxy_root_prefix.reserve(proxy_prefix.len() + origin_root.len() * 2);
            proxy_root_prefix.push_str(&proxy_prefix);
            push_encoded_url(&mut proxy_root_prefix, &origin_root);

            proxy_dir_prefix.reserve(proxy_prefix.len() + origin_dir.len() * 2);
            proxy_dir_prefix.push_str(&proxy_prefix);
            push_encoded_url(&mut proxy_dir_prefix, &origin_dir);
        }
        Self {
            origin,
            base,
            route,
            origin_root,
            origin_dir,
            proxy_prefix,
            proxy_root_prefix,
            proxy_dir_prefix,
        }
    }

    /// Resolves `raw` and appends either the absolute URL or proxy URL directly to `out`, pushing into `targets` when proxying.
    #[inline]
    fn write_target(&self, raw: &str, out: &mut String, targets: &mut Vec<(Route, String)>) {
        let raw = raw.trim();
        if !self.origin_dir.is_empty() {
            match classify_relative(raw) {
                RelKind::SafeSimple => {
                    // Ultra-fast path: segment name has no chars needing percent-encoding (e.g. `0000101.ts`, `75f54b...ts`)
                    if let Some(route) = self.route {
                        out.push_str(&self.proxy_dir_prefix);
                        out.push_str(raw);
                        let mut abs = String::with_capacity(self.origin_dir.len() + raw.len());
                        abs.push_str(&self.origin_dir);
                        abs.push_str(raw);
                        targets.push((route, abs));
                    } else {
                        out.push_str(&self.origin_dir);
                        out.push_str(raw);
                    }
                    return;
                }
                RelKind::Simple => {
                    if let Some(route) = self.route {
                        out.push_str(&self.proxy_dir_prefix);
                        push_encoded_url(out, raw);
                        let mut abs = String::with_capacity(self.origin_dir.len() + raw.len());
                        abs.push_str(&self.origin_dir);
                        abs.push_str(raw);
                        targets.push((route, abs));
                    } else {
                        out.push_str(&self.origin_dir);
                        out.push_str(raw);
                    }
                    return;
                }
                RelKind::Complex => {}
            }
        }
        if !self.origin_root.is_empty() && is_simple_root_relative(raw) {
            if let Some(route) = self.route {
                out.push_str(&self.proxy_root_prefix);
                push_encoded_url(out, raw);
                let mut abs = String::with_capacity(self.origin_root.len() + raw.len());
                abs.push_str(&self.origin_root);
                abs.push_str(raw);
                targets.push((route, abs));
            } else {
                out.push_str(&self.origin_root);
                out.push_str(raw);
            }
            return;
        }
        // Fallback: full WHATWG URL join for absolute URLs, `//scheme-relative`, dot segments (`../`), or non-ASCII paths
        let Ok(abs) = self.origin.join(raw) else {
            out.push_str(raw);
            return;
        };
        let Some(route) = self.route else {
            out.push_str(abs.as_str());
            return;
        };
        if self.proxy_prefix.is_empty() {
            out.push_str(&proxied(self.base, route, abs.as_str()));
        } else {
            out.push_str(&self.proxy_prefix);
            push_encoded_url(out, abs.as_str());
        }
        targets.push((route, String::from(abs)));
    }
}

#[derive(Clone, Copy)]
enum RelKind {
    /// Simple relative path whose bytes are all query-safe (`*-.0-9A-Z_a-z`): needs neither URL join nor percent-encoding.
    SafeSimple,
    /// Simple relative path needing percent-encoding (e.g., contains `/` or `?`).
    Simple,
    /// Needs full `Url::join` normalization.
    Complex,
}

/// Classifies a relative path in a single byte scan.
#[inline]
fn classify_relative(s: &str) -> RelKind {
    let bytes = s.as_bytes();
    if bytes.is_empty() {
        return RelKind::Complex;
    }
    let first = bytes[0];
    if first == b'/' || first == b'?' || first == b'#' || first == b'.' {
        return RelKind::Complex;
    }
    let mut all_query_safe = true;
    let mut saw_slash = false;
    for (i, &b) in bytes.iter().enumerate() {
        if matches!(b, b'*' | b'-' | b'.' | b'0'..=b'9' | b'A'..=b'Z' | b'_' | b'a'..=b'z') {
            continue;
        }
        all_query_safe = false;
        if b <= 0x20 || b >= 0x7f || b == b'\\' || b == b'<' || b == b'>' || b == b'"' || b == b'`'
        {
            return RelKind::Complex;
        }
        if b == b':' && !saw_slash {
            return RelKind::Complex;
        }
        if b == b'/' {
            saw_slash = true;
            if bytes.get(i + 1) == Some(&b'.') {
                return RelKind::Complex;
            }
        }
        if b == b'?' || b == b'#' {
            return if bytes[i + 1..]
                .iter()
                .all(|&c| c > 0x20 && c < 0x7f && c != b'<' && c != b'>' && c != b'"' && c != b'`')
            {
                RelKind::Simple
            } else {
                RelKind::Complex
            };
        }
    }
    if all_query_safe {
        RelKind::SafeSimple
    } else {
        RelKind::Simple
    }
}

/// Simple root-relative path (`/a/b.ts`) without `//`, dot segments, spaces or non-ASCII.
#[inline]
fn is_simple_root_relative(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() < 2 || bytes[0] != b'/' || bytes[1] == b'/' {
        return false;
    }
    for (i, &b) in bytes.iter().enumerate() {
        if b <= 0x20 || b >= 0x7f || b == b'\\' || b == b'<' || b == b'>' || b == b'"' || b == b'`'
        {
            return false;
        }
        if b == b'/' && bytes.get(i + 1) == Some(&b'.') {
            return false;
        }
        if b == b'?' || b == b'#' {
            return bytes[i + 1..].iter().all(|&c| {
                c > 0x20 && c < 0x7f && c != b'<' && c != b'>' && c != b'"' && c != b'`'
            });
        }
    }
    true
}

/// Zero-allocation streaming URL query percent-encoder matching `form_urlencoded::byte_serialize` with spaces as `%20`.
#[inline]
fn push_encoded_url(out: &mut String, input: &str) {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let bytes = input.as_bytes();
    let mut start = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        let safe = matches!(b, b'*' | b'-' | b'.' | b'0'..=b'9' | b'A'..=b'Z' | b'_' | b'a'..=b'z');
        if !safe {
            if start < i {
                out.push_str(&input[start..i]);
            }
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0F) as usize] as char);
            start = i + 1;
        }
    }
    if start < bytes.len() {
        out.push_str(&input[start..]);
    }
}

/// A proxy URL: `{base}/{path}?u=<encoded url>`. A space is encoded as `%20` rather than `+` because Android's `Uri.getQueryParameter` does not turn `+` back into a space
/// (a `+` in the original URL is itself encoded as `%2B`, so a `+` in the output only ever means a space).
pub(crate) fn proxied(base: &str, route: Route, url: &str) -> String {
    let mut out = String::with_capacity(base.len() + 6 + url.len() * 2);
    out.push_str(base);
    out.push('/');
    out.push_str(route.path());
    out.push_str("?u=");
    push_encoded_url(&mut out, url);
    out
}

/// Rewrites the `URI="..."` attribute in a tag (`#EXT-X-KEY`, `#EXT-X-MAP`, `#EXT-X-MEDIA` and so on) directly into `out`; returns `false` when no rewrite was needed.
fn rewrite_uri_attr(
    line: &str,
    resolver: &FastResolver<'_>,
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
    // With the key method NONE there is no URL to change; data: and other non-http ones are left as they are
    if uri.is_empty() || uri.starts_with("data:") || uri.starts_with("skd:") {
        return false;
    }
    out.push_str(&line[..start]);
    resolver.write_target(uri, out, targets);
    out.push_str(&line[start + len..]);
    true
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
                "{BASE}/m?u=https%3A%2F%2Fcdn.a.com%2Fv%2F1%2F2000k%2Fhls%2Findex.m3u8\n"
            )),
            "{out}"
        );
        assert!(
            out.contains(&format!(
                "URI=\"{BASE}/m?u=https%3A%2F%2Fcdn.a.com%2Fv%2F1%2Faudio%2Fzh.m3u8\""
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
        let media = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.key\"\n#EXTINF:4,\nseg0.ts\n#EXTINF:4,\n/abs/seg1.ts\n#EXT-X-ENDLIST\n";
        let url = "http://cdn.b.com/x/y/index.m3u8";
        let direct = rewrite(url, media, BASE, false);
        // Direct: the TV fetches by itself and there are no proxy URLs to allow
        assert!(direct.targets.is_empty());
        let direct = direct.playlist;
        assert!(direct.contains("\nhttp://cdn.b.com/x/y/seg0.ts\n"));
        assert!(direct.contains("\nhttp://cdn.b.com/abs/seg1.ts\n"));
        assert!(direct.contains("URI=\"http://cdn.b.com/x/y/key.key\""));
        let Rewritten {
            playlist: relay,
            targets,
        } = rewrite(url, media, BASE, true);
        assert_eq!(
            targets,
            [
                "http://cdn.b.com/x/y/key.key",
                "http://cdn.b.com/x/y/seg0.ts",
                "http://cdn.b.com/abs/seg1.ts"
            ]
            .map(|u| (Route::Relay, u.to_owned()))
        );
        assert!(relay.contains(&format!(
            "\n{BASE}/s?u=http%3A%2F%2Fcdn.b.com%2Fx%2Fy%2Fseg0.ts\n"
        )));
        assert!(relay.contains(&format!(
            "URI=\"{BASE}/s?u=http%3A%2F%2Fcdn.b.com%2Fx%2Fy%2Fkey.key\""
        )));
        assert!(relay.contains("#EXT-X-ENDLIST"));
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
            proxied(BASE, Route::Relay, "http://a/b c+d.ts?x=1&y=2"),
            format!("{BASE}/s?u=http%3A%2F%2Fa%2Fb%20c%2Bd.ts%3Fx%3D1%26y%3D2")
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
        let origin = Url::parse("https://a.com/v/index.m3u8").unwrap();
        let resolver = FastResolver::new(&origin, BASE, None);
        let mut out = String::new();
        let mut targets = Vec::new();
        let line = "#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://abc\"";
        assert!(!rewrite_uri_attr(line, &resolver, &mut out, &mut targets));
    }

    #[test]
    fn scheme_without_slashes_uses_url_join() {
        let media = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd:abc\"\n#EXTINF:4,\nhttp:seg0.ts\n#EXTINF:4,\nsub/12:30.ts\n#EXT-X-ENDLIST\n";
        let url = "http://cdn.b.com/x/y/index.m3u8";
        let out = rewrite(url, media, BASE, false).playlist;
        // Same-scheme relative URL (`http:seg0.ts`) must resolve via Url::join to `/x/y/seg0.ts`, not `/x/y/http:seg0.ts`.
        assert!(out.contains("\nhttp://cdn.b.com/x/y/seg0.ts\n"), "{out}");
        assert!(!out.contains("http:seg0.ts"), "{out}");
        // Non-http scheme without `//` (`skd:abc`) must be kept unmodified.
        assert!(out.contains("URI=\"skd:abc\""), "{out}");
        // Colon after `/` is part of a normal relative path.
        assert!(
            out.contains("\nhttp://cdn.b.com/x/y/sub/12:30.ts\n"),
            "{out}"
        );
    }
}
