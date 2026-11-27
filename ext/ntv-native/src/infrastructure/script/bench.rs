//! Timing measurements of the plugin runtime (not a functional test, not run by default):
//! `cargo test --release bench -- --ignored --nocapture`
//!
//! They measure: an empty call (creating a runtime and an environment, installing the host objects, parsing a minimal module), parsing the built-in Douban plugin,
//! parsing 83 KB of JSON alone, one full call (the Douban plugin parsing a page of a real list sample); the Apple CMS plugin searching a page of a real resource site sample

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
#[ignore = "耗时测量，手动运行"]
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

    time("空调用（环境 + 最小模块）", || {
        run(PROBE, "nothing", &[])
    });
    time("catalog.home()（解析豆瓣插件）", || {
        run(douban, "catalog.home", &[])
    });
    time("只解析 83 KB JSON", || run(PROBE, "parseOnly", &[]));
    time("catalog.list()（解析 20 部）", || {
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
        ("苹果 CMS 搜索（JSON 87 KB）", "lz-search.json"),
        ("苹果 CMS 搜索（XML 51 KB）", "gs-detail-xmlsea.xml"),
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
}
