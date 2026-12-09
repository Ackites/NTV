//! Reproducible release micro-benchmarks for `ntv-player` (`ads::strip`, `cast::rewrite`, `cast::http`/`soap`, `downloads::parse_list`, `PlayMedia`).
//!
//! Run with:
//! `cargo test --release --manifest-path ext/ntv-player/Cargo.toml bench -- --ignored --nocapture --test-threads=1`

use std::{
    hint::black_box,
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    thread,
    time::Instant,
};

use crate::{
    PlayMedia, ads,
    cast::{http, rewrite, soap},
    downloads,
};

fn median_us(iters: usize, mut f: impl FnMut()) -> f64 {
    // Warm up caches and branch predictors
    for _ in 0..iters.clamp(3, 10) {
        f();
    }
    let mut samples = Vec::with_capacity(iters);
    for _ in 0..iters {
        let start = Instant::now();
        f();
        samples.push(start.elapsed().as_nanos() as f64 / 1_000.0);
    }
    samples.sort_by(f64::total_cmp);
    samples[samples.len() / 2]
}

fn synthetic_many_units(units: usize, segs_per_unit: usize) -> String {
    use std::fmt::Write;
    let mut s = String::with_capacity(units * segs_per_unit * 40);
    s.push_str("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n");
    let mut idx = 0usize;
    for u in 0..units {
        if u > 0 {
            s.push_str("#EXT-X-DISCONTINUITY\n");
        }
        // Splice a 5-segment ad break halfway through
        if u == units / 2 {
            for a in 0..5 {
                let _ = writeln!(s, "#EXTINF:3.333333,\n/adjump/ad_{a:04}.ts");
            }
            continue;
        }
        for _ in 0..segs_per_unit {
            let _ = writeln!(s, "#EXTINF:4.000000,\n6015e9bb6130{idx:05}.ts");
            idx += 1;
        }
    }
    s.push_str("#EXT-X-ENDLIST\n");
    s
}

#[test]
#[ignore]
fn bench_ads_strip() {
    let fixtures: &[(&str, &str, &str)] = &[
        (
            "bf-173037",
            "https://v.site22.example/video/shiwankuanghuarumenglai/83a54c6b1c74/index.m3u8",
            include_str!("../tests/fixtures/ads/bf-173037.m3u8"),
        ),
        (
            "ff-99890",
            "https://vod.site24.example/20261018/4054_5487e79f/3000k/hls/mixed.m3u8",
            include_str!("../tests/fixtures/ads/ff-99890.m3u8"),
        ),
        (
            "lz-164325",
            "https://v.site12.example/20261030/17659_5fa67f8e/2000k/hls/index.m3u8",
            include_str!("../tests/fixtures/ads/lz-164325.m3u8"),
        ),
        (
            "lz-168175",
            "https://site50.example/20261126/2134_82d5bfd7/2000k/hls/mixed.m3u8",
            include_str!("../tests/fixtures/ads/lz-168175.m3u8"),
        ),
        (
            "ry-87970",
            "https://svip.site67.example/20261009/12620_a2189f1e/2000k/hls/index.m3u8",
            include_str!("../tests/fixtures/ads/ry-87970.m3u8"),
        ),
    ];

    let mut total_bytes = 0usize;
    let mut sum_us = 0.0f64;
    for &(name, uri, text) in fixtures {
        let us = median_us(200, || {
            black_box(ads::strip(black_box(uri), black_box(text)));
        });
        let mb_s = (text.len() as f64 / (1024.0 * 1024.0)) / (us / 1_000_000.0);
        println!(
            "[bench] ads::strip {name:<10} ({:>6} B): {:>8.2} us ({:>7.1} MB/s)",
            text.len(),
            us,
            mb_s
        );
        total_bytes += text.len();
        sum_us += us;
    }
    println!(
        "[bench] ads::strip 5-fixture sum ({:>6} B): {:>8.2} us",
        total_bytes, sum_us
    );

    let big = synthetic_many_units(1000, 10);
    let uri = "https://site50.example/20261126/2134_82d5bfd7/2000k/hls/mixed.m3u8";
    let res = ads::strip(uri, &big).expect("synthetic ad must be stripped");
    assert_eq!((res.groups, res.segments), (1, 5));
    let us = median_us(30, || {
        black_box(ads::strip(black_box(uri), black_box(&big)));
    });
    let mb_s = (big.len() as f64 / (1024.0 * 1024.0)) / (us / 1_000_000.0);
    println!(
        "[bench] ads::strip synth-1000u ({:>6} B): {:>8.2} us ({:>7.1} MB/s)",
        big.len(),
        us,
        mb_s
    );
}

