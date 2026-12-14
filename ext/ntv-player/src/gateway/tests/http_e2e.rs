//! Real TCP end-to-end tests using `ReqwestUpstream` against local HTTP/1.1 origin servers:
//! header forwarding, cross-origin credential stripping while preserving Referer, progressive
//! relay with response header overrides, transport probing, external subtitle fetching, and shutdown.

use std::{
    collections::{BTreeMap, HashMap},
    net::{Ipv4Addr, SocketAddr},
    sync::{Arc, Mutex},
};

use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
};

use crate::{
    gateway::{
        GatewayServer, SessionKind, fetch_subtitle_async, open, probe_transport_async,
        upstream::{DEFAULT_USER_AGENT, ReqwestUpstream},
    },
    media::{PlayMedia, StreamHint},
};

use super::{
    LoopbackClient, MockSmbFile, MockSmbOpener, extract_proxy_paths, fast_config, path_and_query,
    pattern_bytes, run_async,
};

#[derive(Clone)]
struct OriginResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

#[derive(Clone, Debug)]
struct CapturedRequest {
    path: String,
    headers: HashMap<String, String>,
}

/// Spawns a tiny local HTTP/1.1 origin server returning scripted responses and recording headers.
async fn spawn_origin(
    routes: HashMap<String, OriginResponse>,
) -> (SocketAddr, Arc<Mutex<Vec<CapturedRequest>>>) {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let captured: Arc<Mutex<Vec<CapturedRequest>>> = Arc::new(Mutex::new(Vec::new()));
    let cap_clone = Arc::clone(&captured);
    let routes = Arc::new(routes);

    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let cap = Arc::clone(&cap_clone);
            let routes = Arc::clone(&routes);
            tokio::spawn(async move {
                let (r, mut w) = socket.into_split();
                let mut reader = BufReader::new(r);
                let mut req_line = String::new();
                if reader.read_line(&mut req_line).await.unwrap_or(0) == 0 {
                    return;
                }
                let path = req_line.split_whitespace().nth(1).unwrap_or("/").to_owned();
                let mut hdrs = HashMap::new();
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                        break;
                    }
                    let t = line.trim_end_matches(['\r', '\n']);
                    if t.is_empty() {
                        break;
                    }
                    if let Some((k, v)) = t.split_once(':') {
                        hdrs.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
                    }
                }
                cap.lock().unwrap().push(CapturedRequest {
                    path: path.clone(),
                    headers: hdrs,
                });

                let resp = routes.get(&path).cloned().unwrap_or(OriginResponse {
                    status: 404,
                    headers: Vec::new(),
                    body: Vec::new(),
                });
                let reason = match resp.status {
                    200 => "OK",
                    206 => "Partial Content",
                    302 => "Found",
                    404 => "Not Found",
                    _ => "Status",
                };
                let mut head = format!(
                    "HTTP/1.1 {} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    resp.status,
                    resp.body.len()
                );
                for (k, v) in &resp.headers {
                    head.push_str(&format!("{k}: {v}\r\n"));
                }
                head.push_str("\r\n");
                let _ = w.write_all(head.as_bytes()).await;
                let _ = w.write_all(&resp.body).await;
                let _ = w.flush().await;
            });
        }
    });

    (addr, captured)
}

