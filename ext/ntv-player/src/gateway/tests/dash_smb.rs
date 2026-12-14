//! End-to-end loopback integration tests for DASH manifests/redirects/segments and SMB Range serving.

use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use ntv_smb::{Credentials, Kind, SmbError};

use crate::{
    gateway::{GatewayServer, SessionKind, upstream::UpstreamResponse},
    media::{PlayMedia, StreamHint},
};

use super::{
    LoopbackClient, MockHttpUpstream, MockSmbFile, MockSmbOpener, fast_config, media_with,
    path_and_query, pattern_bytes, run_async, slice_body,
};

#[test]
fn dash_manifest_base_url_rewrite_redirect_and_host_allowlist() {
    run_async(async {
        let http = Arc::new(MockHttpUpstream::new());
        let orig_mpd = "https://origin.example/entry/watch";
        let redir_mpd = "https://edge.example:8443/dash/live";
        let cdn_seg = "https://media.example/chunks/init.m4s";
        let rel_seg = "https://edge.example:8443/dash/video/seg1.m4s";

        let mpd_xml = concat!(
            r#"<?xml version="1.0"?>"#,
            r#"<MPD>"#,
            r#"<BaseURL>https://media.example/chunks/</BaseURL>"#,
            r#"<Period><BaseURL>video/</BaseURL></Period>"#,
            r#"</MPD>"#,
        );
        let init_bytes = pattern_bytes(1024, 71);
        let seg1_bytes = pattern_bytes(2048, 72);

        // Initial extensionless manifest redirects from origin.example -> edge.example:8443.
        let xml_for_orig = mpd_xml.to_owned();
        http.put_handler(orig_mpd, move |_, _| {
            let body = xml_for_orig.as_bytes().to_vec();
            Box::pin(async move {
                Ok(UpstreamResponse {
                    status: 200,
                    effective_url: redir_mpd.to_owned(),
                    content_length: Some(body.len() as u64),
                    content_range: None,
                    content_type: Some("application/dash+xml".to_owned()),
                    content_encoding: None,
                    body: slice_body(body, 256),
                })
            })
        });
        http.put_text(redir_mpd, mpd_xml);
        http.put_bytes(cdn_seg, init_bytes.clone());
        http.put_bytes(rel_seg, seg1_bytes.clone());

        let server = GatewayServer::start(http, Arc::new(MockSmbOpener::new()), fast_config())
            .await
            .unwrap();
        let session = server
            .open(&media_with(orig_mpd, Some(StreamHint::Dash), false))
            .unwrap();
        assert_eq!(session.kind(), SessionKind::Dash);

        // 1. Fetching original URL emits 302 Found pointing to redirected loopback `/d/...` path.
        let mut c1 = LoopbackClient::connect(server.local_addr()).await;
        let r_redir = c1
            .request("GET", &path_and_query(session.url()), None, false)
            .await;
        assert_eq!(r_redir.status, 302);
        let loc = r_redir
            .header("location")
            .expect("302 Location missing")
            .to_owned();
        assert!(
            loc.ends_with("/d/https/edge.example:8443/dash/live"),
            "{loc}"
        );

        // 2. Following 302 serves rewritten manifest with `<BaseURL>` rewritten to loopback.
        let mut c2 = LoopbackClient::connect(server.local_addr()).await;
        let r_mpd = c2.request("GET", &path_and_query(&loc), None, true).await;
        assert_eq!(r_mpd.status, 200);
        assert_eq!(r_mpd.header("content-type"), Some("application/dash+xml"));
        let xml_out = String::from_utf8(r_mpd.body).unwrap();
        let sid = session.url().split('/').nth(3).unwrap();
        assert!(
            xml_out.contains(&format!("/{sid}/d/https/media.example/chunks/")),
            "{xml_out}"
        );
        assert!(xml_out.contains("<BaseURL>video/</BaseURL>"));

        // 3. Segments on both redirected host and `<BaseURL>` host are allowlisted and support Range.
        let r_init = c2
            .request(
                "GET",
                &format!("/{sid}/d/https/media.example/chunks/init.m4s"),
                Some("bytes=0-255"),
                true,
            )
            .await;
        assert_eq!(r_init.status, 206);
        assert_eq!(r_init.header("content-range"), Some("bytes 0-255/1024"));
        assert_eq!(r_init.body, &init_bytes[..256]);

        let r_rel = c2
            .request(
                "GET",
                &format!("/{sid}/d/https/edge.example:8443/dash/video/seg1.m4s"),
                None,
                true,
            )
            .await;
        assert_eq!(r_rel.status, 200);
        assert_eq!(r_rel.body, seg1_bytes);

        // 4. Unlisted host and non-HTTP scheme are rejected with 403 Forbidden.
        let mut c3 = LoopbackClient::connect(server.local_addr()).await;
        let bad_host = c3
            .request(
                "GET",
                &format!("/{sid}/d/https/evil.example/a.m4s"),
                None,
                false,
            )
            .await;
        assert_eq!(bad_host.status, 403);

        let mut c4 = LoopbackClient::connect(server.local_addr()).await;
        let bad_scheme = c4
            .request(
                "GET",
                &format!("/{sid}/d/ftp/edge.example:8443/a.m4s"),
                None,
                false,
            )
            .await;
        assert_eq!(bad_scheme.status, 403);
    });
}

