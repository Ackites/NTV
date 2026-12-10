//! CLI HTTP transport (`ureq`), local fixture replay (`--fixture`/`--fixtures`), and response
//! recording (`--record`).
//!
//! Uses blocking `ureq` on one thread per request (preserving plugin concurrency) with the app's
//! unified User-Agent, 15s timeout, and `max_redirects(0)` so the script host checks `@hosts` on
//! every redirect hop.
//!
//! A fixture set is `<dir>/index.json` alongside response body files: a 200 entry is just its
//! filename (`"url": "001-a.json"`), while other statuses use `{ status, file?, location? }`.
//! Only the `location` header is persisted so redirects replay hop-by-hop through the same host
//! checks; all other headers (especially `Set-Cookie` session credentials) are deliberately omitted
//! so sensitive cookies can never be committed into test fixtures.

use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use futures::channel::oneshot;
use serde::{Deserialize, Serialize};

use super::{
    http::{self, HttpError, Reply, Request},
    script::{FetchFuture, Fetcher},
};

/// Maximum bytes read from a single HTTP response body.
const MAX_BODY: u64 = 64 * 1024 * 1024;

/// One replayed HTTP response: status, optional redirect `location` (the only recorded header so
/// `Set-Cookie` credentials are never saved to fixtures), and raw body bytes.
#[derive(Debug, Clone, PartialEq)]
pub struct Fixture {
    pub status: u16,
    pub location: Option<String>,
    pub body: Vec<u8>,
}

impl Fixture {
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

pub struct CliFetcher {
    agent: ureq::Agent,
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
        let (agent, recorder) = (self.agent.clone(), self.recorder.clone());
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
            rx.await
                .map_err(|_| HttpError::Network("the request thread ended unexpectedly".into()))?
        })
    }
}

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

    fn number(&self) -> Option<usize> {
        self.file()?.split('-').next()?.parse().ok()
    }
}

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
            Ok((
                url,
                Fixture {
                    status: entry.status(),
                    location,
                    body,
                },
            ))
        })
        .collect()
}

/// Returns why a response is not deterministic enough to record as a fixture, or `None` if it is.
/// Excludes transient failures (5xx, 408, 429) and redirects without a `Location` target.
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

/// Records deterministic HTTP responses into `<dir>/index.json` + sibling body files.
/// First response per URL wins, except a 2xx replaces an earlier non-2xx (keeping its file number);
/// only `location` is saved as a header so session cookies (`Set-Cookie`) are never written to disk.
pub struct Recorder {
    dir: PathBuf,
    index: Mutex<BTreeMap<String, Entry>>,
}

impl Recorder {
    /// Opens or creates `dir`; refuses to overwrite an existing unreadable `index.json`.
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
        let number = replaced
            .as_ref()
            .and_then(Entry::number)
            .unwrap_or_else(|| index.values().filter_map(Entry::number).max().unwrap_or(0) + 1);
        let file = (!(300..400).contains(&reply.status)).then(|| fixture_name(number, url, reply));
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

fn fixture_name(number: usize, url: &str, reply: &Reply) -> String {
    let parsed = url::Url::parse(url).ok();
    let host: String = parsed
        .as_ref()
        .and_then(|u| u.host_str())
        .unwrap_or_default()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let kind = reply
        .header("content-type")
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    let ext = [
        ("json", "json"),
        ("html", "html"),
        ("xml", "xml"),
        ("javascript", "js"),
        ("text", "txt"),
    ]
    .iter()
    .find(|(needle, _)| kind.contains(needle))
    .map_or("bin", |(_, e)| e);
    format!("{number:03}-{host}.{ext}")
}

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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::ScratchDir;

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

    fn index_json(dir: &ScratchDir) -> serde_json::Value {
        serde_json::from_str(&std::fs::read_to_string(dir.path().join("index.json")).unwrap())
            .unwrap()
    }

    #[test]
    fn records_what_replays_the_same_and_leaves_out_what_may_not() {
        let dir = ScratchDir::empty("record");
        let recorder = Recorder::new(dir.0.clone()).unwrap();
        recorder.save(
            "https://a.example.com/x?y=1",
            &reply(200, "application/json; charset=utf-8", "{}"),
        );
        recorder.save(
            "https://a.example.com/x?y=1",
            &reply(200, "text/html", "second"),
        );
        recorder.save(
            "https://b.example.com:8080/",
            &reply(200, "text/html", "<p>"),
        );
        recorder.save(
            "https://c.example.com/gone",
            &reply(404, "application/json", r#"{"error":1}"#),
        );
        recorder.save(
            "http://d.example.com/",
            &redirect(301, "https://d.example.com/"),
        );
        for (url, status) in [
            ("https://e.example.com/", 503),
            ("https://f.example.com/", 429),
            ("https://g.example.com/", 408),
        ] {
            recorder.save(url, &reply(status, "text/plain", "later"));
        }
        recorder.save("https://h.example.com/", &reply(302, "", ""));

        assert_eq!(
            index_json(&dir),
            serde_json::json!({
                "https://a.example.com/x?y=1": "001-a.example.com.json",
                "https://b.example.com:8080/": "002-b.example.com.html",
                "https://c.example.com/gone": { "status": 404, "file": "003-c.example.com.json" },
                "http://d.example.com/": { "status": 301, "location": "https://d.example.com/" },
            })
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("001-a.example.com.json")).unwrap(),
            "{}"
        );

        let set: HashMap<_, _> = read_fixture_set(&dir.path().join("index.json"))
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
        let dir = ScratchDir::empty("record-replace");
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
        recorder.save("https://a.example.com/", &reply(404, "text/plain", "later"));
        assert_eq!(
            index_json(&dir),
            serde_json::json!({
                "https://a.example.com/": "001-a.example.com.html",
                "https://b.example.com/item": "002-b.example.com.json",
            })
        );
        assert!(!dir.path().join("002-b.example.com.txt").exists());

        let again = Recorder::new(dir.0.clone()).unwrap();
        again.save("https://c.example.com/", &reply(200, "", "x"));
        assert_eq!(
            index_json(&dir)["https://c.example.com/"],
            "003-c.example.com.bin"
        );
    }

    #[test]
    fn a_broken_index_is_refused_rather_than_written_over() {
        let dir = ScratchDir::new("record-broken");
        let idx = dir.path().join("index.json");
        std::fs::write(&idx, "{ \"a\": ").unwrap();
        let e = Recorder::new(dir.0.clone()).err().unwrap();
        assert!(e.contains("is not a map of url"), "{e}");
        assert_eq!(std::fs::read_to_string(&idx).unwrap(), "{ \"a\": ");
        std::fs::write(
            &idx,
            r#"{ "https://x.example/": { "status": 404, "file": "gone.json" } }"#,
        )
        .unwrap();
        let e = read_fixture_set(&idx).unwrap_err();
        assert!(e.contains("gone.json"), "{e}");
    }
}
