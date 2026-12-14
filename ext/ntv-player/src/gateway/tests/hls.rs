//! End-to-end loopback HLS integration tests: playlist rewriting, ad-strip fixtures,
//! Range/Content-Range & keep-alive safety, mid-body failure isolation, and retries.

use std::{
    io::Write,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use flate2::{Compression, write::GzEncoder};
use tokio::sync::Notify;

use crate::{
    gateway::{
        GatewayServer, SessionKind,
        error::UpstreamError,
        server::ServerConfig,
        upstream::{MAX_MANIFEST_BYTES, UpstreamResponse},
    },
    media::StreamHint,
};

use super::{
    LoopbackClient, MockHttpUpstream, MockSmbOpener, chunked_error_body, extract_proxy_paths,
    fast_config, media_with, path_and_query, pattern_bytes, run_async, slice_body,
};

#[test]
fn hls_master_variants_keys_maps_byterange_bom_and_allowlist() {
    run_async(async {
        let http = Arc::new(MockHttpUpstream::new());
        let master_url = "https://cdn.example/v/master.m3u8";
        let variant_url = "https://cdn.example/v/720p/index.m3u8";
        let audio_url = "https://cdn.example/v/audio/zh.m3u8";
        let key_url = "https://cdn.example/v/720p/enc.key";
        let map_url = "https://cdn.example/v/720p/init.mp4";
        let seg_url = "https://cdn.example/v/720p/all.m4s";

        // Include UTF-8 BOM to ensure `#EXTM3U` is not mistaken for a URI line.
        http.put_text(
            master_url,
            "\u{FEFF}#EXTM3U\n\
             #EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"ZH\",URI=\"audio/zh.m3u8\"\n\
             #EXT-X-STREAM-INF:BANDWIDTH=2000000,AUDIO=\"a\"\n\
             720p/index.m3u8\n",
        );
        http.put_text(
            variant_url,
            "#EXTM3U\n\
             #EXT-X-VERSION:4\n\
             #EXT-X-TARGETDURATION:4\n\
             #EXT-X-KEY:METHOD=AES-128,URI=\"enc.key\"\n\
             #EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://drm-key\"\n\
             #EXT-X-MAP:URI=\"init.mp4\"\n\
             #EXTINF:4,\n\
             #EXT-X-BYTERANGE:100@0\n\
             all.m4s\n\
             #EXTINF:4,\n\
             #EXT-X-BYTERANGE:100@100\n\
             all.m4s\n\
             #EXT-X-ENDLIST\n",
        );
        http.put_text(audio_url, "#EXTM3U\n#EXTINF:4,\na0.aac\n#EXT-X-ENDLIST\n");
        let key_bytes = pattern_bytes(16, 1);
        let map_bytes = pattern_bytes(64, 2);
        let seg_bytes = pattern_bytes(200, 3);
        http.put_bytes(key_url, key_bytes.clone());
        http.put_bytes(map_url, map_bytes.clone());
        http.put_bytes(seg_url, seg_bytes.clone());

        let server =
            GatewayServer::start(http.clone(), Arc::new(MockSmbOpener::new()), fast_config())
                .await
                .unwrap();
        let session = server
            .open(&media_with(master_url, Some(StreamHint::Hls), false))
            .unwrap();
        assert_eq!(session.kind(), SessionKind::Hls);

        let mut client = LoopbackClient::connect(server.local_addr()).await;
        let master_resp = client
            .request("GET", &path_and_query(session.url()), None, true)
            .await;
        assert_eq!(master_resp.status, 200);
        assert_eq!(
            master_resp.header("content-type"),
            Some("application/vnd.apple.mpegurl")
        );
        let master_text = String::from_utf8(master_resp.body).unwrap();
        assert!(master_text.starts_with("#EXTM3U\n"));
        assert!(master_text.contains("/m.m3u8?u=https%3A%2F%2Fcdn.example%2Fv%2Faudio%2Fzh.m3u8"));
        let variant_paths = extract_proxy_paths(&master_text);
        assert_eq!(variant_paths.len(), 1);

        // Fetch variant playlist -> rewrites key, init map, and segments while preserving skd: and BYTERANGE.
        let var_resp = client.request("GET", &variant_paths[0], None, true).await;
        assert_eq!(var_resp.status, 200);
        let var_text = String::from_utf8(var_resp.body).unwrap();
        assert!(var_text.contains("URI=\"skd://drm-key\""));
        assert!(var_text.contains("#EXT-X-BYTERANGE:100@0"));
        assert!(var_text.contains("#EXT-X-BYTERANGE:100@100"));
        assert!(var_text.contains("/s.key?u=https%3A%2F%2Fcdn.example%2Fv%2F720p%2Fenc.key"));
        assert!(var_text.contains("/s.mp4?u=https%3A%2F%2Fcdn.example%2Fv%2F720p%2Finit.mp4"));

        // Second GET & HEAD of cached VOD variant playlist hits cache (1 upstream open total).
        let var_head = client.request("HEAD", &variant_paths[0], None, true).await;
        assert_eq!(var_head.status, 200);
        assert!(var_head.body.is_empty());
        assert_eq!(http.opens_of(variant_url), 1);

        // Fetch AES-128 key and init map via gateway.
        let sid = session.url().split('/').nth(3).unwrap();
        let key_resp = client
            .request(
                "GET",
                &format!("/{sid}/s.key?u=https%3A%2F%2Fcdn.example%2Fv%2F720p%2Fenc.key"),
                None,
                true,
            )
            .await;
        assert_eq!(key_resp.status, 200);
        assert_eq!(key_resp.body, key_bytes);

        let map_resp = client
            .request(
                "GET",
                &format!("/{sid}/s.mp4?u=https%3A%2F%2Fcdn.example%2Fv%2F720p%2Finit.mp4"),
                None,
                true,
            )
            .await;
        assert_eq!(map_resp.status, 200);
        assert_eq!(map_resp.body, map_bytes);

        // Byte-range fetch of the BYTERANGE segment returns exact 206 slice.
        let seg_paths = extract_proxy_paths(&var_text);
        let br_resp = client
            .request("GET", &seg_paths[1], Some("bytes=100-199"), true)
            .await;
        assert_eq!(br_resp.status, 206);
        assert_eq!(br_resp.header("content-range"), Some("bytes 100-199/200"));
        assert_eq!(br_resp.body, &seg_bytes[100..200]);

        // Unlisted target URL -> 403 Forbidden (prevents open-proxy SSRF).
        let mut client2 = LoopbackClient::connect(server.local_addr()).await;
        let forbidden = client2
            .request(
                "GET",
                &format!("/{sid}/s.ts?u=https%3A%2F%2Fevil.example%2Fsecret.ts"),
                None,
                false,
            )
            .await;
        assert_eq!(forbidden.status, 403);

        // Unsupported method -> 405 Method Not Allowed.
        let mut client3 = LoopbackClient::connect(server.local_addr()).await;
        let method_err = client3
            .send_raw_request(&format!(
                "POST /{sid}/m.m3u8 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
            ))
            .await;
        assert_eq!(method_err.status, 405);

        // Absolute-form HTTP/1.1 request-target works identically to origin-form.
        let mut client_abs = LoopbackClient::connect(server.local_addr()).await;
        let abs_resp = client_abs
            .send_raw_request(&format!(
                "GET {} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
                session.url()
            ))
            .await;
        assert_eq!(abs_resp.status, 200);

        // Oversized request headers (> 16 KiB) fail cleanly with 400 Bad Request.
        let mut client_big = LoopbackClient::connect(server.local_addr()).await;
        let huge_hdr = "X-Pad: ".to_owned() + &"a".repeat(17 * 1024);
        let bad_req = client_big
            .send_raw_request(&format!(
                "GET {} HTTP/1.1\r\nHost: 127.0.0.1\r\n{huge_hdr}\r\n\r\n",
                path_and_query(session.url())
            ))
            .await;
        assert_eq!(bad_req.status, 400);

        // Closing the session immediately revokes the token (-> 404 Not Found).
        let closed_path = path_and_query(session.url());
        session.close();
        let mut client4 = LoopbackClient::connect(server.local_addr()).await;
        let revoked = client4.request("GET", &closed_path, None, false).await;
        assert_eq!(revoked.status, 404);
    });
}

#[test]
fn hls_gateway_strips_real_site_ads_and_blocks_ad_segments_from_allowlist() {
    run_async(async {
        let http = Arc::new(MockHttpUpstream::new());
        let cases = [
            (
                "https://v.site22.example/video/shiwankuanghuarumenglai/83a54c6b1c74/index.m3u8",
                include_str!("../../../tests/fixtures/ads/bf-173037.m3u8"),
                Some("adjump"),
                Some("https://v.site22.example/video/adjump/1661099642071_1.ts"),
            ),
            (
                "https://v.site12.example/20261030/17659_5fa67f8e/2000k/hls/index.m3u8",
                include_str!("../../../tests/fixtures/ads/lz-164325.m3u8"),
                Some("84_9109598f"),
                None,
            ),
            (
                "https://vod.site24.example/20261018/4054_5487e79f/3000k/hls/mixed.m3u8",
                include_str!("../../../tests/fixtures/ads/ff-99890.m3u8"),
                None,
                None,
            ),
            (
                "https://svip.site67.example/20261009/12620_a2189f1e/2000k/hls/index.m3u8",
                include_str!("../../../tests/fixtures/ads/ry-87970.m3u8"),
                None,
                None,
            ),
        ];

        for (url, fixture, _, _) in &cases {
            http.put_text(url, fixture);
        }

        let server = GatewayServer::start(http, Arc::new(MockSmbOpener::new()), fast_config())
            .await
            .unwrap();

        for (url, fixture, stripped_marker, blocked_ad_url) in cases {
            let session = server
                .open(&media_with(url, Some(StreamHint::Hls), false))
                .unwrap();
            let mut client = LoopbackClient::connect(server.local_addr()).await;
            let resp = client
                .request("GET", &path_and_query(session.url()), None, false)
                .await;
            assert_eq!(resp.status, 200, "fixture {url}");
            let out = String::from_utf8(resp.body).unwrap();
            if let Some(marker) = stripped_marker {
                assert!(!out.contains(marker), "ad marker {marker} leaked in {url}");
            }
            if url.contains("ff-99890") {
                assert_eq!(out.matches("#EXTINF:").count(), 89 + 330 + 480 + 341);
            }
            if url.contains("ry-87970") {
                assert_eq!(
                    out.matches("#EXTINF:").count(),
                    fixture.matches("#EXTINF:").count()
                );
            }
            if let Some(ad_url) = blocked_ad_url {
                let sid = session.url().split('/').nth(3).unwrap();
                let encoded: String = form_urlencoded::byte_serialize(ad_url.as_bytes()).collect();
                let mut c2 = LoopbackClient::connect(server.local_addr()).await;
                let blocked = c2
                    .request(
                        "GET",
                        &format!("/{sid}/s.ts?u={}", encoded.replace('+', "%20")),
                        None,
                        false,
                    )
                    .await;
                assert_eq!(
                    blocked.status, 403,
                    "stripped ad segment must not be allowlisted"
                );
            }
        }
    });
}

#[test]
fn hls_gzip_manifest_and_manifest_size_cap() {
    run_async(async {
        let http = Arc::new(MockHttpUpstream::new());
        let gz_url = "https://cdn.example/gz/index.m3u8";
        let big_url = "https://cdn.example/big/index.m3u8";

        let raw_pl = "#EXTM3U\n#EXTINF:4,\nseg0.ts\n#EXT-X-ENDLIST\n";
        let mut enc = GzEncoder::new(Vec::new(), Compression::fast());
        enc.write_all(raw_pl.as_bytes()).unwrap();
        let gz_bytes = enc.finish().unwrap();

        http.put_handler(gz_url, move |_, _| {
            let data = gz_bytes.clone();
            Box::pin(async move {
                Ok(UpstreamResponse {
                    status: 200,
                    effective_url: gz_url.to_owned(),
                    content_length: Some(data.len() as u64),
                    content_range: None,
                    content_type: Some("application/vnd.apple.mpegurl".to_owned()),
                    content_encoding: Some("gzip".to_owned()),
                    body: slice_body(data, 64),
                })
            })
        });
        http.put_handler(big_url, move |_, _| {
            Box::pin(async move {
                Ok(UpstreamResponse {
                    status: 200,
                    effective_url: big_url.to_owned(),
                    content_length: Some((MAX_MANIFEST_BYTES + 1) as u64),
                    content_range: None,
                    content_type: None,
                    content_encoding: None,
                    body: slice_body(Vec::new(), 1),
                })
            })
        });

        let server = GatewayServer::start(http, Arc::new(MockSmbOpener::new()), fast_config())
            .await
            .unwrap();

        let gz_session = server
            .open(&media_with(gz_url, Some(StreamHint::Hls), false))
            .unwrap();
        let mut c1 = LoopbackClient::connect(server.local_addr()).await;
        let r1 = c1
            .request("GET", &path_and_query(gz_session.url()), None, false)
            .await;
        assert_eq!(r1.status, 200);
        assert!(String::from_utf8(r1.body).unwrap().contains("seg0.ts"));

        let big_session = server
            .open(&media_with(big_url, Some(StreamHint::Hls), false))
            .unwrap();
        let mut c2 = LoopbackClient::connect(server.local_addr()).await;
        let r2 = c2
            .request("GET", &path_and_query(big_session.url()), None, false)
            .await;
        assert_eq!(r2.status, 502);
        let err = big_session.take_last_error().unwrap();
        assert!(err.contains("ERROR_CODE_PARSING_MANIFEST_MALFORMED"));
    });
}

#[test]
fn open_range_exact_content_range_wildcard_close_and_non_range_emulation() {
    run_async(async {
        let http = Arc::new(MockHttpUpstream::new());
        let seg0 = pattern_bytes(8192, 1);
        let seg1 = pattern_bytes(12345, 2);
        let seg2 = pattern_bytes(4096, 3);
        let known = pattern_bytes(100, 7);
        let wild = pattern_bytes(100, 8);
        let no_range = pattern_bytes(100, 9);

        let m3u8 = "https://cdn.example/ranges/index.m3u8";
        let u0 = "https://cdn.example/ranges/s0.ts";
        let u1 = "https://cdn.example/ranges/s1.ts";
        let u2 = "https://cdn.example/ranges/s2.ts";
        let u_known = "https://cdn.example/ranges/known.ts";
        let u_wild = "https://cdn.example/ranges/wild.ts";
        let u_no_range = "https://cdn.example/ranges/norange.ts";

        // Live playlist (no ENDLIST) so prefetch stays off and we test direct segment proxying.
        http.put_text(
            m3u8,
            "#EXTM3U\n#EXTINF:4,\ns0.ts\n#EXTINF:4,\ns1.ts\n#EXTINF:4,\ns2.ts\n\
             #EXTINF:4,\nknown.ts\n#EXTINF:4,\nwild.ts\n#EXTINF:4,\nnorange.ts\n",
        );
        // Simulate CDN returning 200 OK without Content-Range on Range: bytes=0-.
        for (url, bytes) in [(u0, &seg0), (u1, &seg1), (u2, &seg2)] {
            let payload = bytes.clone();
            let u = url.to_owned();
            http.put_handler(url, move |_, _| {
                let data = payload.clone();
                let eff = u.clone();
                Box::pin(async move {
                    Ok(UpstreamResponse {
                        status: 200,
                        effective_url: eff,
                        content_length: Some(data.len() as u64),
                        content_range: None,
                        content_type: None,
                        content_encoding: None,
                        body: slice_body(data, 4096),
                    })
                })
            });
        }
        http.put_bytes(u_known, known.clone());

        // Wildcard Content-Range: bytes 10-29/* MUST disable keep-alive and close the socket.
        let wild_clone = wild.clone();
        http.put_handler(u_wild, move |_, range| {
            let data = wild_clone.clone();
            Box::pin(async move {
                let (s, e) = match range {
                    Some(crate::gateway::range::ByteRange::From { first, last }) => (
                        first as usize,
                        last.unwrap_or(data.len() as u64 - 1) as usize,
                    ),
                    _ => (0, data.len() - 1),
                };
                let slice = data[s..=e].to_vec();
                Ok(UpstreamResponse {
                    status: 206,
                    effective_url: u_wild.to_owned(),
                    content_length: Some(slice.len() as u64),
                    content_range: Some(format!("bytes {s}-{e}/*")),
                    content_type: None,
                    content_encoding: None,
                    body: slice_body(slice, 64),
                })
            })
        });

        // Non-range upstream returning 200 OK in chunks that straddle the skip offset (17-byte chunks).
        let nr_clone = no_range.clone();
        http.put_handler(u_no_range, move |_, _| {
            let data = nr_clone.clone();
            Box::pin(async move {
                Ok(UpstreamResponse {
                    status: 200,
                    effective_url: u_no_range.to_owned(),
                    content_length: Some(data.len() as u64),
                    content_range: None,
                    content_type: None,
                    content_encoding: None,
                    body: slice_body(data, 17),
                })
            })
        });

        let server =
            GatewayServer::start(http.clone(), Arc::new(MockSmbOpener::new()), fast_config())
                .await
                .unwrap();
        let session = server
            .open(&media_with(m3u8, Some(StreamHint::Hls), false))
            .unwrap();

        let mut client = LoopbackClient::connect(server.local_addr()).await;
        let pl = client
            .request("GET", &path_and_query(session.url()), None, true)
            .await;
        assert_eq!(pl.status, 200);
        let paths = extract_proxy_paths(&String::from_utf8(pl.body).unwrap());
        assert_eq!(paths.len(), 6);

        // Reuse ONE keep-alive socket for 3 sequential Range: bytes=0- requests.
        for (idx, expected) in [&seg0, &seg1, &seg2].iter().enumerate() {
            let r = client
                .request("GET", &paths[idx], Some("bytes=0-"), true)
                .await;
            let len = expected.len();
            assert_eq!(r.status, 206);
            assert_eq!(r.header("content-length"), Some(len.to_string().as_str()));
            assert_eq!(
                r.header("content-range"),
                Some(format!("bytes 0-{}/{len}", len - 1).as_str())
            );
            assert_eq!(r.header("connection"), Some("keep-alive"));
            assert_eq!(&r.body, *expected);
        }

        // Closed range + suffix range on the SAME keep-alive socket.
        let closed = client
            .request("GET", &paths[3], Some("bytes=10-29"), true)
            .await;
        assert_eq!(closed.status, 206);
        assert_eq!(closed.header("content-range"), Some("bytes 10-29/100"));
        assert_eq!(closed.header("connection"), Some("keep-alive"));
        assert_eq!(closed.body, &known[10..30]);

        let suffix = client
            .request("GET", &paths[3], Some("bytes=-20"), true)
            .await;
        assert_eq!(suffix.status, 206);
        assert_eq!(suffix.header("content-range"), Some("bytes 80-99/100"));
        assert_eq!(suffix.header("connection"), Some("keep-alive"));
        assert_eq!(suffix.body, &known[80..100]);

        // Non-range upstream returning 200 OK for `bytes=10-29` still slices cleanly across chunks.
        let emulated = client
            .request("GET", &paths[5], Some("bytes=10-29"), true)
            .await;
        assert_eq!(emulated.status, 206);
        assert_eq!(emulated.header("content-range"), Some("bytes 10-29/100"));
        assert_eq!(emulated.header("connection"), Some("keep-alive"));
        assert_eq!(emulated.body, &no_range[10..30]);

        // Wildcard Content-Range `/*` MUST emit Connection: close and close socket.
        let mut wild_client = LoopbackClient::connect(server.local_addr()).await;
        let wr = wild_client
            .request("GET", &paths[4], Some("bytes=10-29"), true)
            .await;
        assert_eq!(wr.status, 206);
        assert_eq!(wr.header("content-range"), Some("bytes 10-29/*"));
        assert_eq!(wr.header("connection"), Some("close"));
        assert_eq!(wr.body, &wild[10..30]);
        assert!(wild_client.is_closed().await);

        // Out-of-bounds range -> 416 Range Not Satisfiable with exact total.
        let mut oob_client = LoopbackClient::connect(server.local_addr()).await;
        let oob = oob_client
            .request("GET", &paths[3], Some("bytes=500-"), true)
            .await;
        assert_eq!(oob.status, 416);
        assert_eq!(oob.header("content-range"), Some("bytes */100"));

        assert_eq!(http.active_opens(), 0);
    });
}

#[test]
fn mid_body_upstream_failure_closes_cleanly_without_injecting_502() {
    run_async(async {
        let http = Arc::new(MockHttpUpstream::new());
        let payload = pattern_bytes(4096, 11);
        let m3u8 = "https://cdn.example/drop/index.m3u8";
        let u_seg = "https://cdn.example/drop/seg0.ts";

        http.put_text(m3u8, "#EXTM3U\n#EXTINF:4,\nseg0.ts\n");
        let prefix = payload[..512].to_vec();
        http.put_handler(u_seg, move |_, _| {
            let p = prefix.clone();
            Box::pin(async move {
                Ok(UpstreamResponse {
                    status: 200,
                    effective_url: u_seg.to_owned(),
                    content_length: Some(4096),
                    content_range: None,
                    content_type: None,
                    content_encoding: None,
                    body: chunked_error_body(p, UpstreamError::Network("connection reset".into())),
                })
            })
        });

        let server = GatewayServer::start(http, Arc::new(MockSmbOpener::new()), fast_config())
            .await
            .unwrap();
        let session = server
            .open(&media_with(m3u8, Some(StreamHint::Hls), false))
            .unwrap();

        let mut c1 = LoopbackClient::connect(server.local_addr()).await;
        let pl = c1
            .request("GET", &path_and_query(session.url()), None, false)
            .await;
        let seg_path = extract_proxy_paths(&String::from_utf8(pl.body).unwrap()).remove(0);

        let mut c2 = LoopbackClient::connect(server.local_addr()).await;
        c2.write_request("GET", &seg_path, Some("bytes=0-"), true)
            .await;
        let (status, headers) = c2.read_head().await;
        assert_eq!(status, 206);
        assert_eq!(
            headers.get("content-range").map(String::as_str),
            Some("bytes 0-4095/4096")
        );
        let raw_body = c2.drain_to_eof().await;
        let text = String::from_utf8_lossy(&raw_body);
        assert!(!text.contains("HTTP/1.1 502") && !text.contains("Bad Gateway"));
        assert_eq!(raw_body, &payload[..512]);
        let err = session
            .take_last_error()
            .expect("upstream error should be recorded");
        assert!(err.contains("ERROR_CODE_IO_NETWORK_CONNECTION_FAILED"));
    });
}

#[test]
fn retries_transient_errors_fails_fast_on_404_and_aborts_backoff_on_close() {
    run_async(async {
        let http = Arc::new(MockHttpUpstream::new());
        let ok_body = pattern_bytes(2048, 21);
        let m3u8 = "https://cdn.example/retry/index.m3u8";
        let u_flaky = "https://cdn.example/retry/flaky.ts";
        let u_reset = "https://cdn.example/retry/reset.ts";
        let u_404 = "https://cdn.example/retry/missing.ts";
        let u_down = "https://cdn.example/retry/down.ts";

        http.put_text(
            m3u8,
            "#EXTM3U\n#EXTINF:4,\nflaky.ts\n#EXTINF:4,\nreset.ts\n#EXTINF:4,\nmissing.ts\n#EXTINF:4,\ndown.ts\n",
        );

        let flaky_n = Arc::new(AtomicUsize::new(0));
        let flaky_n2 = Arc::clone(&flaky_n);
        let ok1 = ok_body.clone();
        http.put_handler(u_flaky, move |_, _| {
            let n = flaky_n2.fetch_add(1, Ordering::SeqCst);
            let data = ok1.clone();
            Box::pin(async move {
                match n {
                    0 => Err(UpstreamError::HttpStatus(503)),
                    1 => Err(UpstreamError::Timeout("read timed out".into())),
                    _ => Ok(UpstreamResponse {
                        status: 200,
                        effective_url: u_flaky.to_owned(),
                        content_length: Some(data.len() as u64),
                        content_range: None,
                        content_type: None,
                        content_encoding: None,
                        body: slice_body(data, 1024),
                    }),
                }
            })
        });

        let reset_n = Arc::new(AtomicUsize::new(0));
        let reset_n2 = Arc::clone(&reset_n);
        let ok2 = ok_body.clone();
        http.put_handler(u_reset, move |_, _| {
            let n = reset_n2.fetch_add(1, Ordering::SeqCst);
            let data = ok2.clone();
            Box::pin(async move {
                if n == 0 {
                    return Err(UpstreamError::Network("connection reset".into()));
                }
                Ok(UpstreamResponse {
                    status: 200,
                    effective_url: u_reset.to_owned(),
                    content_length: Some(data.len() as u64),
                    content_range: None,
                    content_type: None,
                    content_encoding: None,
                    body: slice_body(data, 1024),
                })
            })
        });

        let missing_n = Arc::new(AtomicUsize::new(0));
        let missing_n2 = Arc::clone(&missing_n);
        http.put_handler(u_404, move |_, _| {
            missing_n2.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Err(UpstreamError::HttpStatus(404)) })
        });

        let down_n = Arc::new(AtomicUsize::new(0));
        let down_n2 = Arc::clone(&down_n);
        http.put_handler(u_down, move |_, _| {
            down_n2.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Err(UpstreamError::HttpStatus(502)) })
        });

        let server = GatewayServer::start(http, Arc::new(MockSmbOpener::new()), fast_config())
            .await
            .unwrap();
        let session = server
            .open(&media_with(m3u8, Some(StreamHint::Hls), false))
            .unwrap();

        let mut c = LoopbackClient::connect(server.local_addr()).await;
        let pl = c
            .request("GET", &path_and_query(session.url()), None, false)
            .await;
        let paths = extract_proxy_paths(&String::from_utf8(pl.body).unwrap());

        // 1. 503 -> timeout -> 206 success on 3rd attempt.
        let mut c0 = LoopbackClient::connect(server.local_addr()).await;
        let r0 = c0.request("GET", &paths[0], Some("bytes=0-"), true).await;
        assert_eq!(r0.status, 206);
        assert_eq!(r0.body, ok_body);
        assert_eq!(flaky_n.load(Ordering::SeqCst), 3);
        assert!(session.take_last_error().is_none());

        // 2. Reset -> 206 success on 2nd attempt.
        let mut c1 = LoopbackClient::connect(server.local_addr()).await;
        let r1 = c1.request("GET", &paths[1], Some("bytes=0-"), true).await;
        assert_eq!(r1.status, 206);
        assert_eq!(reset_n.load(Ordering::SeqCst), 2);

        // 3. 404 is non-transient -> fails immediately on 1st attempt with status 404 recorded.
        let mut c2 = LoopbackClient::connect(server.local_addr()).await;
        let r2 = c2.request("GET", &paths[2], Some("bytes=0-"), true).await;
        assert_eq!(r2.status, 502);
        assert_eq!(missing_n.load(Ordering::SeqCst), 1);
        let err_404 = session.take_last_error().unwrap();
        assert!(err_404.contains("\"status\":404"));

        // 4. Persistent 502 exhausts initial + 2 retries = 3 attempts.
        let mut c3 = LoopbackClient::connect(server.local_addr()).await;
        let r3 = c3.request("GET", &paths[3], Some("bytes=0-"), true).await;
        assert_eq!(r3.status, 502);
        assert_eq!(down_n.load(Ordering::SeqCst), 3);

        // 5. Session close during a 5-second backoff aborts immediately.
        let entered = Arc::new(Notify::new());
        let entered2 = Arc::clone(&entered);
        let slow_http = Arc::new(MockHttpUpstream::new());
        let slow_m3u8 = "https://cdn.example/abort/index.m3u8";
        let slow_seg = "https://cdn.example/abort/seg0.ts";
        slow_http.put_text(slow_m3u8, "#EXTM3U\n#EXTINF:4,\nseg0.ts\n");
        slow_http.put_handler(slow_seg, move |_, _| {
            entered2.notify_one();
            Box::pin(async { Err(UpstreamError::HttpStatus(503)) })
        });
        let slow_cfg = ServerConfig {
            retry_backoffs: vec![Duration::from_secs(5), Duration::from_secs(5)],
            ..fast_config()
        };
        let slow_server = GatewayServer::start(slow_http, Arc::new(MockSmbOpener::new()), slow_cfg)
            .await
            .unwrap();
        let slow_session = slow_server
            .open(&media_with(slow_m3u8, Some(StreamHint::Hls), false))
            .unwrap();
        let mut sc = LoopbackClient::connect(slow_server.local_addr()).await;
        let spl = sc
            .request("GET", &path_and_query(slow_session.url()), None, false)
            .await;
        let s_path = extract_proxy_paths(&String::from_utf8(spl.body).unwrap()).remove(0);

        let addr = slow_server.local_addr();
        let req_task = tokio::spawn(async move {
            let mut client = LoopbackClient::connect(addr).await;
            client
                .write_request("GET", &s_path, Some("bytes=0-"), false)
                .await;
            let _ = client.drain_to_eof().await;
        });

        let notified = tokio::time::timeout(Duration::from_secs(2), entered.notified()).await;
        assert!(notified.is_ok(), "request never entered retry backoff");
        let start = Instant::now();
        slow_session.close();
        tokio::time::timeout(Duration::from_secs(1), req_task)
            .await
            .expect("session close did not abort backoff promptly")
            .unwrap();
        assert!(start.elapsed() < Duration::from_secs(1));
    });
}