#[test]
fn real_http_forwards_headers_strips_credentials_across_origin_redirect_and_keeps_referer() {
    run_async(async {
        let seg_bytes = pattern_bytes(2048, 55);

        // Origin B (different port -> different origin): serves redirected HLS playlist + segment.
        let mut routes_b = HashMap::new();
        routes_b.insert(
            "/cdn/v2/index.m3u8".to_owned(),
            OriginResponse {
                status: 200,
                headers: vec![(
                    "Content-Type".into(),
                    "application/vnd.apple.mpegurl".into(),
                )],
                body: b"#EXTM3U\n#EXTINF:4,\nseg0.ts\n#EXT-X-ENDLIST\n".to_vec(),
            },
        );
        routes_b.insert(
            "/cdn/v2/seg0.ts".to_owned(),
            OriginResponse {
                status: 200,
                headers: vec![("Content-Type".into(), "video/mp2t".into())],
                body: seg_bytes.clone(),
            },
        );
        let (addr_b, cap_b) = spawn_origin(routes_b).await;

        // Origin A redirects `/play.m3u8` -> Origin B `/cdn/v2/index.m3u8`.
        let mut routes_a = HashMap::new();
        routes_a.insert(
            "/play.m3u8".to_owned(),
            OriginResponse {
                status: 302,
                headers: vec![(
                    "Location".into(),
                    format!("http://{addr_b}/cdn/v2/index.m3u8"),
                )],
                body: Vec::new(),
            },
        );
        let (addr_a, cap_a) = spawn_origin(routes_a).await;

        let upstream = Arc::new(ReqwestUpstream::new_no_proxy().unwrap());
        let server = GatewayServer::start(upstream, Arc::new(MockSmbOpener::new()), fast_config())
            .await
            .unwrap();

        let media = PlayMedia {
            url: format!("http://{addr_a}/play.m3u8"),
            headers: BTreeMap::from([
                (
                    "Referer".to_owned(),
                    "https://episode.example/watch".to_owned(),
                ),
                ("User-Agent".to_owned(), "CustomPlayer/2.0".to_owned()),
                ("Cookie".to_owned(), "session=secret-cookie".to_owned()),
                ("Authorization".to_owned(), "Bearer top-secret".to_owned()),
                ("X-Trace".to_owned(), "abc123".to_owned()),
            ]),
            response_headers: Some(BTreeMap::from([(
                "X-Proxy-Tag".to_owned(),
                "desktop-gw".to_owned(),
            )])),
            stream_hint: Some(StreamHint::Hls),
            ..Default::default()
        };
        let session = server.open(&media).unwrap();
        let mut client = LoopbackClient::connect(server.local_addr()).await;
        let pl = client
            .request("GET", &path_and_query(session.url()), None, true)
            .await;
        assert_eq!(pl.status, 200);
        assert_eq!(pl.header("x-proxy-tag"), Some("desktop-gw"));
        let pl_text = String::from_utf8(pl.body).unwrap();
        // Relative segment `seg0.ts` resolved against Origin B's post-redirect URL `/cdn/v2/`.
        assert!(
            pl_text.contains(&format!(
                "http%3A%2F%2F127.0.0.1%3A{}%2Fcdn%2Fv2%2Fseg0.ts",
                addr_b.port()
            )),
            "{pl_text}"
        );

        // Origin A received all episode headers including credentials.
        let req_a = cap_a.lock().unwrap()[0].clone();
        assert_eq!(
            req_a.headers.get("referer").map(String::as_str),
            Some("https://episode.example/watch")
        );
        assert_eq!(
            req_a.headers.get("user-agent").map(String::as_str),
            Some("CustomPlayer/2.0")
        );
        assert_eq!(
            req_a.headers.get("cookie").map(String::as_str),
            Some("session=secret-cookie")
        );
        assert_eq!(
            req_a.headers.get("authorization").map(String::as_str),
            Some("Bearer top-secret")
        );
        assert_eq!(
            req_a.headers.get("x-trace").map(String::as_str),
            Some("abc123")
        );

        // Origin B (cross-origin redirect target) MUST NOT receive Cookie or Authorization,
        // while keeping episode Referer, User-Agent, and custom headers intact.
        let req_b = cap_b.lock().unwrap()[0].clone();
        assert_eq!(req_b.path, "/cdn/v2/index.m3u8");
        assert!(
            !req_b.headers.contains_key("cookie"),
            "Cookie leaked across origin!"
        );
        assert!(
            !req_b.headers.contains_key("authorization"),
            "Authorization leaked across origin!"
        );
        assert_eq!(
            req_b.headers.get("referer").map(String::as_str),
            Some("https://episode.example/watch")
        );
        assert_eq!(
            req_b.headers.get("user-agent").map(String::as_str),
            Some("CustomPlayer/2.0")
        );
        assert_eq!(
            req_b.headers.get("x-trace").map(String::as_str),
            Some("abc123")
        );

        // Fetch segment from rewritten URL.
        let seg_paths = extract_proxy_paths(&pl_text);
        let seg = client
            .request("GET", &seg_paths[0], Some("bytes=0-"), true)
            .await;
        assert_eq!(seg.status, 206);
        assert_eq!(seg.body, seg_bytes);
    });
}

