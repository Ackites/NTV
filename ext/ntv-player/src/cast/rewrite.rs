//! Rewrites the HLS playlist handed to the TV (through the casting proxy on the phone).
//!
//! - A multi-bitrate master playlist: each bitrate's media playlist (and the audio and subtitle playlists of `#EXT-X-MEDIA`) becomes a proxy URL so the ads can be stripped in the proxy;
//! - a media playlist: ads are stripped first ([`crate::ads::strip`]) and then the segments, keys and initialization segments become absolute URLs.
//!   **Direct** (the default) has the TV fetch segments straight from the CDN so the phone only hands over a small playlist;
//!   **Relayed** (headers are needed, or the episode is downloaded locally) sends the segments through the proxy too, the phone fetching them with the headers (or reading them from the download cache) and passing them on to the TV.
//!
//! The proxy paths: `{base}/m?u=<url>` is a playlist and `{base}/s?u=<url>` a segment (`base` being `http://phone IP:port/session`).

use url::Url;

/// Rewrites a playlist. `url` is its original URL, `base` the proxy session prefix and `relay` whether segments go through the proxy too.
pub(crate) fn rewrite(url: &str, text: &str, base: &str, relay: bool) -> String {
    let Ok(origin) = Url::parse(url) else {
        return text.to_owned();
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
    let target = |raw: &str| -> String {
        let Ok(abs) = origin.join(raw.trim()) else {
            return raw.to_owned();
        };
        if master {
            proxied(base, "m", abs.as_str())
        } else if relay {
            proxied(base, "s", abs.as_str())
        } else {
            abs.into()
        }
    };
    let mut out = String::with_capacity(text.len() + text.len() / 2);
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if !line.starts_with('#') {
            out.push_str(&target(line));
        } else if let Some(rewritten) = rewrite_uri_attr(line, &target) {
            out.push_str(&rewritten);
        } else {
            out.push_str(line);
        }
        out.push('\n');
    }
    out
}

/// (a `+` in the original URL is itself encoded as `%2B`, so a `+` in the output only ever means a space).
pub(crate) fn proxied(base: &str, kind: &str, url: &str) -> String {
    let encoded: String = form_urlencoded::byte_serialize(url.as_bytes()).collect();
    format!("{base}/{kind}?u={}", encoded.replace('+', "%20"))
}

/// Turns the `URI="..."` in a tag (`#EXT-X-KEY`, `#EXT-X-MAP`, `#EXT-X-MEDIA` and so on) into the URL `target` gives; `None` without one.
fn rewrite_uri_attr(line: &str, target: &impl Fn(&str) -> String) -> Option<String> {
    let start = line.find("URI=\"")? + "URI=\"".len();
    let len = line[start..].find('"')?;
    let uri = &line[start..start + len];
    // With the key method NONE there is no URL to change; data: and other non-http ones are left as they are
    if uri.is_empty() || uri.starts_with("data:") || uri.starts_with("skd:") {
        return None;
    }
    Some(format!(
        "{}{}{}",
        &line[..start],
        target(uri),
        &line[start + len..]
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &str = "http://192.168.1.5:39000/t1";

    #[test]
    fn 主列表的子列表走代理() {
        let master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n2000k/hls/index.m3u8\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",URI=\"audio/zh.m3u8\"\n";
        let out = rewrite("https://cdn.a.com/v/1/index.m3u8?k=1", master, BASE, false);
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
    }

    #[test]
    fn 媒体列表_直连时分片换成绝对地址_中转时走代理() {
        let media = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.key\"\n#EXTINF:4,\nseg0.ts\n#EXTINF:4,\n/abs/seg1.ts\n#EXT-X-ENDLIST\n";
        let url = "http://cdn.b.com/x/y/index.m3u8";
        let direct = rewrite(url, media, BASE, false);
        assert!(direct.contains("\nhttp://cdn.b.com/x/y/seg0.ts\n"));
        assert!(direct.contains("\nhttp://cdn.b.com/abs/seg1.ts\n"));
        assert!(direct.contains("URI=\"http://cdn.b.com/x/y/key.key\""));
        let relay = rewrite(url, media, BASE, true);
        assert!(relay.contains(&format!(
            "\n{BASE}/s?u=http%3A%2F%2Fcdn.b.com%2Fx%2Fy%2Fseg0.ts\n"
        )));
        assert!(relay.contains(&format!(
            "URI=\"{BASE}/s?u=http%3A%2F%2Fcdn.b.com%2Fx%2Fy%2Fkey.key\""
        )));
        assert!(relay.contains("#EXT-X-ENDLIST"));
    }

    #[test]
    fn 媒体列表先去广告() {
        let text = include_str!("../../tests/fixtures/ads/lz-164325.m3u8");
        let url = "https://v.cdnlz28.com/20261030/17659_5fa67f8e/2000k/hls/index.m3u8";
        let out = rewrite(url, text, BASE, false);
        assert!(!out.contains("84_9109598f"), "广告分片不该交给电视");
        assert!(out.contains("https://v.cdnlz28.com/20261030/17659_5fa67f8e/2000k/hls/"));
    }

    #[test]
    fn 代理地址的编码() {
        assert_eq!(
            proxied(BASE, "s", "http://a/b c+d.ts?x=1&y=2"),
            format!("{BASE}/s?u=http%3A%2F%2Fa%2Fb%20c%2Bd.ts%3Fx%3D1%26y%3D2")
        );
    }

    #[test]
    fn 不是地址的原样() {
        assert_eq!(
            rewrite("not a url", "#EXTM3U\nseg.ts\n", BASE, false),
            "#EXTM3U\nseg.ts\n"
        );
        let line = "#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://abc\"";
        assert_eq!(rewrite_uri_attr(line, &|u: &str| format!("X{u}")), None);
    }
}
