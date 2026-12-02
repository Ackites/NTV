//! The network the command line plugin runner ([`crate::cli`]) uses: blocking `ureq` requests, one thread per request (so a plugin's concurrent requests stay concurrent),
//! with the same unified UA and 15 second timeout as the app and without following redirects (the runtime checks the host hop by hop and then follows).
//!
//! Local files can be given as the response of certain URLs (`--fixture`), for test samples while writing a plugin and for offline debugging; with `offline` every other request fails.

use std::{collections::HashMap, sync::Arc, time::Duration};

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
}

impl CliFetcher {
    pub fn new(fixtures: HashMap<String, Vec<u8>>, offline: bool) -> Self {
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
        let (tx, rx) = oneshot::channel();
        std::thread::spawn(move || {
            let _ = tx.send(send(&agent, request));
        });
        Box::pin(async move {
            rx.await.map_err(|_| {
                HttpError::Network(String::from("the request thread ended unexpectedly"))
            })?
        })
    }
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