#[test]
fn progressive_relay_transport_probe_subtitle_fetch_and_clean_shutdown() {
    run_async(async {
        let movie = pattern_bytes(1024, 99);
        let sub_srt = b"1\n00:00:01,000 --> 00:00:03,000\nHello desktop\n".to_vec();

        let mut routes = HashMap::new();
        routes.insert(
            "/movie.mp4".to_owned(),
            OriginResponse {
                status: 200,
                headers: vec![("Content-Type".into(), "video/mp4".into())],
                body: movie.clone(),
            },
        );
        routes.insert(
            "/extless-hls".to_owned(),
            OriginResponse {
                status: 200,
                headers: vec![("Content-Type".into(), "text/plain".into())],
                body: b"#EXTM3U\n#EXT-X-VERSION:3\n".to_vec(),
            },
        );
        routes.insert(
            "/extless-dash".to_owned(),
            OriginResponse {
                status: 200,
                headers: vec![("Content-Type".into(), "application/octet-stream".into())],
                body: b"<?xml version=\"1.0\"?><MPD xmlns=\"urn:mpeg:dash:schema:mpd:2011\"></MPD>"
                    .to_vec(),
            },
        );
        routes.insert(
            "/sub.srt".to_owned(),
            OriginResponse {
                status: 200,
                headers: vec![(
                    "Content-Type".into(),
                    "application/x-subrip; charset=utf-8".into(),
                )],
                body: sub_srt.clone(),
            },
        );
        let (addr, cap) = spawn_origin(routes).await;

        let upstream = Arc::new(ReqwestUpstream::new_no_proxy().unwrap());
        let smb = Arc::new(MockSmbOpener::new());
        let smb_sub = MockSmbFile::new(sub_srt.clone());
        smb.put_handler("nas/subs/ep1.srt", move |_| Ok(smb_sub.clone_handle()));

        // 1. Transport probing sniffs extensionless HLS, DASH, and MP4 accurately.
        let empty = BTreeMap::new();
        assert_eq!(
            probe_transport_async(
                upstream.as_ref(),
                &format!("http://{addr}/extless-hls"),
                &empty
            )
            .await,
            StreamHint::Hls
        );
        assert_eq!(
            probe_transport_async(
                upstream.as_ref(),
                &format!("http://{addr}/extless-dash"),
                &empty
            )
            .await,
            StreamHint::Dash
        );
        assert_eq!(
            probe_transport_async(
                upstream.as_ref(),
                &format!("http://{addr}/movie.mp4"),
                &empty
            )
            .await,
            StreamHint::Progressive
        );

        // Verify default User-Agent is sent when episode omits User-Agent.
        assert_eq!(
            cap.lock().unwrap()[0]
                .headers
                .get("user-agent")
                .map(String::as_str),
            Some(DEFAULT_USER_AGENT)
        );

        // 2. External subtitle fetch works for both HTTP and SMB and enforces max_bytes cap.
        let (ct, got_http) = fetch_subtitle_async(
            upstream.as_ref(),
            smb.clone(),
            &format!("http://{addr}/sub.srt"),
            &empty,
            1024,
        )
        .await
        .unwrap();
        assert_eq!(ct.as_deref(), Some("application/x-subrip; charset=utf-8"));
        assert_eq!(got_http, sub_srt);
        assert!(
            fetch_subtitle_async(
                upstream.as_ref(),
                smb.clone(),
                &format!("http://{addr}/sub.srt"),
                &empty,
                8,
            )
            .await
            .is_err()
        );

        let (smb_ct, got_smb) = fetch_subtitle_async(
            upstream.as_ref(),
            smb.clone(),
            "smb://nas/subs/ep1.srt",
            &empty,
            1024,
        )
        .await
        .unwrap();
        assert_eq!(smb_ct, None);
        assert_eq!(got_smb, sub_srt);
        assert!(
            fetch_subtitle_async(
                upstream.as_ref(),
                smb.clone(),
                "smb://nas/subs/ep1.srt",
                &empty,
                8
            )
            .await
            .is_err()
        );

        // 3. Progressive HTTP relay session serves bytes + response_headers overrides.
        let server = GatewayServer::start(upstream, smb, fast_config())
            .await
            .unwrap();
        let prog_media = PlayMedia {
            url: format!("http://{addr}/movie.mp4"),
            response_headers: Some(BTreeMap::from([(
                "Content-Type".into(),
                "video/x-matroska".into(),
            )])),
            ..Default::default()
        };
        let session = server.open(&prog_media).unwrap();
        assert_eq!(session.kind(), SessionKind::Http);
        let mut client = LoopbackClient::connect(server.local_addr()).await;
        let resp = client
            .request(
                "GET",
                &path_and_query(session.url()),
                Some("bytes=0-127"),
                false,
            )
            .await;
        assert_eq!(resp.status, 206);
        assert_eq!(resp.header("content-type"), Some("video/x-matroska"));
        assert_eq!(resp.body, &movie[..128]);

        // 4. Clean server shutdown closes listener and rejects new connections.
        let bound = server.local_addr();
        server.shutdown();
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        assert!(tokio::net::TcpStream::connect(bound).await.is_err());
    });
}