#[test]
#[ignore]
fn bench_cast_rewrite() {
    let base = "http://192.168.1.5:39000/a1b2c3d4e5f6a1b2c3d4e5f6";
    let cases = [
        (
            "ff-99890",
            "https://vod.site24.example/20261018/4054_5487e79f/3000k/hls/mixed.m3u8",
            include_str!("../tests/fixtures/ads/ff-99890.m3u8"),
        ),
        (
            "lz-164325",
            "https://v.site12.example/20261030/17659_5fa67f8e/2000k/hls/index.m3u8",
            include_str!("../tests/fixtures/ads/lz-164325.m3u8"),
        ),
    ];
    for &(name, url, text) in &cases {
        for relay in [false, true] {
            let us = median_us(150, || {
                black_box(rewrite::rewrite(
                    black_box(url),
                    black_box(text),
                    black_box(base),
                    relay,
                ));
            });
            let mb_s = (text.len() as f64 / (1024.0 * 1024.0)) / (us / 1_000_000.0);
            println!(
                "[bench] cast::rewrite {name:<9} relay={relay:<5} ({:>6} B): {:>8.2} us ({:>7.1} MB/s)",
                text.len(),
                us,
                mb_s
            );
        }
    }
}

#[test]
#[ignore]
fn bench_cast_http_and_soap() {
    // 1. Chunked HTTP response read (64 KiB across 16 x 4 KiB chunks)
    let mut chunked = Vec::from(
        b"HTTP/1.1 200 OK\r\nContent-Type: text/xml\r\nTransfer-Encoding: chunked\r\n\r\n"
            .as_slice(),
    );
    let payload = vec![b'x'; 4096];
    for _ in 0..16 {
        chunked.extend_from_slice(b"1000\r\n");
        chunked.extend_from_slice(&payload);
        chunked.extend_from_slice(b"\r\n");
    }
    chunked.extend_from_slice(b"0\r\n\r\n");

    let chunk_us = median_us(500, || {
        let r = http::read_response(black_box(chunked.as_slice())).unwrap();
        black_box(r);
    });
    println!(
        "[bench] cast::http::read_response chunked-64KB: {:>8.2} us",
        chunk_us
    );

    // 2. SOAP envelope + DIDL formatting
    let didl_us = median_us(2000, || {
        let meta = soap::didl(
            black_box(
                "http://192.168.1.5:39000/abc/m?u=https%3A%2F%2Fcdn.example%2Fv%2Findex.m3u8&a=1",
            ),
            black_box("Test Movie Episode 01"),
            "application/vnd.apple.mpegurl",
        );
        let env = soap::envelope(
            "urn:schemas-upnp-org:service:AVTransport:1",
            "SetAVTransportURI",
            &[
                ("InstanceID", "0"),
                ("CurrentURI", "http://192.168.1.5:39000/abc/m?u=x"),
                ("CurrentURIMetaData", &meta),
            ],
        );
        black_box(env);
    });
    println!(
        "[bench] cast::soap::didl+envelope:              {:>8.2} us",
        didl_us
    );

    // 3. Loopback SOAP position() RTT (tests TCP_NODELAY + single write_all + XML parsing)
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let url = format!("http://{addr}/av");
    let reply = "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\"><s:Body>\
        <u:GetPositionInfoResponse xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\">\
        <Track>1</Track><TrackDuration>0:46:06</TrackDuration><RelTime>0:12:34</RelTime>\
        </u:GetPositionInfoResponse></s:Body></s:Envelope>";
    let resp = format!(
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
        reply.len()
    );
    let server = thread::spawn(move || {
        for stream in listener.incoming().take(210) {
            let Ok(mut stream) = stream else { break };
            let _ = stream.set_nodelay(true);
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut len = 0usize;
            let mut line = String::new();
            loop {
                line.clear();
                if reader.read_line(&mut line).unwrap_or(0) == 0 || line.trim().is_empty() {
                    break;
                }
                if let Some((k, v)) = line.split_once(':')
                    && k.eq_ignore_ascii_case("content-length")
                {
                    len = v.trim().parse().unwrap_or(0);
                }
            }
            let mut body = vec![0u8; len];
            let _ = reader.read_exact(&mut body);
            let _ = stream.write_all(resp.as_bytes());
        }
    });
    let rtt_us = median_us(200, || {
        let pos = soap::position(black_box(&url)).unwrap();
        black_box(pos);
    });
    drop(server);
    println!(
        "[bench] cast::soap::position loopback RTT:      {:>8.2} us",
        rtt_us
    );
}

