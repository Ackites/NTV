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
