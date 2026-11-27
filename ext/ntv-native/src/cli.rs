//! The command line plugin runner (`--features cli`, not part of the app): run any export of a plugin straight on the computer without installing the app,
//! over the real network or local samples, printing what the host normalized (exactly the data the app gets).
//!
//! ```text
//! cargo run --features cli --bin ntv-plugin -- <plugin.js> <call> [args...] [options]
//! ```
//!
//! It uses exactly the same use cases (`application`) and sandbox as the app, replacing only the network, timers and storage with the command line implementations
//! ([`crate::infrastructure::cli_net`]). Usage is in [`USAGE`] and docs_zh/plugins/debugging.md.

use std::{
    collections::{BTreeMap, HashMap},
    path::PathBuf,
    rc::Rc,
    time::Instant,
};

use serde::Serialize;
use serde_json::Value;

use crate::{
    application::{
        catalog, resolver,
        runtime::{self, PluginError, PluginRef},
        source, theme,
    },
    domain::Capability,
    infrastructure::{
        cli_net::{CliFetcher, CliTimer},
        script::{
            CALL_DEADLINE, FileStorage, MemoryStorage, PluginStorage, Services, cancel::CancelToken,
        },
    },
};

/// The usage text (printed for bad arguments).
pub const USAGE: &str = "\
用法：ntv-plugin <插件.js> <调用> [参数...] [选项]

调用：
  catalog.home | catalog.list <榜单> [页] | catalog.detail <id> | catalog.search <关键词> [页] | catalog.related <id>
  source.search <片名> [页] | source.detail <id> | source.validate
  resolver.resolve <地址> | theme.get | validate

参数能按 JSON 解析的按 JSON（1、true、\"x\"、[1,2]），否则当作字符串。

选项：
  --config 名称=值      配置项（可重复；插件级与实例级写在一起）
  --fixture 地址=文件   这个地址的请求用文件内容作响应（状态 200；可重复，地址须完全相同）
  --offline            只用 --fixture，其余请求一律失败
  --storage 目录        插件存储放在这个目录（默认只在内存里，跑完即丢）
  --raw                打印插件的原始返回值（不经宿主整理；不支持 validate）";

/// The parsed command line.
#[derive(Debug, Default, PartialEq)]
struct Options {
    plugin: PathBuf,
    call: String,
    args: Vec<Value>,
    config: BTreeMap<String, String>,
    fixtures: Vec<(String, PathBuf)>,
    offline: bool,
    storage: Option<PathBuf>,
    raw: bool,
}

fn parse(mut args: impl Iterator<Item = String>) -> Result<Options, String> {
    let mut options = Options::default();
    let mut positional = Vec::new();
    while let Some(arg) = args.next() {
        let mut value = |name: &str| args.next().ok_or_else(|| format!("{name} 后面缺少值"));
        let pair = |name: &str, text: String| -> Result<(String, String), String> {
            let (k, v) = text
                .split_once('=')
                .ok_or_else(|| format!("{name} 应写成 名称=值：{text}"))?;
            Ok((k.to_owned(), v.to_owned()))
        };
        match arg.as_str() {
            "--config" => {
                let (k, v) = pair("--config", value("--config")?)?;
                options.config.insert(k, v);
            }
            "--fixture" => {
                let (url, file) = pair("--fixture", value("--fixture")?)?;
                options.fixtures.push((url, PathBuf::from(file)));
            }
            "--storage" => options.storage = Some(PathBuf::from(value("--storage")?)),
            "--offline" => options.offline = true,
            "--raw" => options.raw = true,
            "-h" | "--help" => return Err(String::new()),
            flag if flag.starts_with("--") => return Err(format!("不认识的选项：{flag}")),
            _ => positional.push(arg),
        }
    }
    let mut positional = positional.into_iter();
    options.plugin = positional.next().ok_or("缺少插件文件")?.into();
    options.call = positional.next().ok_or("缺少要调用的导出")?;
    options.args = positional
        .map(|a| serde_json::from_str(&a).unwrap_or(Value::String(a)))
        .collect();
    Ok(options)
}

