//! Timing measurements of the plugin runtime (not a functional test, not run by default):
//! `cargo test --release bench -- --ignored --nocapture`
//!

use std::{rc::Rc, time::Instant};

use boa_engine::{Context, Module, Source, context::ContextBuilder, job::SimpleJobExecutor};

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
    println!("{label:<24} {:>8.3} ms", each.as_secs_f64() * 1000.0);
}

#[test]
#[ignore = "耗时测量，手动运行"]
fn bench() {
    let source = builtins::script("douban");
    let fixture = std::fs::read_to_string(format!(
        "{}/tests/fixtures/douban/collection-movie_top250.json",
        env!("CARGO_MANIFEST_DIR")
    ))
    .unwrap();
    let services = Services::with_fetcher(Rc::new(Fixture(fixture)));
    let hosts = ["m.douban.com".to_owned()];

    time("新建环境", || {
        let executor = Rc::new(SimpleJobExecutor::new());
        let context = ContextBuilder::new().job_executor(executor).build().unwrap();
        drop(context);
    });
    time("新建环境 + 解析模块", || {
        let mut context = Context::default();
        let module = Module::parse(Source::from_bytes(source), None, &mut context).unwrap();
        drop(module);
    });
    time("lists()（同步，无网络）", || {
        let sandbox = Sandbox { plugin: "douban", hosts: &hosts, config: &[], services: services.clone() };
        block_on(call(source, &sandbox, "lists", &[])).unwrap();
    });
    let probe = "// ==NTVPlugin==
// @id p
// @name p
// @version 1
// @api 1
// @provides catalog
// ==/NTVPlugin==
        export async function fetchOnly() { return (await http.get(\"https://m.douban.com/x\")).length; }
        export async function parseOnly() { return JSON.parse(await http.get(\"https://m.douban.com/x\")).total; }
        export async function returnBig() { return JSON.parse(await http.get(\"https://m.douban.com/x\")); }";
    for export in ["fetchOnly", "parseOnly", "returnBig"] {
        time(export, || {
            let sandbox = Sandbox { plugin: "p", hosts: &hosts, config: &[], services: services.clone() };
            block_on(call(probe, &sandbox, export, &[])).unwrap();
        });
    }
    time("list()（解析 20 部）", || {
        let sandbox = Sandbox { plugin: "douban", hosts: &hosts, config: &[], services: services.clone() };
        let args = [serde_json::json!("movie_top250"), serde_json::json!(1)];
        block_on(call(source, &sandbox, "list", &args)).unwrap();
    });
}
