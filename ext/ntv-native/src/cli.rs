//! Command-line plugin runner (`--features cli`, binary `ntv-plugin`): executes plugin exports
//! locally against live or fixture responses and prints normalized JSON.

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
        catalog, login, resolver,
        runtime::{self, PluginError, PluginRef},
        source, theme,
    },
    domain::{Capability, PluginManifest},
    infrastructure::{
        cli_net::{self, CliFetcher, Fixture, Recorder},
        script::{
            CALL_DEADLINE, DelayTimer, HttpCache, Memo, NetworkShares, PluginStorage, Services,
            cancel::CancelToken,
        },
    },
};

pub const USAGE: &str = "\
Usage: ntv-plugin <plugin.js> <call> [arguments...] [options]

Calls:
  catalog.home | catalog.list <ranking> [page] | catalog.detail <id> | catalog.search <keyword> [page] | catalog.related <id>
  source.search <title> [page] | source.detail <id> | source.validate | source.resolve <url> | source.browse [path]
  resolver.resolve <url> | theme.get | validate
  login.start | login.poll <session>   a QR code sign-in (@login): start gives the QR content and the
                        session, poll that session's status and, once done, the config items to write
  manifest [language]   the parsed and validated manifest (no sandbox; texts of that language, e.g. en)

Arguments that parse as JSON are passed as JSON (1, true, \"x\", [1,2]), the rest as strings.

Options:
  --config name=value  a setting (repeatable; plugin and instance settings together)
  --fixture url=file   answer requests to this URL with the file's content (status 200; repeatable, the URL must match exactly)
  --fixtures index.json  load a whole fixture set, as --record writes it (url -> file for a 200, or
                         url -> { status, file, location }); files are relative to the index
  --record dir         save the network's responses into this directory as fixtures with an index.json
                       (not a server error, timeout or rate limit: another run may answer those differently)
  --offline            only the fixtures loaded; every other request fails
  --storage dir        keep the plugin storage in this directory (by default only in memory, gone after the run)
  --raw                print the plugin's raw return value (not tidied by the host; not for validate)
  --language tag       run the call in this language (en, zh): the plugin's i18n.language and i18n.pick, and the host's texts (English by default)";

#[derive(Debug, Default, PartialEq)]
struct Options {
    plugin: PathBuf,
    call: String,
    args: Vec<Value>,
    config: BTreeMap<String, String>,
    fixtures: Vec<(String, PathBuf)>,
    fixture_sets: Vec<PathBuf>,
    record: Option<PathBuf>,
    offline: bool,
    storage: Option<PathBuf>,
    raw: bool,
    language: Option<String>,
}

fn parse(mut args: impl Iterator<Item = String>) -> Result<Options, String> {
    let mut options = Options::default();
    let mut positional = Vec::new();
    while let Some(arg) = args.next() {
        let mut value = |name: &str| args.next().ok_or_else(|| format!("{name} needs a value"));
        let pair = |name: &str, text: String| -> Result<(String, String), String> {
            let (k, v) = text
                .split_once('=')
                .ok_or_else(|| format!("{name} takes name=value: {text}"))?;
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
            "--fixtures" => options
                .fixture_sets
                .push(PathBuf::from(value("--fixtures")?)),
            "--record" => options.record = Some(PathBuf::from(value("--record")?)),
            "--storage" => options.storage = Some(PathBuf::from(value("--storage")?)),
            "--offline" => options.offline = true,
            "--raw" => options.raw = true,
            "--language" => options.language = Some(value("--language")?),
            "-h" | "--help" => return Err(String::new()),
            flag if flag.starts_with("--") => return Err(format!("unknown option: {flag}")),
            _ => positional.push(arg),
        }
    }
    let mut positional = positional.into_iter();
    options.plugin = positional.next().ok_or("no plugin file given")?.into();
    options.call = positional.next().ok_or("no call given")?;
    options.args = positional
        .map(|a| serde_json::from_str(&a).unwrap_or(Value::String(a)))
        .collect();
    Ok(options)
}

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
            eprintln!("error: {e}");
            1
        }
    }
}

