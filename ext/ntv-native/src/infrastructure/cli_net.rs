//! The network the command line plugin runner ([`crate::cli`]) uses: blocking `ureq` requests, one thread per request (so a plugin's concurrent requests stay concurrent),
//! with the same unified UA and 15 second timeout as the app and without following redirects (the runtime checks the host hop by hop and then follows).
//!
//! Local files can be given as the response of certain URLs (`--fixture`, `--fixtures`), for test samples while writing a plugin and for offline debugging; with `offline`
//! every other request fails. With a [`Recorder`] the network's responses are also saved as such files (`--record`), so samples come from one real run.
//!
//! A fixture set is an `index.json` beside its files, mapping each URL to its response. A 200 is just its file (`"url": "001-a.json"`), the form written by hand;
//! any other status says so, with its body's file if it has one and, for a redirect, the target: `{ "status": 404, "file": "002-a.json" }`,
//! `{ "status": 302, "location": "https://..." }`. The location is the one header kept, since a redirect means nothing without it and the runtime follows
//! it hop by hop through this same network; the others are not, `Set-Cookie` being a session credential that must not end up committed with the samples.

use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use futures::channel::oneshot;
use serde::{Deserialize, Serialize};

use super::{
    http::{self, HttpError, Reply, Request},
    script::{FetchFuture, Fetcher},
};

/// At most this many bytes are read from one response.
const MAX_BODY: u64 = 64 * 1024 * 1024;

/// One response a fixture set answers with: the status, a redirect's target and the body.
#[derive(Debug, Clone, PartialEq)]
pub struct Fixture {
    pub status: u16,
    pub location: Option<String>,
    pub body: Vec<u8>,
}

impl Fixture {
    /// A 200 with this body: what `--fixture url=file` and an entry that is only a file give.
    pub fn ok(body: Vec<u8>) -> Self {
        Self {
            status: 200,
            location: None,
            body,
        }
    }

    fn reply(&self) -> Reply {
        Reply {
            status: self.status,
            headers: self
                .location
                .iter()
                .map(|l| ("location".to_owned(), l.clone()))
                .collect(),
            body: self.body.clone(),
        }
    }
}

/// The command line network: the real network plus local responses per URL.
pub struct CliFetcher {
    agent: ureq::Agent,
    /// URL → the response it is answered with, whatever the method.
    fixtures: Arc<HashMap<String, Fixture>>,
    offline: bool,
    recorder: Option<Arc<Recorder>>,
}

impl CliFetcher {
    pub fn new(
        fixtures: HashMap<String, Fixture>,
        offline: bool,
        recorder: Option<Recorder>,
    ) -> Self {
        let agent = ureq::Agent::config_builder()
            .max_redirects(0)
            .http_status_as_error(false)
            .timeout_global(Some(http::TIMEOUT))
            .build()
            .into();
        Self {
            agent,
            fixtures: Arc::new(fixtures),
            offline,
            recorder: recorder.map(Arc::new),
        }
    }
}

impl Fetcher for CliFetcher {
    fn send(&self, request: Request) -> FetchFuture {
        if let Some(fixture) = self.fixtures.get(&request.url) {
            log::info!(
                "ntv.cli: {} {} ← local file ({})",
                request.method,
                request.url,
                fixture.status
            );
            let reply = fixture.reply();
            return Box::pin(async move { Ok(reply) });
        }
        if self.offline {
            let url = request.url.clone();
            return Box::pin(async move {
                Err(HttpError::Network(format!(
                    "offline mode: no --fixture for {url}"
                )))
            });
        }
        let agent = self.agent.clone();
        let recorder = self.recorder.clone();
        let (tx, rx) = oneshot::channel();
        std::thread::spawn(move || {
            let url = request.url.clone();
            let reply = send(&agent, request);
            if let (Some(recorder), Ok(reply)) = (&recorder, &reply) {
                recorder.save(&url, reply);
            }
            let _ = tx.send(reply);
        });
        Box::pin(async move {
            rx.await.map_err(|_| {
                HttpError::Network(String::from("the request thread ended unexpectedly"))
            })?
        })
    }
}

/// An `index.json` entry: a 200 is only its file, anything else names its status (module docs).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
enum Entry {
    Ok(String),
    Other {
        status: u16,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        file: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        location: Option<String>,
    },
}

impl Entry {
    fn new(status: u16, file: Option<String>, location: Option<String>) -> Self {
        match (status, file, location) {
            (200, Some(file), None) => Self::Ok(file),
            (status, file, location) => Self::Other {
                status,
                file,
                location,
            },
        }
    }