/// Runs the command line (arguments without the program name) and returns the exit code: 0 for success, 1 for a plugin error, 2 for wrong usage.
pub fn run(args: impl Iterator<Item = String>) -> i32 {
    init_logger();
    let options = match parse(args) {
        Ok(options) => options,
        Err(e) if e.is_empty() => {
            println!("{USAGE}");
            return 0;
        }
        Err(e) => {
            eprintln!("{e}\n\n{USAGE}");
            return 2;
        }
    };
    match execute(&options) {
        Ok(value) => {
            println!(
                "{}",
                serde_json::to_string_pretty(&value).unwrap_or_default()
            );
            0
        }
        Err(e) => {
            eprintln!("出错：{e}");
            1
        }
    }
}

fn execute(options: &Options) -> Result<Value, String> {
    let source = std::fs::read_to_string(&options.plugin)
        .map_err(|e| format!("读不了插件文件 {}：{e}", options.plugin.display()))?;
    let mut fixtures = HashMap::new();
    for (url, file) in &options.fixtures {
        let body =
            std::fs::read(file).map_err(|e| format!("读不了样本文件 {}：{e}", file.display()))?;
        fixtures.insert(url.clone(), body);
    }
    let storage: Rc<dyn PluginStorage> = match &options.storage {
        Some(dir) => Rc::new(FileStorage::new(Some(dir.clone()))),
        None => Rc::new(MemoryStorage::default()),
    };
    let services = Services {
        fetcher: Rc::new(CliFetcher::new(fixtures, options.offline)),
        storage,
        timer: Rc::new(CliTimer),
        cancel: CancelToken::default(),
        deadline: CALL_DEADLINE,
    };
    let plugin = PluginRef {
        source,
        config: options.config.clone(),
        cancel: None,
    };
    let started = Instant::now();
    let result = futures::executor::block_on(dispatch(options, &plugin, services));
    eprintln!(
        "ntv-plugin: {} 用时 {} ms",
        options.call,
        started.elapsed().as_millis()
    );
    result
}

/// Finds the use case by call name, runs it and turns the result into JSON.
async fn dispatch(
    options: &Options,
    plugin: &PluginRef,
    services: Services,
) -> Result<Value, String> {
    let call = options.call.as_str();
    let text = |i: usize| -> Result<String, String> {
        match options.args.get(i) {
            Some(Value::String(s)) => Ok(s.clone()),
            Some(v) => Ok(v.to_string()),
            None => Err(format!("{call} 缺少第 {} 个参数", i + 1)),
        }
    };
    let page = |i: usize| -> u32 {
        options
            .args
            .get(i)
            .and_then(Value::as_u64)
            .map_or(1, |p| p.clamp(1, u32::MAX as u64) as u32)
    };
    let failed = |e: PluginError| e.to_string();

    if options.raw {
        let (capability, export) = call
            .split_once('.')
            .ok_or_else(|| format!("--raw 要写「扩展点.函数名」：{call}"))?;
        let capability = [
            Capability::Catalog,
            Capability::Source,
            Capability::Resolver,
            Capability::Theme,
        ]
        .into_iter()
        .find(|c| c.key() == capability)
        .ok_or_else(|| format!("不认识的扩展点：{capability}"))?;
        return runtime::call(plugin, capability, export, &options.args, services)
            .await
            .map_err(failed);
    }

    match call {
        "catalog.home" => json(catalog::home(plugin, services).await.map_err(failed)?),
        "catalog.list" => json(
            catalog::list(plugin, services, &text(0)?, page(1))
                .await
                .map_err(failed)?,
        ),
        "catalog.detail" => json(
            catalog::detail(plugin, services, &text(0)?)
                .await
                .map_err(failed)?,
        ),
        "catalog.search" => json(
            catalog::search(plugin, services, &text(0)?, page(1))
                .await
                .map_err(failed)?,
        ),
        "catalog.related" => json(
            catalog::related(plugin, services, &text(0)?)
                .await
                .map_err(failed)?,
        ),
        "source.search" => json(
            source::search(plugin, services, &text(0)?, page(1))
                .await
                .map_err(failed)?,
        ),
        "source.detail" => json(
            source::detail(plugin, services, &text(0)?)
                .await
                .map_err(failed)?,
        ),
        "source.validate" => json(source::validate(plugin, services).await.map_err(failed)?),
        "resolver.resolve" => json(
            resolver::resolve(plugin, services, &text(0)?)
                .await
                .map_err(failed)?,
        ),
        "theme.get" => json(theme::theme(plugin, services).await.map_err(failed)?),
        "validate" => json(
            runtime::validate(plugin, runtime::Scope::Plugin, services)
                .await
                .map_err(failed)?,
        ),
        other => Err(format!("不认识的调用：{other}（见 --help）")),
    }
}

