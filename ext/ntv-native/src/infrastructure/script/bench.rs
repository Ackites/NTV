//! Timing measurements of the plugin runtime (not a functional test, not run by default):
//! `cargo test --release bench -- --ignored --nocapture`
//!
//! They measure: an empty call (creating a runtime and an environment, installing the host objects, parsing a minimal module), parsing the built-in Douban plugin,
//! parsing 83 KB of JSON alone, one full call (the Douban plugin parsing a page of a real list sample); the Apple CMS plugin searching a page of a real resource site sample
//! (87 KB of JSON and 51 KB of Ocean CMS XML, including play string parsing); `html.parse` parsing a list page of about 100 KB and taking 300 entries out of it;
//! the Apple CMS fetching a detail of 5 lines × 1000 episodes, and the cost of a result that size crossing back from JS to Rust.

use std::{rc::Rc, time::Instant};

use super::{FetchFuture, Fetcher, Sandbox, Services, block_on, call};
use crate::{
    application::builtins,
    infrastructure::http::{Reply, Request},
};

const ROUNDS: u32 = 200;

/// Every request returns the same Douban list sample.
struct Fixture(String);

impl Fetcher for Fixture {
    fn send(&self, _: Request) -> FetchFuture {
        let body = self.0.clone();
        Box::pin(async move { Ok(Reply::text(body)) })
    }
}

fn time(label: &str, mut f: impl FnMut()) {
    f();
    let start = Instant::now();
    for _ in 0..ROUNDS {
        f();
    }
    let each = start.elapsed() / ROUNDS;
    println!("{label:<28} {:>8.3} ms", each.as_secs_f64() * 1000.0);
}

const PROBE: &str = "// ==NTVPlugin==\n// @id p\n// @name p\n// @version 1\n// @api 2\n// @provides catalog\n// ==/NTVPlugin==\n\
    export function nothing() {}\n\
    export async function parseOnly() { return JSON.parse(await http.get(\"https://m.douban.com/x\")).total; }";