fn execute(options: &Options) -> Result<Value, String> {
    let source = std::fs::read_to_string(&options.plugin).map_err(|e| {
        format!(
            "cannot read the plugin file {}: {e}",
            options.plugin.display()
        )
    })?;
    if options.call == "manifest" {
        let manifest = match options.args.first() {
            Some(Value::String(language)) => PluginManifest::parse_in(&source, language),
            _ => PluginManifest::parse(&source),
        }
        .map_err(|e| e.to_string())?;
        return json(&manifest);
    }
    let mut fixtures = HashMap::new();
    for index in &options.fixture_sets {
        fixtures.extend(cli_net::read_fixture_set(index)?);
    }
    for (url, file) in &options.fixtures {
        let body = std::fs::read(file)
            .map_err(|e| format!("cannot read the fixture file {}: {e}", file.display()))?;
        fixtures.insert(url.clone(), Fixture::ok(body));
    }
    let recorder = options
        .record
        .as_ref()
        .map(|dir| Recorder::new(dir.clone()))
        .transpose()?;
    let storage = PluginStorage::new(options.storage.clone());
    let services = Services {
        fetcher: Rc::new(CliFetcher::new(fixtures, options.offline, recorder)),
        shares: Rc::new(NetworkShares),
        storage: storage.clone(),
        memo: Memo::new(),
        http_cache: HttpCache::new(),
        timer: Rc::new(DelayTimer),
        cancel: CancelToken::default(),
        deadline: CALL_DEADLINE,
    };
    let plugin = PluginRef {
        source,
        config: options.config.clone(),
        cancel: None,
        language: options.language.clone(),
    };
    let started = Instant::now();
    let call = dispatch(options, &plugin, services);
    let result = match plugin.language.as_deref().map(ntv_i18n::Language::from_tag) {
        Some(language) => futures::executor::block_on(ntv_i18n::in_language(language, call)),
        None => futures::executor::block_on(call),
    };
    storage.flush();
    eprintln!(
        "ntv-plugin: {} took {} ms",
        options.call,
        started.elapsed().as_millis()
    );
    result
}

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
            None => Err(format!("{call} needs argument {}", i + 1)),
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
            .ok_or_else(|| format!("--raw takes a call written extension.function: {call}"))?;
        let capability = Capability::parse(capability)
            .ok_or_else(|| format!("unknown extension point: {capability}"))?;
        return runtime::call(plugin, capability, export, &options.args, services)
            .await
            .map_err(failed);
    }

    macro_rules! reply {
        ($fut:expr) => {
            json($fut.await.map_err(failed)?)
        };
    }

    match call {
        "catalog.home" => reply!(catalog::home(plugin, services)),
        "catalog.list" => reply!(catalog::list(plugin, services, &text(0)?, page(1))),
        "catalog.detail" => reply!(catalog::detail(plugin, services, &text(0)?)),
        "catalog.search" => reply!(catalog::search(plugin, services, &text(0)?, page(1))),
        "catalog.related" => reply!(catalog::related(plugin, services, &text(0)?)),
        "source.search" => reply!(source::search(plugin, services, &text(0)?, page(1))),
        "source.detail" => reply!(source::detail(plugin, services, &text(0)?)),
        "source.validate" => reply!(source::validate(plugin, services)),
        "source.resolve" => reply!(source::resolve(plugin, services, &text(0)?)),
        "source.browse" => reply!(source::browse(
            plugin,
            services,
            options.args.first().and_then(Value::as_str).unwrap_or(""),
        )),
        "resolver.resolve" => reply!(resolver::resolve(plugin, services, &text(0)?)),
        "theme.get" => reply!(theme::theme(plugin, services)),
        "login.start" => reply!(login::start(plugin, services)),
        "login.poll" => reply!(login::poll(plugin, services, &text(0)?)),
        "validate" => reply!(runtime::validate(plugin, runtime::Scope::Plugin, services)),
        other => Err(format!("unknown call: {other} (see --help)")),
    }
}