fn json(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}

/// The log (the plugin's `console` and the request records) goes to standard error and the result to standard output on its own, so it can be redirected to a file.
fn init_logger() {
    struct Stderr;
    impl log::Log for Stderr {
        fn enabled(&self, _: &log::Metadata<'_>) -> bool {
            true
        }
        fn log(&self, record: &log::Record<'_>) {
            eprintln!("{:<5} {}", record.level(), record.args());
        }
        fn flush(&self) {}
    }
    static LOGGER: Stderr = Stderr;
    if log::set_logger(&LOGGER).is_ok() {
        log::set_max_level(log::LevelFilter::Debug);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(line: &str) -> impl Iterator<Item = String> {
        line.split(' ')
            .map(str::to_owned)
            .collect::<Vec<_>>()
            .into_iter()
    }

    #[test]
    fn 解析命令行() {
        let o = parse(args(
            "p.js catalog.list hot 2 --config TOKEN=a=b --offline --fixture https://a.com/x=x.json",
        ))
        .unwrap();
        assert_eq!(o.plugin, PathBuf::from("p.js"));
        assert_eq!(o.call, "catalog.list");
        assert_eq!(o.args, [Value::from("hot"), Value::from(2)]);
        // Split at the first = only
        assert_eq!(o.config["TOKEN"], "a=b");
        assert_eq!(
            o.fixtures,
            [("https://a.com/x".to_owned(), PathBuf::from("x.json"))]
        );
        assert!(o.offline && !o.raw);
        assert!(
            parse(args("p.js"))
                .unwrap_err()
                .contains("缺少要调用的导出")
        );
        assert!(
            parse(args("p.js x --bogus"))
                .unwrap_err()
                .contains("不认识的选项")
        );
        assert!(
            parse(args("p.js x --config"))
                .unwrap_err()
                .contains("缺少值")
        );
        assert_eq!(parse(args("--help")).unwrap_err(), "");
    }

    fn manifest_dir(path: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(path)
    }

    /// The Douban plugin running on local samples (offline): the result is exactly the normalized data the app gets.
    fn douban(call: &str, args: Vec<Value>, raw: bool) -> Result<Value, String> {
        execute(&Options {
            plugin: manifest_dir("plugins/douban.js"),
            call: call.to_owned(),
            args,
            fixtures: vec![(
                "https://m.douban.com/rexxar/api/v2/subject_collection/movie_top250/items?start=0&count=20".to_owned(),
                manifest_dir("tests/fixtures/douban/collection-movie_top250.json"),
            )],
            offline: true,
            raw,
            ..Options::default()
        })
    }

    #[test]
    fn 离线跑插件_用本地样本() {
        let page = douban(
            "catalog.list",
            vec![Value::from("movie_top250"), Value::from(1)],
            false,
        )
        .unwrap();
        assert_eq!(page["items"][0]["title"], "肖申克的救赎");
        assert_eq!(page["hasMore"], true);
        // The raw return value: the plugin's own field names
        let raw = douban(
            "catalog.list",
            vec![Value::from("movie_top250"), Value::from(1)],
            true,
        )
        .unwrap();
        assert!(raw["items"].is_array());
        // A request without a sample fails in offline mode with a clear reason
        let e = douban(
            "catalog.list",
            vec![Value::from("movie_top250"), Value::from(2)],
            false,
        )
        .unwrap_err();
        assert!(e.contains("离线模式"), "{e}");
        assert!(
            douban("catalog.list", vec![], false)
                .unwrap_err()
                .contains("缺少第 1 个参数")
        );
        assert!(
            douban("source.search", vec![Value::from("x")], false)
                .unwrap_err()
                .contains("@provides")
        );
    }
}