#[test]
#[ignore = "timing measurements, run by hand"]
fn bench() {
    let douban = builtins::script("douban");
    let fixture = std::fs::read_to_string(format!(
        "{}/tests/fixtures/douban/collection-movie_top250.json",
        env!("CARGO_MANIFEST_DIR")
    ))
    .unwrap();
    let services = Services::with_fetcher(Rc::new(Fixture(fixture)));
    let hosts = ["m.douban.com".to_owned()];
    let run = |source: &str, export: &str, args: &[serde_json::Value]| {
        let sandbox = Sandbox {
            plugin: "bench",
            hosts: &hosts,
            config: &[],
            services: services.clone(),
        };
        block_on(call(source, &sandbox, export, args)).unwrap();
    };

    time("empty call (environment + minimal module)", || {
        run(PROBE, "nothing", &[])
    });
    time("catalog.home() (the Douban plugin)", || {
        run(douban, "catalog.home", &[])
    });
    time("parsing 83 KB of JSON only", || {
        run(PROBE, "parseOnly", &[])
    });
    time("catalog.list() (20 titles)", || {
        run(
            douban,
            "catalog.list",
            &[serde_json::json!("movie_top250"), serde_json::json!(1)],
        )
    });

    let maccms = builtins::script("maccms");
    let config = [(
        "api".to_owned(),
        serde_json::json!("https://a.com/api.php/provide/vod/"),
    )];
    let hosts = ["*".to_owned()];
    for (label, name) in [
        ("Apple CMS search (JSON, 87 KB)", "lz-search.json"),
        ("Apple CMS search (XML, 51 KB)", "gs-detail-xmlsea.xml"),
    ] {
        let body = std::fs::read_to_string(format!(
            "{}/tests/fixtures/maccms/{name}",
            env!("CARGO_MANIFEST_DIR")
        ))
        .unwrap();
        let sandbox = Sandbox {
            plugin: "bench",
            hosts: &hosts,
            config: &config,
            services: Services::with_fetcher(Rc::new(Fixture(body))),
        };
        let args = [serde_json::json!("片"), serde_json::json!(1)];
        time(label, || {
            block_on(call(maccms, &sandbox, "source.search", &args)).unwrap();
        });
    }

    // Scraping: a list page of about 100 KB, taking every entry's link, title and tags
    let item = r#"<li class="item"><a href="/v/1.html" title="片名"><img data-src="/p/1.jpg"></a><span class="tag">HD</span><p class="desc">简介文字简介文字简介文字简介文字简介文字简介文字</p></li>"#;
    let page = format!(
        "<html><head><title>列表</title></head><body><div class=\"nav\"></div><ul class=\"list\">{}</ul></body></html>",
        item.repeat(300)
    );
    let probe = "export async function scrape() {\n\
        const doc = html.parse(await http.get(\"https://a.com/list\"));\n\
        return doc.select(\"ul.list > li.item\").map((li) => ({ href: li.selectOne(\"a\").attr(\"href\"), title: li.selectOne(\"a\").attr(\"title\"), tag: li.selectOne(\".tag\").text }));\n\
    }";
    let sandbox = Sandbox {
        plugin: "bench",
        hosts: &hosts,
        config: &[],
        services: Services::with_fetcher(Rc::new(Fixture(page.clone()))),
    };
    let label = format!("HTML scraping ({} KB, 300 items)", page.len() / 1024);
    time(&label, || {
        block_on(call(probe, &sandbox, "scrape", &[])).unwrap();
    });

    // A very long series (5 lines × 1000 episodes): the cost of parsing the play strings and turning the result back into Rust
    let line: Vec<String> = (1..=1000)
        .map(|i| format!("第{i:04}集$https://cdn.example.com/v/{i}/index.m3u8"))
        .collect();
    let line = line.join("#");
    let play_url = [line.as_str(); 5].join("$$$");
    let huge = serde_json::json!({
        "code": 1, "page": 1, "pagecount": 1,
        "list": [{ "vod_id": 7, "vod_name": "长剧", "vod_play_from": "a$$$b$$$c$$$d$$$e", "vod_play_url": play_url }],
    })
    .to_string();
    let sandbox = Sandbox {
        plugin: "bench",
        hosts: &hosts,
        config: &config,
        services: Services::with_fetcher(Rc::new(Fixture(huge.clone()))),
    };
    let label = format!(
        "Apple CMS detail (5 × 1000 episodes, {} KB)",
        huge.len() / 1024
    );
    time(&label, || {
        block_on(call(
            maccms,
            &sandbox,
            "source.detail",
            &[serde_json::json!("7")],
        ))
        .unwrap();
    });
    let probe =
        "export async function echo() { return JSON.parse(await http.get(\"https://a.com/x\")); }";
    time(
        "  of which: the result back to Rust (the same size)",
        || {
            block_on(call(probe, &sandbox, "echo", &[])).unwrap();
        },
    );
}