#[test]
fn process_wide_open_starts_lazily_and_stops_when_last_session_drops() {
    let media = PlayMedia {
        url: "https://cdn.example/lifecycle/index.m3u8".into(),
        stream_hint: Some(StreamHint::Hls),
        ..Default::default()
    };
    let s1 = open(&media).unwrap();
    let s2 = open(&media).unwrap();
    let port1 = url::Url::parse(s1.url()).unwrap().port().unwrap();
    let port2 = url::Url::parse(s2.url()).unwrap().port().unwrap();
    assert_eq!(
        port1, port2,
        "concurrent sessions share one loopback listener"
    );
    assert!(s1.url().starts_with("http://127.0.0.1:"));

    drop(s1);
    // Listener stays alive while s2 is open.
    assert!(std::net::TcpStream::connect((Ipv4Addr::LOCALHOST, port2)).is_ok());

    drop(s2);
    // Once the last session closes, the loopback server shuts down cleanly.
    let mut stopped = false;
    for _ in 0..40 {
        if std::net::TcpStream::connect((Ipv4Addr::LOCALHOST, port2)).is_err() {
            stopped = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(15));
    }
    assert!(
        stopped,
        "loopback listener should stop when the last session closes"
    );

    // Concurrent interleaved open + drop across threads must never bind a session to a dead port.
    let mut threads = Vec::new();
    for _ in 0..4 {
        let m = media.clone();
        threads.push(std::thread::spawn(move || {
            for _ in 0..25 {
                let s = open(&m).unwrap();
                let port = url::Url::parse(s.url()).unwrap().port().unwrap();
                assert!(
                    std::net::TcpStream::connect((Ipv4Addr::LOCALHOST, port)).is_ok(),
                    "session returned dead port {port}"
                );
                drop(s);
            }
        }));
    }
    for t in threads {
        t.join().unwrap();
    }
}