    fn status(&self) -> u16 {
        match self {
            Self::Ok(_) => 200,
            Self::Other { status, .. } => *status,
        }
    }

    fn file(&self) -> Option<&str> {
        match self {
            Self::Ok(file) => Some(file),
            Self::Other { file, .. } => file.as_deref(),
        }
    }

    /// The number its file name starts with (`003-...`).
    fn number(&self) -> Option<usize> {
        self.file()?.split('-').next()?.parse().ok()
    }
}

/// Reads the `index.json` of a fixture set; an unreadable one is refused, so nothing writes over it.
fn read_index(index: &Path) -> Result<BTreeMap<String, Entry>, String> {
    let text = std::fs::read_to_string(index)
        .map_err(|e| format!("cannot read the fixture set {}: {e}", index.display()))?;
    serde_json::from_str(&text).map_err(|e| {
        format!(
            "the fixture set {} is not a map of url -> file or url -> {{ status, file, location }}: {e}",
            index.display()
        )
    })
}

/// The responses of a fixture set (`--fixtures`), its files read relative to the index.
pub fn read_fixture_set(index: &Path) -> Result<Vec<(String, Fixture)>, String> {
    let base = index.parent().unwrap_or_else(|| Path::new("."));
    read_index(index)?
        .into_iter()
        .map(|(url, entry)| {
            let body = match entry.file() {
                Some(file) => {
                    let path = base.join(file);
                    std::fs::read(&path).map_err(|e| {
                        format!("cannot read the fixture file {}: {e}", path.display())
                    })?
                }
                None => Vec::new(),
            };
            let location = match &entry {
                Entry::Other { location, .. } => location.clone(),
                Entry::Ok(_) => None,
            };
            let fixture = Fixture {
                status: entry.status(),
                location,
                body,
            };
            Ok((url, fixture))
        })
        .collect()
}

/// Why a response is not worth keeping as a fixture, or `None` when it is. A fixture has to give the
/// same answer every time it is replayed, so what another run might answer differently stays out:
/// a server error, a timeout, a rate limit. A redirect is kept only with its target.
fn not_recordable(status: u16, location: Option<&str>) -> Option<&'static str> {
    match status {
        200..=299 | 400..=407 | 409..=428 | 430..=499 => None,
        300..=399 if location.is_some() => None,
        300..=399 => Some("a redirect without a Location"),
        408 | 429 => Some("a timeout or a rate limit, which another run would not repeat"),
        500..=599 => Some("a server error, which another run may not repeat"),
        _ => Some("not a final response"),
    }
}

/// Saves the network's responses into a directory as a fixture set: one entry per URL and the
/// body's file beside `index.json`, the form `--fixtures` reads. The first response for a URL wins,
/// except that a success replaces an error kept before it; one that would not replay the same way
/// is left out (see [`not_recordable`]).
pub struct Recorder {
    dir: PathBuf,
    index: Mutex<BTreeMap<String, Entry>>,
}

impl Recorder {
    /// Records into `dir` (created when missing), adding to the `index.json` already there. One that
    /// cannot be read is an error rather than a fresh start, which would write over its entries.
    pub fn new(dir: PathBuf) -> Result<Self, String> {
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("cannot create the directory {}: {e}", dir.display()))?;
        let path = dir.join("index.json");
        let index = if path.exists() {
            read_index(&path)?
        } else {
            BTreeMap::new()
        };
        Ok(Self {
            dir,
            index: Mutex::new(index),
        })
    }

    fn save(&self, url: &str, reply: &Reply) {
        let location = reply.header("location");
        if let Some(why) = not_recordable(reply.status, location) {
            log::warn!(
                "ntv.cli: not recorded (HTTP {}, {why}): {url}",
                reply.status
            );
            return;
        }
        let success = (200..300).contains(&reply.status);
        let mut index = self.index.lock().unwrap_or_else(|e| e.into_inner());
        let replaced = match index.get(url) {
            None => None,
            Some(kept) if success && !(200..300).contains(&kept.status()) => Some(kept.clone()),
            Some(_) => return,
        };
        // A replaced entry keeps its number, so the files stay numbered in the order first met
        let number = replaced
            .as_ref()
            .and_then(Entry::number)
            .unwrap_or_else(|| index.values().filter_map(Entry::number).max().unwrap_or(0) + 1);
        // A redirect's body says nothing the location does not
        let redirect = (300..400).contains(&reply.status);
        let file = (!redirect).then(|| fixture_name(number, url, reply));
        let saved = (|| {
            if let Some(file) = &file {
                std::fs::write(self.dir.join(file), &reply.body)?;
            }
            if let Some(old) = replaced.as_ref().and_then(Entry::file)
                && file.as_deref() != Some(old)
            {
                let _ = std::fs::remove_file(self.dir.join(old));
            }
            index.insert(
                url.to_owned(),
                Entry::new(reply.status, file.clone(), location.map(str::to_owned)),
            );
            let text = serde_json::to_string_pretty(&*index).unwrap_or_default();
            std::fs::write(self.dir.join("index.json"), text + "\n")
        })();
        match saved {
            Ok(()) => log::info!(
                "ntv.cli: recorded {url} → {} ({})",
                file.as_deref().or(location).unwrap_or_default(),
                reply.status
            ),
            Err(e) => log::warn!("ntv.cli: recording {url} failed: {e}"),
        }
    }
}