fn json(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}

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
    use crate::test_support::ScratchDir;

    fn args(line: &str) -> impl Iterator<Item = String> {
        line.split(' ')
            .map(str::to_owned)
            .collect::<Vec<_>>()
            .into_iter()
    }

    #[test]
    fn parses_command_line() {
        let o = parse(args(
            "p.js catalog.list hot 2 --config TOKEN=a=b --offline --fixture https://a.com/x=x.json",
        ))
        .unwrap();
        assert_eq!(o.plugin, PathBuf::from("p.js"));
        assert_eq!(o.call, "catalog.list");
        assert_eq!(o.args, [Value::from("hot"), Value::from(2)]);
        assert_eq!(o.config["TOKEN"], "a=b");
        assert_eq!(
            o.fixtures,
            [("https://a.com/x".to_owned(), PathBuf::from("x.json"))]
        );
        assert!(o.offline && !o.raw);
        let o = parse(args("p.js x --fixtures f/index.json --record rec")).unwrap();
        assert_eq!(o.fixture_sets, [PathBuf::from("f/index.json")]);
        assert_eq!(o.record, Some(PathBuf::from("rec")));
        assert_eq!(
            parse(args("p.js x --language zh"))
                .unwrap()
                .language
                .as_deref(),
            Some("zh")
        );
        for (line, err) in [
            ("p.js", "no call given"),
            ("p.js x --bogus", "unknown option"),
            ("p.js x --config", "needs a value"),
        ] {
            assert!(parse(args(line)).unwrap_err().contains(err));
        }
        assert_eq!(parse(args("--help")).unwrap_err(), "");
    }

    fn manifest_dir(path: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(path)
    }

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
            ..Default::default()
        })
    }

    #[test]
    fn runs_plugin_offline_with_a_fixture_set() {
        let dir = ScratchDir::new("fixture-set");
        std::fs::copy(
            manifest_dir("tests/fixtures/douban/collection-movie_top250.json"),
            dir.path().join("top250.json"),
        )
        .unwrap();
        let index = dir.path().join("index.json");
        std::fs::write(
            &index,
            r#"{ "https://m.douban.com/rexxar/api/v2/subject_collection/movie_top250/items?start=0&count=20": "top250.json" }"#,
        )
        .unwrap();
        let page = execute(&Options {
            plugin: manifest_dir("plugins/douban.js"),
            call: "catalog.list".to_owned(),
            args: vec![Value::from("movie_top250"), Value::from(1)],
            fixture_sets: vec![index.clone()],
            offline: true,
            ..Default::default()
        })
        .unwrap();
        assert_eq!(page["items"][0]["title"], "肖申克的救赎");
        std::fs::write(&index, r#"{ "https://x.example/": "gone.json" }"#).unwrap();
        let e = execute(&Options {
            plugin: manifest_dir("plugins/douban.js"),
            call: "catalog.home".to_owned(),
            fixture_sets: vec![index],
            ..Default::default()
        })
        .unwrap_err();
        assert!(e.contains("gone.json"), "{e}");
    }

    #[test]
    fn runs_the_call_in_the_language_given() {
        let dir = ScratchDir::new("language");
        let plugin = dir.path().join("p.js");
        std::fs::write(
            &plugin,
            "// ==NTVPlugin==\n// @id lang\n// @name Lang\n// @version 1\n// @api 2\n// @provides catalog\n// ==/NTVPlugin==\n\
             export const catalog = { home() { return [{ id: 'hot', title: i18n.pick({ en: 'Trending', zh: '热门' }) + ' ' + i18n.language, layout: 'posters', list: 'hot' }]; }, list() { return { items: [] }; }, detail() { return null; }, search() { return { items: [] }; } };\n",
        )
        .unwrap();
        let home = |language: Option<&str>| {
            execute(&Options {
                plugin: plugin.clone(),
                call: "catalog.home".to_owned(),
                language: language.map(str::to_owned),
                ..Default::default()
            })
            .unwrap()[0]["title"]
                .clone()
        };
        assert_eq!(home(Some("zh")), "热门 zh");
        assert_eq!(home(Some("en")), "Trending en");
    }

    #[test]
    fn runs_a_qr_sign_in() {
        let dir = ScratchDir::new("login");
        let plugin = dir.path().join("p.js");
        std::fs::write(
            &plugin,
            concat!(
                "// ==NTVPlugin==\n// @id signin\n// @name Sign in\n// @version 1\n// @api 2\n",
                "// @provides catalog\n// @setting COOKIE secret Cookie\n// @login qrcode COOKIE\n",
                "// ==/NTVPlugin==\n",
                "export const validate = () => ({ ok: true });\n",
                "export const login = {\n",
                "  start() { return { qrcode: 'https://scan.example/?t=1', session: 's1', expiresIn: 90 }; },\n",
                "  poll(s) {\n",
                "    if (s === 'done') return { status: 'done', values: { COOKIE: ' a=1 ' } };\n",
                "    if (s === 'empty') return { status: 'done', values: {} };\n",
                "    return { status: 'scanned' };\n",
                "  },\n",
                "};\n",
                "export const catalog = {\n",
                "  home() { return []; },\n",
                "  list() { return { items: [] }; },\n",
                "  detail() { return null; },\n",
                "  search() { return { items: [] }; },\n",
                "};\n",
            ),
        )
        .unwrap();
        let call = |call: &str, args: Vec<Value>| {
            execute(&Options {
                plugin: plugin.clone(),
                call: call.to_owned(),
                args,
                ..Default::default()
            })
        };
        assert_eq!(
            call("login.start", vec![]).unwrap(),
            serde_json::json!({ "qrcode": "https://scan.example/?t=1", "session": "s1", "expiresIn": 90 })
        );
        assert_eq!(
            call("login.poll", vec![Value::from("s1")]).unwrap(),
            serde_json::json!({ "status": "scanned", "values": {} })
        );
        assert_eq!(
            call("login.poll", vec![Value::from("done")]).unwrap(),
            serde_json::json!({ "status": "done", "values": { "COOKIE": "a=1" } })
        );
        assert!(call("login.poll", vec![Value::from("empty")]).is_err());
        assert!(
            call("login.poll", vec![])
                .unwrap_err()
                .contains("argument 1")
        );
    }

    #[test]
    fn prints_the_manifest_without_a_sandbox() {
        let run = |args: Vec<Value>| {
            execute(&Options {
                plugin: manifest_dir("../../plugin-sdk/examples/quark/src/index.js"),
                call: "manifest".to_owned(),
                args,
                ..Default::default()
            })
        };
        let m = run(vec![]).unwrap();
        assert_eq!(m["id"], "quark-example");
        assert_eq!(m["provides"], serde_json::json!(["source"]));
        assert_eq!(m["settings"][0]["kind"], "secret");
        assert_eq!(
            m["login"],
            serde_json::json!({ "kind": "qrcode", "field": "COOKIE", "level": "plugin" })
        );
        assert_eq!(m["name"], "夸克网盘");
        assert_eq!(run(vec![Value::from("en")]).unwrap()["name"], "Quark Drive");
        let e = execute(&Options {
            plugin: manifest_dir("Cargo.toml"),
            call: "manifest".to_owned(),
            ..Default::default()
        })
        .unwrap_err();
        assert!(!e.is_empty());
    }

    #[test]
    fn replays_a_redirect_and_an_error_offline() {
        let dir = ScratchDir::new("replay");
        let plugin = dir.path().join("p.js");
        std::fs::write(
            &plugin,
            "// ==NTVPlugin==\n// @id replay\n// @name Replay\n// @version 1\n// @api 2\n// @provides theme\n// @hosts a.example.com\n// ==/NTVPlugin==\n\
             export const theme = { async get() {\n\
               const moved = await http.get('https://a.example.com/old');\n\
               const gone = await http.request({ url: 'https://a.example.com/gone' });\n\
               return { moved, gone: gone.status + ' ' + gone.body };\n\
             } };\n",
        )
        .unwrap();
        std::fs::write(dir.path().join("new.json"), "after").unwrap();
        std::fs::write(dir.path().join("gone.json"), "no such item").unwrap();
        std::fs::write(
            dir.path().join("index.json"),
            r#"{
                "https://a.example.com/old": { "status": 302, "location": "/new" },
                "https://a.example.com/new": "new.json",
                "https://a.example.com/gone": { "status": 404, "file": "gone.json" }
            }"#,
        )
        .unwrap();
        let theme = execute(&Options {
            plugin,
            call: "theme.get".to_owned(),
            fixture_sets: vec![dir.path().join("index.json")],
            offline: true,
            raw: true,
            ..Default::default()
        })
        .unwrap();
        assert_eq!(theme["moved"], "after");
        assert_eq!(theme["gone"], "404 no such item");
    }

    #[test]
    fn runs_plugin_offline_with_local_samples() {
        let page = douban(
            "catalog.list",
            vec![Value::from("movie_top250"), Value::from(1)],
            false,
        )
        .unwrap();
        assert_eq!(page["items"][0]["title"], "肖申克的救赎");
        assert_eq!(page["hasMore"], true);
        let raw = douban(
            "catalog.list",
            vec![Value::from("movie_top250"), Value::from(1)],
            true,
        )
        .unwrap();
        assert!(raw["items"].is_array());
        assert!(
            douban(
                "catalog.list",
                vec![Value::from("movie_top250"), Value::from(2)],
                false
            )
            .unwrap_err()
            .contains("offline mode")
        );
        assert!(
            douban("catalog.list", vec![], false)
                .unwrap_err()
                .contains("needs argument 1")
        );
        assert!(
            douban("source.search", vec![Value::from("x")], false)
                .unwrap_err()
                .contains("@provides")
        );
    }
}