#[test]
fn smb_range_seek_head_keep_alive_single_open_and_handle_drop() {
    run_async(async {
        // File > 256 KiB so streaming exercises multi-chunk reads too.
        let payload = pattern_bytes(300 * 1024 + 37, 88);
        let smb = Arc::new(MockSmbOpener::new());
        let file = MockSmbFile::new(payload.clone());
        let live_handles = Arc::clone(&file.live_handles);
        let open_count = Arc::new(AtomicUsize::new(0));
        let open_count2 = Arc::clone(&open_count);
        smb.put_handler("nas/movies/film 01.mkv", move |creds| {
            open_count2.fetch_add(1, Ordering::SeqCst);
            assert_eq!(*creds, Credentials::new("alice", "s:ecret"));
            Ok(file.clone_handle())
        });

        let server = GatewayServer::start(Arc::new(MockHttpUpstream::new()), smb, fast_config())
            .await
            .unwrap();
        let mut media = PlayMedia {
            url: "smb://nas/movies/film%2001.mkv".into(),
            headers: BTreeMap::from([(
                "Authorization".to_owned(),
                "Basic YWxpY2U6czplY3JldA==".to_owned(),
            )]),
            ..Default::default()
        };
        let session = server.open(&media).unwrap();
        assert_eq!(session.kind(), SessionKind::Smb);
        assert!(
            session.url().ends_with("/smb/film%2001.mkv"),
            "{}",
            session.url()
        );
        // Lazy open: zero SMB opens until the first HTTP request arrives.
        assert_eq!(open_count.load(Ordering::SeqCst), 0);

        let path = path_and_query(session.url());
        let mut client = LoopbackClient::connect(server.local_addr()).await;

        // 1. HEAD returns exact length and MKV MIME.
        let head = client.request("HEAD", &path, None, true).await;
        assert_eq!(head.status, 200);
        assert_eq!(head.header("content-type"), Some("video/x-matroska"));
        assert_eq!(head.header("accept-ranges"), Some("bytes"));
        assert_eq!(
            head.header("content-length"),
            Some(payload.len().to_string().as_str())
        );
        assert!(head.body.is_empty());
        assert_eq!(open_count.load(Ordering::SeqCst), 1);

        // 2. Full GET streams across multiple 256 KiB chunks over the same keep-alive socket.
        let full = client.request("GET", &path, None, true).await;
        assert_eq!(full.status, 200);
        assert_eq!(full.body, payload);

        // 3. Closed range, open-ended range, clamped range, and suffix range all reuse ONE open handle.
        let r1 = client
            .request("GET", &path, Some("bytes=1024-2047"), true)
            .await;
        assert_eq!(r1.status, 206);
        assert_eq!(
            r1.header("content-range"),
            Some(&format!("bytes 1024-2047/{}", payload.len())[..])
        );
        assert_eq!(r1.body, &payload[1024..2048]);

        let tail_start = payload.len() - 500;
        let r2 = client
            .request("GET", &path, Some(&format!("bytes={tail_start}-")), true)
            .await;
        assert_eq!(r2.status, 206);
        assert_eq!(r2.body, &payload[tail_start..]);

        let r3 = client
            .request(
                "GET",
                &path,
                Some(&format!("bytes={tail_start}-9999999")),
                true,
            )
            .await;
        assert_eq!(r3.status, 206);
        assert_eq!(
            r3.header("content-range"),
            Some(&format!("bytes {tail_start}-{}/{}", payload.len() - 1, payload.len())[..])
        );
        assert_eq!(r3.body, &payload[tail_start..]);

        let r4 = client.request("GET", &path, Some("bytes=-64"), true).await;
        assert_eq!(r4.status, 206);
        assert_eq!(r4.body, &payload[payload.len() - 64..]);
        assert_eq!(
            open_count.load(Ordering::SeqCst),
            1,
            "reuses single open SMB handle"
        );

        // 4. Out-of-bounds range -> 416 with exact total.
        let mut oob_client = LoopbackClient::connect(server.local_addr()).await;
        let oob = oob_client
            .request(
                "GET",
                &path,
                Some(&format!("bytes={}-", payload.len())),
                true,
            )
            .await;
        assert_eq!(oob.status, 416);
        assert_eq!(
            oob.header("content-range"),
            Some(&format!("bytes */{}", payload.len())[..])
        );

        // 5. Dropping session releases the SMB file handle cleanly.
        assert_eq!(live_handles.load(Ordering::SeqCst), 1);
        drop(client);
        session.close();
        assert_eq!(live_handles.load(Ordering::SeqCst), 0);

        // 6. Empty 0-byte SMB file: 200 OK on full GET, 416 on Range.
        let empty_smb = Arc::new(MockSmbOpener::new());
        let empty_file = MockSmbFile::new(Vec::new());
        empty_smb.put_handler(
            "nas/share/empty.mp4",
            move |_| Ok(empty_file.clone_handle()),
        );
        let empty_server =
            GatewayServer::start(Arc::new(MockHttpUpstream::new()), empty_smb, fast_config())
                .await
                .unwrap();
        media.url = "smb://nas/share/empty.mp4".into();
        media.headers.clear();
        let es = empty_server.open(&media).unwrap();
        let mut ec = LoopbackClient::connect(empty_server.local_addr()).await;
        let e_full = ec
            .request("GET", &path_and_query(es.url()), None, true)
            .await;
        assert_eq!(e_full.status, 200);
        assert_eq!(e_full.header("content-length"), Some("0"));
        assert!(e_full.body.is_empty());
        let e_rng = ec
            .request("GET", &path_and_query(es.url()), Some("bytes=0-0"), true)
            .await;
        assert_eq!(e_rng.status, 416);
        assert_eq!(e_rng.header("content-range"), Some("bytes */0"));
    });
}