/// A fixture's file name: its number, the URL's host and an extension from the content type, as `003-api.example.com.json`.
fn fixture_name(number: usize, url: &str, reply: &Reply) -> String {
    let host = url
        .split_once("://")
        .map_or(url, |(_, rest)| rest)
        .split(['/', '?', '#', ':'])
        .next()
        .unwrap_or_default();
    let host: String = host
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let kind = reply
        .headers
        .iter()
        .find(|(k, _)| k == "content-type")
        .map(|(_, v)| v.to_ascii_lowercase())
        .unwrap_or_default();
    let extension = [
        ("json", "json"),
        ("html", "html"),
        ("xml", "xml"),
        ("javascript", "js"),
        ("text", "txt"),
    ]
    .iter()
    .find(|(needle, _)| kind.contains(needle))
    .map_or("bin", |(_, e)| e);
    format!("{number:03}-{host}.{extension}")
}

/// Sends one request (blocking).
fn send(agent: &ureq::Agent, request: Request) -> Result<Reply, HttpError> {
    let started = std::time::Instant::now();
    let mut builder = ureq::http::Request::builder()
        .method(request.method.as_str())
        .uri(request.url.as_str());
    let has_ua = request
        .headers
        .iter()
        .any(|(k, _)| k.eq_ignore_ascii_case("user-agent"));
    for (name, value) in &request.headers {
        builder = builder.header(name.as_str(), value.as_str());
    }
    if !has_ua {
        builder = builder.header("user-agent", http::USER_AGENT);
    }
    let built = builder
        .body(request.body.clone().unwrap_or_default())
        .map_err(|e| HttpError::Network(format!("invalid request: {e}")))?;
    let response = agent.run(built).map_err(|e| match e {
        ureq::Error::Timeout(_) => HttpError::Timeout,
        e => HttpError::Network(e.to_string()),
    })?;
    let status = response.status().as_u16();
    let headers = response
        .headers()
        .iter()
        .map(|(k, v)| {
            (
                k.as_str().to_ascii_lowercase(),
                String::from_utf8_lossy(v.as_bytes()).into_owned(),
            )
        })
        .collect();
    let body = response
        .into_body()
        .with_config()
        .limit(MAX_BODY)
        .read_to_vec()
        .map_err(|e| HttpError::Network(format!("reading the response failed: {e}")))?;
    log::info!(
        "ntv.cli: {} {} → {status} ({} bytes, {} ms)",
        request.method,
        request.url,
        body.len(),
        started.elapsed().as_millis()
    );
    Ok(Reply {
        status,
        headers,
        body,
    })
}

/// The timers the command line uses: a separate thread sleeps and then wakes the caller (`util.sleep`).
pub struct CliTimer;

