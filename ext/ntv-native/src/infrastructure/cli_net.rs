//! The network the command line plugin runner ([`crate::cli`]) uses: blocking `ureq` requests, one thread per request (so a plugin's concurrent requests stay concurrent),
//! with the same unified UA and 15 second timeout as the app and without following redirects (the runtime checks the host hop by hop and then follows).
//!
//! Local files can be given as the response of certain URLs (`--fixture`), for test samples while writing a plugin and for offline debugging; with `offline` every other request fails.
//! With a [`Recorder`] every 200 response from the network is also saved as such a file (`--record`), so samples come from one real run.

use std::{
    collections::{BTreeMap, HashMap},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

use futures::channel::oneshot;

use super::{
    http::{self, HttpError, Reply, Request},
    script::{FetchFuture, Fetcher},
};

/// At most this many bytes are read from one response.
const MAX_BODY: u64 = 64 * 1024 * 1024;

/// The command line network: the real network plus local responses per URL.
pub struct CliFetcher {
    agent: ureq::Agent,
    /// URL → response body (a GET with status 200).
    fixtures: Arc<HashMap<String, Vec<u8>>>,
    offline: bool,
    recorder: Option<Arc<Recorder>>,
}

impl CliFetcher {
    pub fn new(
        fixtures: HashMap<String, Vec<u8>>,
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
        if let Some(body) = self.fixtures.get(&request.url) {
            log::info!("ntv.cli: {} {} ← local file", request.method, request.url);
            let reply = Reply {
                status: 200,
                headers: Vec::new(),
                body: body.clone(),
            };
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

/// Saves the network's 200 responses into a directory as fixtures: one file per URL (the first
/// response wins) and `index.json` mapping each URL to its file, the form `--fixtures` reads.
pub struct Recorder {
    dir: PathBuf,
    index: Mutex<BTreeMap<String, String>>,
}

impl Recorder {
    /// Records into `dir` (created when missing), adding to the `index.json` already there.
    pub fn new(dir: PathBuf) -> Result<Self, String> {
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("cannot create the directory {}: {e}", dir.display()))?;
        let index = std::fs::read_to_string(dir.join("index.json"))
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        Ok(Self {
            dir,
            index: Mutex::new(index),
        })
    }

    fn save(&self, url: &str, reply: &Reply) {
        if reply.status != 200 {
            log::warn!("ntv.cli: not recorded (HTTP {}): {url}", reply.status);
            return;
        }
        let mut index = self.index.lock().unwrap_or_else(|e| e.into_inner());
        if index.contains_key(url) {
            return;
        }
        let file = fixture_name(index.len() + 1, url, reply);
        let saved = std::fs::write(self.dir.join(&file), &reply.body).and_then(|()| {
            index.insert(url.to_owned(), file.clone());
            let text = serde_json::to_string_pretty(&*index).unwrap_or_default();
            std::fs::write(
                self.dir.join("index.json"),
                text + "
",
            )
        });
        match saved {
            Ok(()) => log::info!("ntv.cli: recorded {url} → {file}"),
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

    #[test]
    fn records_ok_responses_once_with_an_index() {
        let dir = std::env::temp_dir().join(format!("ntv-record-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let recorder = Recorder::new(dir.clone()).unwrap();
        recorder.save(
            "https://api.example.com/a?x=1",
            &reply(200, "application/json; charset=utf-8", "{}"),
        );
        recorder.save(
            "https://api.example.com/a?x=1",
            &reply(200, "text/html", "second"),
        );
        recorder.save(
            "https://b.example.com:8080/",
            &reply(200, "text/html", "<p>"),
        );
        recorder.save(
            "https://c.example.com/",
            &reply(404, "text/html", "missing"),
        );
        let index: BTreeMap<String, String> =
            serde_json::from_str(&std::fs::read_to_string(dir.join("index.json")).unwrap())
                .unwrap();
        assert_eq!(index.len(), 2);
        assert_eq!(
            index["https://api.example.com/a?x=1"],
            "001-api.example.com.json"
        );
        assert_eq!(
            index["https://b.example.com:8080/"],
            "002-b.example.com.html"
        );
        // The first response wins
        assert_eq!(
            std::fs::read_to_string(dir.join("001-api.example.com.json")).unwrap(),
            "{}"
        );
        // A second run adds to the index already there
        let again = Recorder::new(dir.clone()).unwrap();
        again.save("https://d.example.com/", &reply(200, "", "x"));
        let index: BTreeMap<String, String> =
            serde_json::from_str(&std::fs::read_to_string(dir.join("index.json")).unwrap())
                .unwrap();
        assert_eq!(index["https://d.example.com/"], "003-d.example.com.bin");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
