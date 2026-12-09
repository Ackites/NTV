//! The command line plugin runner (`--features cli`, not part of the app): run any export of a plugin straight on the computer without installing the app,
//! over the real network or local samples, printing what the host normalized (exactly the data the app gets).
//!
//! ```text
//! cargo run --features cli --bin ntv-plugin -- <plugin.js> <call> [args...] [options]
//! ```
//!
//! It uses exactly the same use cases (`application`) and sandbox as the app, replacing only the network, timers and storage with the command line implementations
//! ([`crate::infrastructure::cli_net`]). Usage is in [`USAGE`] and docs/plugins/debugging.md.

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
    domain::{Capability, ConfigField, ConfigLevel, FieldKind, LoginKind, PluginManifest},
    infrastructure::{
        cli_net::{self, CliFetcher, CliTimer, Fixture, Recorder},
        script::{
            CALL_DEADLINE, Memo, NetworkShares, PluginStorage, Services, cancel::CancelToken,
        },
    },
};

/// The usage text (printed for bad arguments).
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

/// The parsed command line.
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
    /// The language the call runs in, as the page making it would give (`None`: the process's, English).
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
    // The manifest is read without a sandbox: the plugin SDK (`ntvp check`) uses it as the one
    // source of truth for manifest validation
    if options.call == "manifest" {
        let manifest = match options.args.first() {
            Some(Value::String(language)) => PluginManifest::parse_in(&source, language),
            _ => PluginManifest::parse(&source),
        }
        .map_err(|e| e.to_string())?;
        return Ok(manifest_json(&manifest));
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
    let recorder = match &options.record {
        Some(dir) => Some(Recorder::new(dir.clone())?),
        None => None,
    };
    // With a directory given, plugin-storage/ is created under it and flushed when the run ends
    let storage = PluginStorage::new(options.storage.clone());
    let services = Services {
        fetcher: Rc::new(CliFetcher::new(fixtures, options.offline, recorder)),
        shares: Rc::new(NetworkShares),
        storage: storage.clone(),
        memo: Memo::new(),
        http_cache: crate::infrastructure::script::HttpCache::new(),
        timer: Rc::new(CliTimer),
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
    // In the language given, the way the app runs a call in the language of the page that made it
    // (lib.rs `invoke`): the plugin's i18n and the host's texts, failure messages included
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
        // A playback source resolving its own episode URL (a `resolve: true` one) into a media URL
        "source.resolve" => json(
            source::resolve(plugin, services, &text(0)?)
                .await
                .map_err(failed)?,
        ),
        // One library directory level; the root is an empty path, so the argument is optional
        "source.browse" => json(
            source::browse(
                plugin,
                services,
                options.args.first().and_then(Value::as_str).unwrap_or(""),
            )
            .await
            .map_err(failed)?,
        ),
        "resolver.resolve" => json(
            resolver::resolve(plugin, services, &text(0)?)
                .await
                .map_err(failed)?,
        ),
        "theme.get" => json(theme::theme(plugin, services).await.map_err(failed)?),
        // The scan login the app drives from the plugin page: start, then poll with the session
        // start gave until the status is done (or expired). Neither is an extension point, so
        // --raw cannot reach them; these are the way to run a plugin's login at all
        "login.start" => json(login::start(plugin, services).await.map_err(failed)?),
        "login.poll" => json(
            login::poll(plugin, services, &text(0)?)
                .await
                .map_err(failed)?,
        ),
        "validate" => json(
            runtime::validate(plugin, runtime::Scope::Plugin, services)
                .await
                .map_err(failed)?,
        ),
        other => Err(format!("unknown call: {other} (see --help)")),
    }
}

fn json(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}