#[test]
#[ignore = "timing measurements, run by hand"]
fn bench_host_and_plugins() {
    use std::collections::HashMap;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    use super::{Memo, Shares, host::smb::ShareFuture};

    struct DelayedRoutes {
        delay: Duration,
        routes: Arc<HashMap<String, Reply>>,
        hits: Arc<AtomicUsize>,
    }

    impl Fetcher for DelayedRoutes {
        fn send(&self, req: Request) -> FetchFuture {
            self.hits.fetch_add(1, Ordering::Relaxed);
            let delay = self.delay;
            // Match exact URL or prefix without query string
            let reply = self
                .routes
                .get(&req.url)
                .or_else(|| {
                    self.routes
                        .get(req.url.split('?').next().unwrap_or(&req.url))
                })
                .cloned()
                .unwrap_or_else(|| Reply {
                    status: 404,
                    headers: vec![],
                    body: Vec::new(),
                });
            Box::pin(async move {
                if !delay.is_zero() {
                    futures_timer::Delay::new(delay).await;
                }
                Ok(reply)
            })
        }
    }

    struct FakeShares {
        entries: Arc<Vec<ntv_smb::Entry>>,
    }

    impl Shares for FakeShares {
        fn list(&self, _: ntv_smb::SmbAddress, _: ntv_smb::Credentials) -> ShareFuture {
            let entries = (*self.entries).clone();
            Box::pin(async move { Ok(entries) })
        }
    }

    let run_async = |fut: std::pin::Pin<Box<dyn std::future::Future<Output = ()>>>| {
        futures::executor::LocalPool::new().run_until(fut);
    };
    let _ = &run_async;

    let hosts = ["*".to_owned()];

    // 1. Host bridge: http.request returning a 250 KB JSON body
    let payload_250k = format!(r#"{{"data":"{}"}}"#, "a".repeat(250 * 1024));
    let http_probe = r#"export async function run() {
        const r = await http.request({ url: "https://a.com/big", method: "GET", headers: { "X-Test": "1" } });
        return r.body.length;
    }"#;
    let sandbox = Sandbox {
        plugin: "bench-http",
        hosts: &hosts,
        config: &[],
        services: Services::with_fetcher(Rc::new(Fixture(payload_250k))),
    };
    time("host http.request (250 KB body)", || {
        let v = block_on(call(http_probe, &sandbox, "run", &[])).unwrap();
        assert!(v.as_u64().unwrap() > 250_000);
    });

    // 2. Host bridge: util.hmac (1000x sha256 hex)
    let hmac_probe = r#"export function run() {
        let last = "";
        for (let i = 0; i < 1000; i++) {
            last = util.hmac("sha256", "secret-key", "message-" + i, { encoding: "hex" });
        }
        return last.length;
    }"#;
    time("host util.hmac (1000x sha256)", || {
        let v = block_on(call(hmac_probe, &sandbox, "run", &[])).unwrap();
        assert_eq!(v, serde_json::json!(64));
    });

    // 3. Host bridge: util.parseXml (51 KB Ocean CMS XML)
    let xml_body = std::fs::read_to_string(format!(
        "{}/tests/fixtures/maccms/gs-detail-xmlsea.xml",
        env!("CARGO_MANIFEST_DIR")
    ))
    .unwrap();
    let xml_probe = r#"export async function run() {
        const doc = util.parseXml(await http.get("https://a.com/xml"));
        return doc.children.length;
    }"#;
    let xml_sandbox = Sandbox {
        plugin: "bench-xml",
        hosts: &hosts,
        config: &[],
        services: Services::with_fetcher(Rc::new(Fixture(xml_body))),
    };
    time("host util.parseXml (51 KB XML)", || {
        block_on(call(xml_probe, &xml_sandbox, "run", &[])).unwrap();
    });

    // 4. Host bridge: media.classify (1000 TV episodes + 300 subtitles)
    let mut entries = Vec::with_capacity(1300);
    for i in 1..=1000 {
        entries.push(serde_json::json!({
            "name": format!("Game.of.Thrones.S01E{i:04}.2160p.WEB-DL.H265.HDR.mkv"),
            "dir": false,
            "size": 2_000_000_000u64,
        }));
    }
    for i in 1..=300 {
        entries.push(serde_json::json!({
            "name": format!("Game.of.Thrones.S01E{i:04}.2160p.WEB-DL.H265.HDR.zh-Hans.ass"),
            "dir": false,
            "size": 80_000u64,
        }));
    }
    let entries_arg = serde_json::Value::Array(entries);
    let classify_probe = r#"export function run(entries) {
        const s = media.classify("Game of Thrones S01", entries);
        return s.works.length;
    }"#;
    let rounds_small = 30u32;
    block_on(call(
        classify_probe,
        &sandbox,
        "run",
        std::slice::from_ref(&entries_arg),
    ))
    .unwrap();
    let start = Instant::now();
    for _ in 0..rounds_small {
        block_on(call(
            classify_probe,
            &sandbox,
            "run",
            std::slice::from_ref(&entries_arg),
        ))
        .unwrap();
    }
    println!(
        "{:<44} {:>8.3} ms",
        "host media.classify (1000 ep + 300 sub)",
        (start.elapsed() / rounds_small).as_secs_f64() * 1000.0
    );

    // 5. Host bridge: smb.list (5000 entries JS<->Rust conversion)
    let smb_entries: Arc<Vec<ntv_smb::Entry>> = Arc::new(
        (0..5000)
            .map(|i| ntv_smb::Entry {
                name: format!("Show.S01E{i:04}.1080p.mkv"),
                dir: false,
                size: 1_500_000_000,
            })
            .collect(),
    );
    let mut smb_services = Services::with_fetcher(Rc::new(Fixture(String::new())));
    smb_services.shares = Rc::new(FakeShares {
        entries: smb_entries,
    });
    let smb_sandbox = Sandbox {
        plugin: "bench-smb",
        hosts: &hosts,
        config: &[],
        services: smb_services,
    };
    let smb_probe = r#"export async function run() {
        const list = await smb.list("smb://nas.local/media/tv");
        return list.length;
    }"#;
    block_on(call(smb_probe, &smb_sandbox, "run", &[])).unwrap();
    let start = Instant::now();
    for _ in 0..rounds_small {
        let v = block_on(call(smb_probe, &smb_sandbox, "run", &[])).unwrap();
        assert_eq!(v, serde_json::json!(5000));
    }
    println!(
        "{:<44} {:>8.3} ms",
        "host smb.list bridge (5000 entries)",
        (start.elapsed() / rounds_small).as_secs_f64() * 1000.0
    );

    // 6. Simulated 20 ms RTT plugin flows (real async LocalPool with Delay)
    let rtt = Duration::from_millis(20);
    let mut pool = futures::executor::LocalPool::new();

    // 6a. Douban detail() cold vs warm (cached)
    let douban = builtins::script("douban");
    let d_dir = format!("{}/tests/fixtures/douban", env!("CARGO_MANIFEST_DIR"));
    let mut douban_routes = HashMap::new();
    douban_routes.insert(
        "https://m.douban.com/rexxar/api/v2/movie/1292052".to_owned(),
        Reply::text(std::fs::read_to_string(format!("{d_dir}/movie-1292052.json")).unwrap()),
    );
    douban_routes.insert(
        "https://m.douban.com/rexxar/api/v2/movie/1292052/credits".to_owned(),
        Reply::text(
            std::fs::read_to_string(format!("{d_dir}/movie-1292052-credits.json")).unwrap(),
        ),
    );
    douban_routes.insert(
        "https://m.douban.com/rexxar/api/v2/movie/1292052/photos".to_owned(),
        Reply::text(std::fs::read_to_string(format!("{d_dir}/movie-1292052-photos.json")).unwrap()),
    );
    let douban_hits = Arc::new(AtomicUsize::new(0));
    let douban_services = Services::with_fetcher(Rc::new(DelayedRoutes {
        delay: rtt,
        routes: Arc::new(douban_routes),
        hits: douban_hits.clone(),
    }));
    let douban_hosts = ["m.douban.com".to_owned()];
    let douban_sandbox = Sandbox {
        plugin: "douban",
        hosts: &douban_hosts,
        config: &[],
        services: douban_services,
    };
    let t0 = Instant::now();
    let d1 = pool
        .run_until(call(
            douban,
            &douban_sandbox,
            "catalog.detail",
            &[serde_json::json!("movie/1292052")],
        ))
        .unwrap();
    assert!(d1.is_object(), "douban detail returned null: {d1}");
    let douban_cold = t0.elapsed();
    let hits_cold = douban_hits.load(Ordering::Relaxed);
    let t1 = Instant::now();
    let d2 = pool
        .run_until(call(
            douban,
            &douban_sandbox,
            "catalog.detail",
            &[serde_json::json!("movie/1292052")],
        ))
        .unwrap();
    assert!(d2.is_object());
    let douban_warm = t1.elapsed();
    let hits_warm = douban_hits.load(Ordering::Relaxed) - hits_cold;
    println!(
        "{:<44} {:>8.2} ms (cold, {hits_cold} reqs) | {:>6.2} ms (warm, {hits_warm} reqs)",
        "plugin Douban detail() (20ms RTT)",
        douban_cold.as_secs_f64() * 1000.0,
        douban_warm.as_secs_f64() * 1000.0,
    );

    // 6b. TMDB list() + detail() cold vs warm
    let tmdb = builtins::script("tmdb");
    let t_dir = format!("{}/tests/fixtures/tmdb", env!("CARGO_MANIFEST_DIR"));
    let mut tmdb_routes = HashMap::new();
    tmdb_routes.insert(
        "https://api.themoviedb.org/3/movie/popular".to_owned(),
        Reply::text(std::fs::read_to_string(format!("{t_dir}/movie-popular.json")).unwrap()),
    );
    tmdb_routes.insert(
        "https://api.themoviedb.org/3/movie/278".to_owned(),
        Reply::text(std::fs::read_to_string(format!("{t_dir}/movie-278.json")).unwrap()),
    );
    let tmdb_hits = Arc::new(AtomicUsize::new(0));
    let tmdb_services = Services::with_fetcher(Rc::new(DelayedRoutes {
        delay: rtt,
        routes: Arc::new(tmdb_routes),
        hits: tmdb_hits.clone(),
    }));
    let tmdb_hosts = ["api.themoviedb.org".to_owned()];
    let tmdb_config = [("TMDB_TOKEN".to_owned(), serde_json::json!("bench-tok"))];
    let tmdb_sandbox = Sandbox {
        plugin: "tmdb",
        hosts: &tmdb_hosts,
        config: &tmdb_config,
        services: tmdb_services,
    };
    let t0 = Instant::now();
    let tm1 = pool
        .run_until(call(
            tmdb,
            &tmdb_sandbox,
            "catalog.detail",
            &[serde_json::json!("movie/278")],
        ))
        .unwrap();
    assert!(tm1.is_object(), "tmdb detail returned null: {tm1}");
    let tmdb_cold = t0.elapsed();
    let th_cold = tmdb_hits.load(Ordering::Relaxed);
    let t1 = Instant::now();
    let tm2 = pool
        .run_until(call(
            tmdb,
            &tmdb_sandbox,
            "catalog.detail",
            &[serde_json::json!("movie/278")],
        ))
        .unwrap();
    assert!(tm2.is_object());
    let tmdb_warm = t1.elapsed();
    let th_warm = tmdb_hits.load(Ordering::Relaxed) - th_cold;
    println!(
        "{:<44} {:>8.2} ms (cold, {th_cold} reqs) | {:>6.2} ms (warm, {th_warm} reqs)",
        "plugin TMDB detail() (20ms RTT)",
        tmdb_cold.as_secs_f64() * 1000.0,
        tmdb_warm.as_secs_f64() * 1000.0,
    );

    // 6c. MacCMS V8 fallback (ac=detail fails -> ac=videolist) across 4 distinct searches
    let maccms = builtins::script("maccms");
    let maccms_sample = std::fs::read_to_string(format!(
        "{}/tests/fixtures/maccms/lz-search.json",
        env!("CARGO_MANIFEST_DIR")
    ))
    .unwrap();
    struct MacCmsV8 {
        delay: Duration,
        body: String,
        hits: Arc<AtomicUsize>,
    }
    impl Fetcher for MacCmsV8 {
        fn send(&self, req: Request) -> FetchFuture {
            self.hits.fetch_add(1, Ordering::Relaxed);
            let delay = self.delay;
            let reply = if req.url.contains("ac=videolist") {
                Reply::text(self.body.clone())
            } else {
                Reply {
                    status: 404,
                    headers: vec![],
                    body: Vec::new(),
                }
            };
            Box::pin(async move {
                futures_timer::Delay::new(delay).await;
                Ok(reply)
            })
        }
    }
    let v8_hits = Arc::new(AtomicUsize::new(0));
    let mut v8_services = Services::with_fetcher(Rc::new(MacCmsV8 {
        delay: rtt,
        body: maccms_sample,
        hits: v8_hits.clone(),
    }));
    v8_services.memo = Memo::default();
    let v8_config = [(
        "api".to_owned(),
        serde_json::json!("https://v8.example.com/api.php/provide/vod/"),
    )];
    let v8_sandbox = Sandbox {
        plugin: "maccms",
        hosts: &hosts,
        config: &v8_config,
        services: v8_services,
    };
    let t0 = Instant::now();
    for q in ["片A", "片B", "片C", "片D"] {
        pool.run_until(call(
            maccms,
            &v8_sandbox,
            "source.search",
            &[serde_json::json!(q), serde_json::json!(1)],
        ))
        .unwrap();
    }
    println!(
        "{:<44} {:>8.2} ms ({} HTTP reqs for 4 searches)",
        "plugin MacCMS V8 fallback x4 (20ms RTT)",
        t0.elapsed().as_secs_f64() * 1000.0,
        v8_hits.load(Ordering::Relaxed)
    );

    // 6d. WebDAV detail() with 3 subtitle folders (serial vs parallel)
    let webdav = builtins::script("webdav");
    let dav_xml = |items: &[(&str, bool, u64)]| -> String {
        let mut s = String::from(r#"<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">"#);
        for (href, dir, sz) in items {
            let rt = if *dir { "<d:collection/>" } else { "" };
            s.push_str(&format!(
                "<d:response><d:href>{href}</d:href><d:propstat><d:prop><d:resourcetype>{rt}</d:resourcetype><d:getcontentlength>{sz}</d:getcontentlength></d:prop></d:propstat></d:response>"
            ));
        }
        s.push_str("</d:multistatus>");
        s
    };
    let mut dav_routes = HashMap::new();
    dav_routes.insert(
        "https://dav.example.com/dav/Show/".to_owned(),
        Reply {
            status: 207,
            headers: vec![],
            body: dav_xml(&[
                ("/dav/Show/", true, 0),
                ("/dav/Show/Show.S01E01.mkv", false, 1_000_000_000),
                ("/dav/Show/Subs/", true, 0),
                ("/dav/Show/Subtitles/", true, 0),
                ("/dav/Show/%E5%AD%97%E5%B9%95/", true, 0),
            ])
            .into_bytes(),
        },
    );
    for (url, href, sub) in [
        (
            "https://dav.example.com/dav/Show/Subs/",
            "/dav/Show/Subs/",
            "Show.S01E01.en.srt",
        ),
        (
            "https://dav.example.com/dav/Show/Subtitles/",
            "/dav/Show/Subtitles/",
            "Show.S01E01.zh.ass",
        ),
        (
            "https://dav.example.com/dav/Show/%E5%AD%97%E5%B9%95/",
            "/dav/Show/%E5%AD%97%E5%B9%95/",
            "Show.S01E01.chs.srt",
        ),
    ] {
        dav_routes.insert(
            url.to_owned(),
            Reply {
                status: 207,
                headers: vec![],
                body: dav_xml(&[(href, true, 0), (&format!("{href}{sub}"), false, 50_000)])
                    .into_bytes(),
            },
        );
    }
    let dav_hits = Arc::new(AtomicUsize::new(0));
    let mut dav_services = Services::with_fetcher(Rc::new(DelayedRoutes {
        delay: rtt,
        routes: Arc::new(dav_routes),
        hits: dav_hits.clone(),
    }));
    dav_services.memo = Memo::default();
    let dav_config = [
        (
            "url".to_owned(),
            serde_json::json!("https://dav.example.com/dav/"),
        ),
        ("user".to_owned(), serde_json::json!("u")),
        ("password".to_owned(), serde_json::json!("p")),
    ];
    let dav_sandbox = Sandbox {
        plugin: "webdav",
        hosts: &hosts,
        config: &dav_config,
        services: dav_services,
    };
    let browse_val = pool
        .run_until(call(
            webdav,
            &dav_sandbox,
            "source.browse",
            &[serde_json::json!("https://dav.example.com/dav/Show/")],
        ))
        .unwrap();
    let item_id = browse_val["items"][0]["id"].as_str().unwrap().to_owned();
    // Clear memo so detail() starts cold (measures 1 dir + 3 subtitle folders).
    let mut dav_services2 = Services::with_fetcher(Rc::new(DelayedRoutes {
        delay: rtt,
        routes: Arc::new({
            let mut m = HashMap::new();
            m.insert(
                "https://dav.example.com/dav/Show/".to_owned(),
                Reply {
                    status: 207,
                    headers: vec![],
                    body: dav_xml(&[
                        ("/dav/Show/", true, 0),
                        ("/dav/Show/Show.S01E01.mkv", false, 1_000_000_000),
                        ("/dav/Show/Subs/", true, 0),
                        ("/dav/Show/Subtitles/", true, 0),
                        ("/dav/Show/%E5%AD%97%E5%B9%95/", true, 0),
                    ])
                    .into_bytes(),
                },
            );
            for (url, href, sub) in [
                (
                    "https://dav.example.com/dav/Show/Subs/",
                    "/dav/Show/Subs/",
                    "Show.S01E01.en.srt",
                ),
                (
                    "https://dav.example.com/dav/Show/Subtitles/",
                    "/dav/Show/Subtitles/",
                    "Show.S01E01.zh.ass",
                ),
                (
                    "https://dav.example.com/dav/Show/%E5%AD%97%E5%B9%95/",
                    "/dav/Show/%E5%AD%97%E5%B9%95/",
                    "Show.S01E01.chs.srt",
                ),
            ] {
                m.insert(
                    url.to_owned(),
                    Reply {
                        status: 207,
                        headers: vec![],
                        body: dav_xml(&[(href, true, 0), (&format!("{href}{sub}"), false, 50_000)])
                            .into_bytes(),
                    },
                );
            }
            m
        }),
        hits: dav_hits.clone(),
    }));
    dav_services2.memo = Memo::default();
    let dav_sandbox2 = Sandbox {
        plugin: "webdav",
        hosts: &hosts,
        config: &dav_config,
        services: dav_services2,
    };
    dav_hits.store(0, Ordering::Relaxed);
    let t0 = Instant::now();
    pool.run_until(call(
        webdav,
        &dav_sandbox2,
        "source.detail",
        &[serde_json::json!(item_id)],
    ))
    .unwrap();
    println!(
        "{:<44} {:>8.2} ms ({} PROPFINDs)",
        "plugin WebDAV detail() 3 sub dirs (20ms)",
        t0.elapsed().as_secs_f64() * 1000.0,
        dav_hits.load(Ordering::Relaxed)
    );
}

