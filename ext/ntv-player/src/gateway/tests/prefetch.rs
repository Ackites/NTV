//! End-to-end loopback tests for bounded VOD HLS ahead-prefetching (coalescing, caps, eviction,
//! HEAD non-consumption, and skipping live / BYTERANGE / 0-byte / oversized segments).

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use tokio::sync::Notify;

use crate::{
    gateway::{
        GatewayServer,
        prefetch::{MAX_PREFETCH_SEGMENT_BYTES, MAX_PREFETCH_SESSION_BYTES},
        upstream::UpstreamResponse,
    },
    media::StreamHint,
};

use super::{
    LoopbackClient, MockHttpUpstream, MockSmbOpener, extract_proxy_paths, fast_config, media_with,
    path_and_query, pattern_bytes, run_async, slice_body, wait_until,
};

#[test]
fn vod_hls_ahead_prefetch_coalesces_evicts_and_respects_caps() {
    run_async(async {
        let seg_size = 16 * 1024;
        let http = Arc::new(MockHttpUpstream::new());
        let mut pl_text = String::from("#EXTM3U\n#EXT-X-TARGETDURATION:4\n");
        let mut seg_data = Vec::new();
        let mut seg_urls = Vec::new();
        for i in 0..6 {
            let data = pattern_bytes(seg_size, 30 + i as u8);
            let u = format!("https://cdn.example/vod6/seg{i}.ts");
            http.put_bytes(&u, data.clone());
            pl_text.push_str(&format!("#EXTINF:4,\nseg{i}.ts\n"));
            seg_data.push(data);
            seg_urls.push(u);
        }
        pl_text.push_str("#EXT-X-ENDLIST\n");
        let m3u8 = "https://cdn.example/vod6/index.m3u8";
        http.put_text(m3u8, &pl_text);

        let server =
            GatewayServer::start(http.clone(), Arc::new(MockSmbOpener::new()), fast_config())
                .await
                .unwrap();
        let session = server
            .open(&media_with(m3u8, Some(StreamHint::Hls), false))
            .unwrap();
        let prefetcher = session.state.prefetcher.as_ref().unwrap().clone();

        let mut client = LoopbackClient::connect(server.local_addr()).await;
        let pl = client
            .request("GET", &path_and_query(session.url()), None, true)
            .await;
        let paths = extract_proxy_paths(&String::from_utf8(pl.body).unwrap());
        assert_eq!(paths.len(), 6);

        // Request seg0 -> prefetches seg1 and seg2 ONLY (2 ahead).
        let r0 = client
            .request("GET", &paths[0], Some("bytes=0-"), true)
            .await;
        assert_eq!(r0.status, 206);
        assert_eq!(r0.body, seg_data[0]);
        assert!(
            wait_until(
                || prefetcher.cached_bytes() == 2 * seg_size,
                Duration::from_secs(2)
            )
            .await
        );
        assert_eq!(http.opens_of(&seg_urls[0]), 1);
        assert_eq!(http.opens_of(&seg_urls[1]), 1);
        assert_eq!(http.opens_of(&seg_urls[2]), 1);
        assert_eq!(http.opens_of(&seg_urls[3]), 0);
        assert_eq!(prefetcher.slot_count(), 2);

        // HEAD probe on seg1 reads buffered length without consuming or evicting seg1.
        let h1 = client
            .request("HEAD", &paths[1], Some("bytes=0-"), true)
            .await;
        assert_eq!(h1.status, 206);
        assert_eq!(
            h1.header("content-length"),
            Some(seg_size.to_string().as_str())
        );
        assert_eq!(prefetcher.slot_count(), 2);
        assert_eq!(http.opens_of(&seg_urls[1]), 1);

        // GET seg1 hits prefetch (0 extra upstream opens), evicts seg1, and schedules seg3.
        let r1 = client
            .request("GET", &paths[1], Some("bytes=0-"), true)
            .await;
        assert_eq!(r1.status, 206);
        assert_eq!(r1.body, seg_data[1]);
        assert_eq!(http.opens_of(&seg_urls[1]), 1);
        assert!(
            wait_until(
                || http.opens_of(&seg_urls[3]) == 1 && prefetcher.cached_bytes() == 2 * seg_size,
                Duration::from_secs(2),
            )
            .await
        );

        // Seek-miss directly to seg5 (last segment) immediately evicts seg2 and seg3.
        let r5 = client
            .request("GET", &paths[5], Some("bytes=0-"), true)
            .await;
        assert_eq!(r5.status, 206);
        assert_eq!(r5.body, seg_data[5]);
        assert_eq!(prefetcher.slot_count(), 0);
        assert_eq!(prefetcher.cached_bytes(), 0);

        // Closing session cleans up all prefetch state and leaks zero upstream opens.
        let _ = client
            .request("GET", &paths[0], Some("bytes=0-"), true)
            .await;
        assert!(
            wait_until(
                || prefetcher.cached_bytes() == 2 * seg_size,
                Duration::from_secs(2)
            )
            .await
        );
        session.close();
        assert_eq!(prefetcher.cached_bytes(), 0);
        assert_eq!(prefetcher.slot_count(), 0);
        assert!(wait_until(|| http.active_opens() == 0, Duration::from_secs(2)).await);
    });
}