#[test]
fn smb_errors_reconnect_once_on_network_drop_and_report_localized_reasons() {
    run_async(async {
        let smb = Arc::new(MockSmbOpener::new());
        let data = pattern_bytes(4096, 91);

        // Retryable network error on first open succeeds on reconnect attempt 2.
        let attempts = Arc::new(AtomicUsize::new(0));
        let attempts2 = Arc::clone(&attempts);
        let ok_file = MockSmbFile::new(data.clone());
        smb.put_handler("nas/s/flaky.mkv", move |_| {
            if attempts2.fetch_add(1, Ordering::SeqCst) == 0 {
                return Err(SmbError::Network("connection dropped".into()));
            }
            Ok(ok_file.clone_handle())
        });

        // Non-retryable errors map to distinct statuses and record localized `reason`.
        smb.put_handler("nas/s/login.mkv", |_| Err(SmbError::Login));
        smb.put_handler("nas/s/missing.mkv", |_| Err(SmbError::NotFound));
        smb.put_handler("nas/s/dir.mkv", |_| {
            Err(SmbError::WrongKind(Kind::Directory))
        });

        let server = GatewayServer::start(Arc::new(MockHttpUpstream::new()), smb, fast_config())
            .await
            .unwrap();

        let s_flaky = server
            .open(&media_with("smb://nas/s/flaky.mkv", None, false))
            .unwrap();
        let mut c0 = LoopbackClient::connect(server.local_addr()).await;
        let r0 = c0
            .request("GET", &path_and_query(s_flaky.url()), None, false)
            .await;
        assert_eq!(r0.status, 200);
        assert_eq!(r0.body, data);
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        assert!(s_flaky.take_last_error().is_none());

        for (url, expected_status) in [
            ("smb://nas/s/login.mkv", 403),
            ("smb://nas/s/missing.mkv", 404),
            ("smb://nas/s/dir.mkv", 400),
        ] {
            let s = server.open(&media_with(url, None, false)).unwrap();
            let mut c = LoopbackClient::connect(server.local_addr()).await;
            let r = c
                .request("GET", &path_and_query(s.url()), None, false)
                .await;
            assert_eq!(r.status, expected_status, "{url}");
            let err_json = s.take_last_error().expect("SMB error must be recorded");
            assert!(err_json.contains("\"code\":\"ERROR_CODE_IO_UNSPECIFIED\""));
            assert!(err_json.contains("\"reason\":"));
        }

        // Mid-body SMB read error (after first 256 KiB chunk committed headers) closes cleanly
        // without injecting HTTP/1.1 502 into the stream body and records localized SMB error.
        struct MidBodyFailSmb {
            first_chunk: Vec<u8>,
            total_len: u64,
        }
        impl crate::gateway::upstream::PositionalFile for MidBodyFailSmb {
            fn len(&self) -> u64 {
                self.total_len
            }
            fn read_at(&self, buf: &mut [u8], position: u64) -> Result<usize, SmbError> {
                if position == 0 {
                    let n = buf.len().min(self.first_chunk.len());
                    buf[..n].copy_from_slice(&self.first_chunk[..n]);
                    return Ok(n);
                }
                Err(SmbError::Network("SMB socket broken".into()))
            }
        }
        let first = pattern_bytes(256 * 1024, 33);
        let smb_mid = Arc::new(MockSmbOpener::new());
        let first_clone = first.clone();
        smb_mid.put_handler("nas/s/drop.mkv", move |_| {
            Ok(Arc::new(MidBodyFailSmb {
                first_chunk: first_clone.clone(),
                total_len: 512 * 1024,
            }))
        });
        let mid_server =
            GatewayServer::start(Arc::new(MockHttpUpstream::new()), smb_mid, fast_config())
                .await
                .unwrap();
        let mid_session = mid_server
            .open(&media_with("smb://nas/s/drop.mkv", None, false))
            .unwrap();
        let mut mc = LoopbackClient::connect(mid_server.local_addr()).await;
        mc.write_request("GET", &path_and_query(mid_session.url()), None, true)
            .await;
        let (status, hdrs) = mc.read_head().await;
        assert_eq!(status, 200);
        assert_eq!(
            hdrs.get("content-length").map(String::as_str),
            Some("524288")
        );
        let received = mc.drain_to_eof().await;
        assert_eq!(received.len(), first.len());
        assert_eq!(received, first);
        assert!(!String::from_utf8_lossy(&received).contains("HTTP/1.1 502"));
        let mid_err = mid_session
            .take_last_error()
            .expect("mid-body SMB error recorded");
        assert!(mid_err.contains("\"reason\":"));
    });
}