/// The manifest as JSON, with the field names of the manifest lines (`imageReferer`, `matches` for
/// `@match`): what `ntvp check` reads.
fn manifest_json(m: &PluginManifest) -> Value {
    let item = |f: &ConfigField| {
        let kind = match f.kind {
            FieldKind::Text => "text",
            FieldKind::Secret => "secret",
            FieldKind::Url => "url",
            FieldKind::Bool => "bool",
            FieldKind::Select => "select",
        };
        let options: Vec<Value> = f
            .options
            .iter()
            .map(|o| serde_json::json!({ "value": o.value, "label": o.label }))
            .collect();
        serde_json::json!({
            "name": f.name, "kind": kind, "label": f.label, "optional": f.optional, "options": options,
        })
    };
    let login = m.login.as_ref().map(|l| {
        let kind = match l.kind {
            LoginKind::Qrcode => "qrcode",
        };
        let level = match l.level {
            ConfigLevel::Plugin => "plugin",
            ConfigLevel::Instance => "instance",
        };
        serde_json::json!({ "kind": kind, "field": l.field, "level": level })
    });
    serde_json::json!({
        "id": m.id,
        "name": m.name,
        "version": m.version,
        "api": m.api,
        "provides": m.provides.iter().map(|c| c.key()).collect::<Vec<_>>(),
        "description": m.description,
        "hosts": m.hosts,
        "imageReferer": m.image_referer,
        "settings": m.settings.iter().map(item).collect::<Vec<_>>(),
        "fields": m.fields.iter().map(item).collect::<Vec<_>>(),
        "matches": m.matches,
        "login": login,
    })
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
    fn parses_command_line() {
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
        assert!(parse(args("p.js")).unwrap_err().contains("no call given"));
        assert!(
            parse(args("p.js x --bogus"))
                .unwrap_err()
                .contains("unknown option")
        );
        assert!(
            parse(args("p.js x --config"))
                .unwrap_err()
                .contains("needs a value")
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
    fn runs_plugin_offline_with_a_fixture_set() {
        let dir = std::env::temp_dir().join(format!("ntv-fixture-set-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::copy(
            manifest_dir("tests/fixtures/douban/collection-movie_top250.json"),
            dir.join("top250.json"),
        )
        .unwrap();
        let index = dir.join("index.json");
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
            ..Options::default()
        })
        .unwrap();
        assert_eq!(page["items"][0]["title"], "肖申克的救赎");
        // A file the index names but that is missing fails with its path
        std::fs::write(&index, r#"{ "https://x.example/": "gone.json" }"#).unwrap();
        let e = execute(&Options {
            plugin: manifest_dir("plugins/douban.js"),
            call: "catalog.home".to_owned(),
            fixture_sets: vec![index],
            ..Options::default()
        })
        .unwrap_err();
        assert!(e.contains("gone.json"), "{e}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn runs_the_call_in_the_language_given() {
        let dir = std::env::temp_dir().join(format!("ntv-language-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let plugin = dir.join("p.js");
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
                ..Options::default()
            })
            .unwrap()[0]["title"]
                .clone()
        };
        assert_eq!(home(Some("zh")), "热门 zh");
        assert_eq!(home(Some("en")), "Trending en");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn runs_a_qr_sign_in() {
        // login.start and login.poll are not extension points, so --raw cannot reach them: these
        // calls are the one way to run a plugin's sign-in outside the app
        let dir = std::env::temp_dir().join(format!("ntv-login-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let plugin = dir.join("p.js");
        std::fs::write(
            &plugin,
            "// ==NTVPlugin==\n// @id signin\n// @name Sign in\n// @version 1\n// @api 2\n// @provides catalog\n\
             // @setting COOKIE secret Cookie\n// @login qrcode COOKIE\n// ==/NTVPlugin==\n\
             export const validate = () => ({ ok: true });\n\
             export const login = {\n\
               start() { return { qrcode: 'https://scan.example/?t=1', session: 's1', expiresIn: 90 }; },\n\
               poll(s) { return s === 'done' ? { status: 'done', values: { COOKIE: ' a=1 ' } } : s === 'empty' ? { status: 'done', values: {} } : { status: 'scanned' }; },\n\
             };\n\
             export const catalog = { home() { return []; }, list() { return { items: [] }; }, detail() { return null; }, search() { return { items: [] }; } };\n",
        )
        .unwrap();
        let call = |call: &str, args: Vec<Value>| {
            execute(&Options {
                plugin: plugin.clone(),
                call: call.to_owned(),
                args,
                ..Options::default()
            })
        };
        let started = call("login.start", vec![]).unwrap();
        assert_eq!(
            started,
            serde_json::json!({ "qrcode": "https://scan.example/?t=1", "session": "s1", "expiresIn": 90 })
        );
        let waiting = call("login.poll", vec![Value::from("s1")]).unwrap();
        assert_eq!(
            waiting,
            serde_json::json!({ "status": "scanned", "values": {} })
        );
        // Done: the declared item comes back tidied for the level it is declared on
        let done = call("login.poll", vec![Value::from("done")]).unwrap();
        assert_eq!(
            done,
            serde_json::json!({ "status": "done", "values": { "COOKIE": "a=1" } })
        );
        // Done without the declared item is the plugin's error, as in the app
        assert!(call("login.poll", vec![Value::from("empty")]).is_err());
        // The session is required
        assert!(
            call("login.poll", vec![])
                .unwrap_err()
                .contains("argument 1")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn prints_the_manifest_without_a_sandbox() {
        let run = |args: Vec<Value>| {
            execute(&Options {
                plugin: manifest_dir("../../plugin-sdk/examples/quark/src/index.js"),
                call: "manifest".to_owned(),
                args,
                ..Options::default()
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
        // The texts of a language its suffixed lines give
        assert_eq!(run(vec![Value::from("en")]).unwrap()["name"], "Quark Drive");
        // An invalid manifest fails with the reason the app shows
        let e = execute(&Options {
            plugin: manifest_dir("Cargo.toml"),
            call: "manifest".to_owned(),
            ..Options::default()
        })
        .unwrap_err();
        assert!(!e.is_empty());
    }

    #[test]
    fn replays_a_redirect_and_an_error_offline() {
        // The runtime follows a redirect hop by hop through the same network, so a recorded 302 must
        // lead it to the recorded target; an error is handed to the plugin with its status and body
        let dir = std::env::temp_dir().join(format!("ntv-replay-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let plugin = dir.join("p.js");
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
        std::fs::write(dir.join("new.json"), "after").unwrap();
        std::fs::write(dir.join("gone.json"), "no such item").unwrap();
        std::fs::write(
            dir.join("index.json"),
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
            fixture_sets: vec![dir.join("index.json")],
            offline: true,
            raw: true,
            ..Options::default()
        })
        .unwrap();
        assert_eq!(
            theme["moved"], "after",
            "the relative location resolved and followed"
        );
        assert_eq!(theme["gone"], "404 no such item");
        let _ = std::fs::remove_dir_all(&dir);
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
        assert!(e.contains("offline mode"), "{e}");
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