impl super::script::Timer for CliTimer {
    fn sleep(&self, duration: Duration) -> super::script::SleepFuture {
        let (tx, rx) = oneshot::channel::<()>();
        std::thread::spawn(move || {
            std::thread::sleep(duration);
            let _ = tx.send(());
        });
        Box::pin(async move {
            let _ = rx.await;
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reply(status: u16, kind: &str, body: &str) -> Reply {
        Reply {
            status,
            headers: vec![("content-type".to_owned(), kind.to_owned())],
            body: body.as_bytes().to_vec(),
        }
    }

    fn redirect(status: u16, to: &str) -> Reply {
        Reply {
            status,
            headers: vec![("location".to_owned(), to.to_owned())],
            body: Vec::new(),
        }
    }

    /// A fresh directory per test (tests run in parallel), removed on drop.
    struct Scratch(PathBuf);
    impl Scratch {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("ntv-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            Self(dir)
        }
        fn index(&self) -> serde_json::Value {
            serde_json::from_str(&std::fs::read_to_string(self.0.join("index.json")).unwrap())
                .unwrap()
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn records_what_replays_the_same_and_leaves_out_what_may_not() {
        let dir = Scratch::new("record");
        let recorder = Recorder::new(dir.0.clone()).unwrap();
        recorder.save(
            "https://a.example.com/x?y=1",
            &reply(200, "application/json; charset=utf-8", "{}"),
        );
        // The first response wins
        recorder.save(
            "https://a.example.com/x?y=1",
            &reply(200, "text/html", "second"),
        );
        recorder.save(
            "https://b.example.com:8080/",
            &reply(200, "text/html", "<p>"),
        );
        // A deterministic error, with its body; a redirect, with its target and no file
        recorder.save(
            "https://c.example.com/gone",
            &reply(404, "application/json", r#"{"error":1}"#),
        );
        recorder.save(
            "http://d.example.com/",
            &redirect(301, "https://d.example.com/"),
        );
        // What another run may answer differently is left out
        for (url, status) in [
            ("https://e.example.com/", 503),
            ("https://f.example.com/", 429),
            ("https://g.example.com/", 408),
        ] {
            recorder.save(url, &reply(status, "text/plain", "later"));
        }
        recorder.save("https://h.example.com/", &reply(302, "", ""));

        assert_eq!(
            dir.index(),
            serde_json::json!({
                "https://a.example.com/x?y=1": "001-a.example.com.json",
                "https://b.example.com:8080/": "002-b.example.com.html",
                "https://c.example.com/gone": { "status": 404, "file": "003-c.example.com.json" },
                "http://d.example.com/": { "status": 301, "location": "https://d.example.com/" },
            })
        );
        assert_eq!(
            std::fs::read_to_string(dir.0.join("001-a.example.com.json")).unwrap(),
            "{}"
        );

        // Read back, each answers as it was recorded
        let set: HashMap<_, _> = read_fixture_set(&dir.0.join("index.json"))
            .unwrap()
            .into_iter()
            .collect();
        assert_eq!(
            set["https://a.example.com/x?y=1"],
            Fixture::ok(b"{}".to_vec())
        );
        assert_eq!(set["https://c.example.com/gone"].status, 404);
        assert_eq!(set["https://c.example.com/gone"].body, br#"{"error":1}"#);
        let moved = set["http://d.example.com/"].reply();
        assert_eq!(
            (moved.status, moved.header("location")),
            (301, Some("https://d.example.com/"))
        );
    }

    #[test]
    fn a_success_replaces_an_error_and_keeps_its_number() {
        let dir = Scratch::new("record-replace");
        let recorder = Recorder::new(dir.0.clone()).unwrap();
        recorder.save("https://a.example.com/", &reply(200, "text/html", "a"));
        recorder.save(
            "https://b.example.com/item",
            &reply(404, "text/plain", "not yet"),
        );
        recorder.save(
            "https://b.example.com/item",
            &reply(200, "application/json", "{}"),
        );
        // An error after a success changes nothing
        recorder.save("https://a.example.com/", &reply(404, "text/plain", "later"));
        assert_eq!(
            dir.index(),
            serde_json::json!({
                "https://a.example.com/": "001-a.example.com.html",
                "https://b.example.com/item": "002-b.example.com.json",
            })
        );
        // The error's file is gone with it
        assert!(!dir.0.join("002-b.example.com.txt").exists());

        // A second run adds to the set, numbered after the highest
        let again = Recorder::new(dir.0.clone()).unwrap();
        again.save("https://c.example.com/", &reply(200, "", "x"));
        assert_eq!(
            dir.index()["https://c.example.com/"],
            "003-c.example.com.bin"
        );
    }

    #[test]
    fn a_broken_index_is_refused_rather_than_written_over() {
        let dir = Scratch::new("record-broken");
        std::fs::create_dir_all(&dir.0).unwrap();
        std::fs::write(dir.0.join("index.json"), "{ \"a\": ").unwrap();
        let e = Recorder::new(dir.0.clone()).err().unwrap();
        assert!(e.contains("is not a map of url"), "{e}");
        assert_eq!(
            std::fs::read_to_string(dir.0.join("index.json")).unwrap(),
            "{ \"a\": "
        );
        // An entry whose file is missing names it
        std::fs::write(
            dir.0.join("index.json"),
            r#"{ "https://x.example/": { "status": 404, "file": "gone.json" } }"#,
        )
        .unwrap();
        let e = read_fixture_set(&dir.0.join("index.json")).unwrap_err();
        assert!(e.contains("gone.json"), "{e}");
    }
}