#[test]
#[ignore = "timing measurements, run by hand"]
fn bench_naming() {
    use std::hint::black_box;

    use crate::domain::naming::{ShelfEntry, classify, parse_name};

    // 1. parse_name on 10,000 realistic filenames
    let samples = [
        "Game.of.Thrones.S01E01.2160p.WEB-DL.H265.HDR.DDP5.1-GROUP.mkv",
        "【高清影视】三体.Three.Body.2023.第01集.1080P.国语中字.mp4",
        "The.Shawshank.Redemption.1994.Remux.BluRay.2160p.DV.Atmos.mkv",
        "[SubGroup][Anime Title][12][1080p][CHS_JPN][HEVC].mkv",
        "www.example.com-庆余年第二季.S02E15.4K.HDR10.60fps.mp4",
        "Avatar.The.Way.of.Water.2022.CD1.1080p.BluRay.x264.mkv",
        "2026.2160p.WEB-DL.mkv",
        "第05集.mp4",
    ];
    let rounds = 1_250usize; // 10,000 total calls
    let start = Instant::now();
    for _ in 0..rounds {
        for s in &samples {
            black_box(parse_name(s));
        }
    }
    println!(
        "{:<44} {:>8.3} ms",
        "naming parse_name (10,000 filenames)",
        start.elapsed().as_secs_f64() * 1000.0
    );

    // 2. classify_directory on 1,000 TV episodes + 300 subtitles (same level + Subs folder)
    let mut entries = Vec::with_capacity(1301);
    entries.push(ShelfEntry {
        name: "Subs".to_owned(),
        dir: true,
        size: 0,
        folder: None,
    });
    for i in 1..=1000 {
        entries.push(ShelfEntry {
            name: format!("Game.of.Thrones.S01E{i:04}.2160p.WEB-DL.H265.HDR.mkv"),
            dir: false,
            size: 2_000_000_000,
            folder: None,
        });
    }
    for i in 1..=150 {
        entries.push(ShelfEntry {
            name: format!("Game.of.Thrones.S01E{i:04}.2160p.WEB-DL.H265.HDR.zh-Hans.ass"),
            dir: false,
            size: 80_000,
            folder: None,
        });
    }
    for i in 151..=300 {
        entries.push(ShelfEntry {
            name: format!("S01E{i:04}.en.srt"),
            dir: false,
            size: 50_000,
            folder: Some(0),
        });
    }
    let _ = black_box(classify("Game of Thrones S01", &entries));
    let rounds = 50u32;
    let start = Instant::now();
    for _ in 0..rounds {
        let shelf = classify("Game of Thrones S01", &entries);
        assert_eq!(shelf.works.len(), 1);
        black_box(shelf);
    }
    println!(
        "{:<44} {:>8.3} ms",
        "naming classify_directory (1000ep+300sub)",
        (start.elapsed() / rounds).as_secs_f64() * 1000.0
    );
}