#[test]
#[ignore]
fn bench_downloads_parse_list() {
    let mut items = Vec::with_capacity(200);
    for i in 0..200 {
        let meta = serde_json::json!({
            "media": {
                "catalog": "douban",
                "id": format!("subject-{i}"),
                "title": format!("Example Series Title {i}"),
                "poster": format!("https://img.example.com/p/{i}.jpg"),
                "year": 2025,
                "kind": "tv"
            },
            "instance": "quark-1",
            "sourceName": "Quark Cloud",
            "itemId": format!("fid-{i}"),
            "lineName": "4K HDR",
            "episodeIndex": i % 24,
            "episodeName": format!("EP{:02}", (i % 24) + 1),
            "episode": {
                "name": format!("EP{:02}", (i % 24) + 1),
                "url": format!("fid:abcdef{i:08}"),
                "playable": true,
                "resolve": true,
                "connections": 4
            }
        })
        .to_string();
        items.push(serde_json::json!({
            "id": format!("douban:subject-{i}|4K HDR|{}", i % 24),
            "media": {
                "url": format!("https://dl.cloud.example/file/{i}.mkv?sign=abcdef1234567890"),
                "headers": {
                    "Referer": "https://pan.quark.cn/",
                    "User-Agent": "Mozilla/5.0"
                },
                "key": format!("fid:abcdef{i:08}"),
                "connections": 4,
                "renewable": true,
                "expiresAt": 1790000000000.0
            },
            "renew": false,
            "meta": meta,
            "state": if i < 198 { "done" } else { "downloading" },
            "percent": if i < 198 { 100.0 } else { 42.5 },
            "bytes": 1_500_000_000.0,
            "addedAt": 1780000000000.0 + i as f64
        }));
    }
    let json = serde_json::Value::Array(items).to_string();
    let parsed = downloads::parse_list(&json);
    assert_eq!(parsed.len(), 200);
    let us = median_us(150, || {
        black_box(downloads::parse_list(black_box(&json)));
    });
    let mb_s = (json.len() as f64 / (1024.0 * 1024.0)) / (us / 1_000_000.0);
    println!(
        "[bench] downloads::parse_list 200 items ({:>6} B): {:>8.2} us ({:>7.1} MB/s)",
        json.len(),
        us,
        mb_s
    );
}

#[test]
#[ignore]
fn bench_play_media_checks() {
    let media = PlayMedia {
        url: "https://cdn.example.com/2026/01/movie_4k_hdr_remux.MKV?token=1234567890abcdef"
            .to_owned(),
        key: "https://cdn.example.com/2026/01/movie_4k_hdr_remux.MKV".to_owned(),
        connections: 4,
        renewable: true,
        ..PlayMedia::default()
    };
    let us = median_us(200, || {
        let mut acc = 0usize;
        for _ in 0..10_000 {
            let m = black_box(&media);
            acc += usize::from(m.is_hls())
                + usize::from(m.is_dash())
                + usize::from(m.is_disc_image())
                + usize::from(m.transfers());
        }
        black_box(acc);
    });
    println!(
        "[bench] PlayMedia checks x10,000:               {:>8.2} us",
        us
    );
}
