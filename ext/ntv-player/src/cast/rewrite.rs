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
            write_target(&origin, base, route, line, &mut out, &mut targets);
        } else if !rewrite_uri_attr(line, &origin, base, route, &mut out, &mut targets) {
            out.push_str(line);
        }
        out.push('\n');
    }
    Rewritten {
        playlist: out,
        targets,
    }
}

/// Resolves `raw` against `origin` and appends either the absolute or proxied URL to `out`.
fn write_target(
    origin: &Url,
    base: &str,
    route: Option<Route>,
    raw: &str,
    out: &mut String,
    targets: &mut Vec<(Route, String)>,
) {
    let Ok(abs) = origin.join(raw.trim()) else {
        out.push_str(raw.trim());
        return;
    };
    if let Some(route) = route {
        out.push_str(&proxied(base, route, abs.as_str()));
        targets.push((route, String::from(abs)));
    } else {
        out.push_str(abs.as_str());
    }
}

/// A proxy URL: `{base}/{path}?u=<encoded url>`. A space is encoded as `%20` rather than `+` because Android's `Uri.getQueryParameter` does not turn `+` back into a space
/// (a `+` in the original URL is itself encoded as `%2B`, so a `+` in the output only ever means a space).
pub(crate) fn proxied(base: &str, route: Route, url: &str) -> String {
    let encoded: String = form_urlencoded::byte_serialize(url.as_bytes()).collect();
    format!("{base}/{}?u={}", route.path(), encoded.replace('+', "%20"))
}

/// Rewrites the `URI="..."` attribute in a tag (`#EXT-X-KEY`, `#EXT-X-MAP`, `#EXT-X-MEDIA`, etc.) into `out`; returns `false` when untouched.
fn rewrite_uri_attr(
    line: &str,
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
    out.push_str(&line[..start]);
    write_target(origin, base, route, uri, out, targets);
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