#[test]
fn vod_prefetch_coalesces_in_flight_and_skips_live_byterange_zero_and_oversized() {
    run_async(async {
        // 1. In-flight coalescing: client catching up to seg1 mid-download issues only 1 upstream open.
        let http = Arc::new(MockHttpUpstream::new());
        let s0 = pattern_bytes(4096, 40);
        let s1 = pattern_bytes(8192, 41);
        let s2 = pattern_bytes(4096, 42);
        let m3u8 = "https://cdn.example/coal/index.m3u8";
        let u0 = "https://cdn.example/coal/s0.ts";
        let u1 = "https://cdn.example/coal/s1.ts";
        let u2 = "https://cdn.example/coal/s2.ts";
        http.put_text(
            m3u8,
            "#EXTM3U\n#EXTINF:4,\ns0.ts\n#EXTINF:4,\ns1.ts\n#EXTINF:4,\ns2.ts\n#EXT-X-ENDLIST\n",
        );
        http.put_bytes(u0, s0);
        http.put_bytes(u2, s2);

        let started = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let started2 = Arc::clone(&started);
        let release2 = Arc::clone(&release);
        let s1_clone = s1.clone();
        http.put_handler(u1, move |_, _| {
            let st = Arc::clone(&started2);
            let rel = Arc::clone(&release2);
            let data = s1_clone.clone();
            Box::pin(async move {
                st.notify_one();
                let _ = tokio::time::timeout(Duration::from_secs(3), rel.notified()).await;
                Ok(UpstreamResponse {
                    status: 200,
                    effective_url: u1.to_owned(),
                    content_length: Some(data.len() as u64),
                    content_range: None,
                    content_type: None,
                    content_encoding: None,
                    body: slice_body(data, 4096),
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
        let paths = extract_proxy_paths(&String::from_utf8(pl.body).unwrap());

        let r0 = client
            .request("GET", &paths[0], Some("bytes=0-"), true)
            .await;
        assert_eq!(r0.status, 206);
        tokio::time::timeout(Duration::from_secs(2), started.notified())
            .await
            .expect("seg1 prefetch should start");

        let rel_task = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            release.notify_one();
        });
        let r1 = client
            .request("GET", &paths[1], Some("bytes=0-"), true)
            .await;
        rel_task.await.unwrap();
        assert_eq!(r1.status, 206);
        assert_eq!(r1.body, s1);
        assert_eq!(http.opens_of(u1), 1, "in-flight prefetch must coalesce");
        session.close();

        // 2. Oversized (>4 MiB) skipped while 3 MiB neighbor stays within 8 MiB session cap;
        //    live=true disables prefetch and playlist caching.
        let cap_http = Arc::new(MockHttpUpstream::new());
        let small = pattern_bytes(1024, 60);
        let seg_ok = vec![0x47u8; 3 * 1024 * 1024];
        let cap_m3u8 = "https://cdn.example/caps/index.m3u8";
        let cap_s0 = "https://cdn.example/caps/s0.ts";
        let cap_big = "https://cdn.example/caps/big.ts";
        let cap_ok = "https://cdn.example/caps/ok.ts";
        cap_http.put_text(
            cap_m3u8,
            "#EXTM3U\n#EXTINF:4,\ns0.ts\n#EXTINF:4,\nbig.ts\n#EXTINF:4,\nok.ts\n#EXT-X-ENDLIST\n",
        );
        cap_http.put_bytes(cap_s0, small.clone());
        cap_http.put_bytes(cap_ok, seg_ok.clone());
        let big_called = Arc::new(AtomicBool::new(false));
        let big_called2 = Arc::clone(&big_called);
        cap_http.put_handler(cap_big, move |_, _| {
            big_called2.store(true, Ordering::SeqCst);
            Box::pin(async move {
                Ok(UpstreamResponse {
                    status: 200,
                    effective_url: cap_big.to_owned(),
                    content_length: Some((MAX_PREFETCH_SEGMENT_BYTES + 1) as u64),
                    content_range: None,
                    content_type: None,
                    content_encoding: None,
                    body: slice_body(Vec::new(), 1),
                })
            })
        });

        let cap_server = GatewayServer::start(
            cap_http.clone(),
            Arc::new(MockSmbOpener::new()),
            fast_config(),
        )
        .await
        .unwrap();
        let cap_session = cap_server
            .open(&media_with(cap_m3u8, Some(StreamHint::Hls), false))
            .unwrap();
        let cap_pref = cap_session.state.prefetcher.as_ref().unwrap().clone();
        let mut cc = LoopbackClient::connect(cap_server.local_addr()).await;
        let cpl = cc
            .request("GET", &path_and_query(cap_session.url()), None, true)
            .await;
        let cpaths = extract_proxy_paths(&String::from_utf8(cpl.body).unwrap());
        let cr0 = cc.request("GET", &cpaths[0], Some("bytes=0-"), true).await;
        assert_eq!(cr0.status, 206);
        assert!(
            wait_until(
                || big_called.load(Ordering::SeqCst)
                    && cap_pref.cached_bytes() == seg_ok.len()
                    && cap_pref.slot_count() == 1,
                Duration::from_secs(2),
            )
            .await
        );
        assert!(cap_pref.cached_bytes() <= MAX_PREFETCH_SESSION_BYTES);
        cap_session.close();

        let live_session = cap_server
            .open(&media_with(cap_m3u8, Some(StreamHint::Hls), true))
            .unwrap();
        assert!(live_session.state.prefetcher.is_none());
        let mut lc = LoopbackClient::connect(cap_server.local_addr()).await;
        let pl_opens_before = cap_http.opens_of(cap_m3u8);
        let lpl = lc
            .request("GET", &path_and_query(live_session.url()), None, true)
            .await;
        let _lpl2 = lc
            .request("GET", &path_and_query(live_session.url()), None, true)
            .await;
        assert_eq!(
            cap_http.opens_of(cap_m3u8),
            pl_opens_before + 2,
            "live playlists must never cache"
        );
        let lpaths = extract_proxy_paths(&String::from_utf8(lpl.body).unwrap());
        let opens_before = cap_http.opens_of(cap_ok);
        let lr0 = lc.request("GET", &lpaths[0], Some("bytes=0-"), true).await;
        assert_eq!(lr0.status, 206);
        tokio::time::sleep(Duration::from_millis(60)).await;
        assert_eq!(cap_http.opens_of(cap_ok), opens_before);

        // 3. 0-byte chunked response (content_length: None + immediate EOF) must never stay cached.
        let zero_http = Arc::new(MockHttpUpstream::new());
        let zero_m3u8 = "https://cdn.example/zero/index.m3u8";
        let z0 = "https://cdn.example/zero/z0.ts";
        let z1 = "https://cdn.example/zero/z1.ts";
        zero_http.put_text(
            zero_m3u8,
            "#EXTM3U\n#EXTINF:4,\nz0.ts\n#EXTINF:4,\nz1.ts\n#EXT-X-ENDLIST\n",
        );
        zero_http.put_bytes(z0, small.clone());
        zero_http.put_handler(z1, move |_, _| {
            Box::pin(async move {
                Ok(UpstreamResponse {
                    status: 200,
                    effective_url: z1.to_owned(),
                    content_length: None,
                    content_range: None,
                    content_type: None,
                    content_encoding: None,
                    body: slice_body(Vec::new(), 1),
                })
            })
        });
        let zero_server = GatewayServer::start(
            zero_http.clone(),
            Arc::new(MockSmbOpener::new()),
            fast_config(),
        )
        .await
        .unwrap();
        let zero_session = zero_server
            .open(&media_with(zero_m3u8, Some(StreamHint::Hls), false))
            .unwrap();
        let zero_pref = zero_session.state.prefetcher.as_ref().unwrap().clone();
        let mut zc = LoopbackClient::connect(zero_server.local_addr()).await;
        let zpl = zc
            .request("GET", &path_and_query(zero_session.url()), None, true)
            .await;
        let zpaths = extract_proxy_paths(&String::from_utf8(zpl.body).unwrap());
        let zr0 = zc.request("GET", &zpaths[0], Some("bytes=0-"), true).await;
        assert_eq!(zr0.status, 206);
        assert!(
            wait_until(
                || zero_http.opens_of(z1) == 1 && zero_pref.slot_count() == 0,
                Duration::from_secs(2),
            )
            .await
        );
        assert_eq!(zero_pref.cached_bytes(), 0);

        // 4. #EXT-X-BYTERANGE VOD playlist skips prefetching completely.
        let br_http = Arc::new(MockHttpUpstream::new());
        let br_m3u8 = "https://cdn.example/br/index.m3u8";
        let br_a = "https://cdn.example/br/a.ts";
        let br_b = "https://cdn.example/br/b.ts";
        br_http.put_text(
            br_m3u8,
            "#EXTM3U\n#EXTINF:4,\n#EXT-X-BYTERANGE:512@0\na.ts\n#EXTINF:4,\n#EXT-X-BYTERANGE:512@512\nb.ts\n#EXT-X-ENDLIST\n",
        );
        br_http.put_bytes(br_a, small.clone());
        br_http.put_bytes(br_b, small);
        let br_server = GatewayServer::start(
            br_http.clone(),
            Arc::new(MockSmbOpener::new()),
            fast_config(),
        )
        .await
        .unwrap();
        let br_session = br_server
            .open(&media_with(br_m3u8, Some(StreamHint::Hls), false))
            .unwrap();
        let br_pref = br_session.state.prefetcher.as_ref().unwrap().clone();
        let mut brc = LoopbackClient::connect(br_server.local_addr()).await;
        let brpl = brc
            .request("GET", &path_and_query(br_session.url()), None, true)
            .await;
        let brpaths = extract_proxy_paths(&String::from_utf8(brpl.body).unwrap());
        let brr0 = brc
            .request("GET", &brpaths[0], Some("bytes=0-511"), true)
            .await;
        assert_eq!(brr0.status, 206);
        tokio::time::sleep(Duration::from_millis(60)).await;
        assert_eq!(br_http.opens_of(br_b), 0);
        assert_eq!(br_pref.slot_count(), 0);
    });
}
