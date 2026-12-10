//! HTTP access via `nsh_core::fetch` (platform network stack) with a unified User-Agent, timeout,
//! per-host concurrency limiting ([`host_limit`]), and engine-thread [`Engine`] construction.
//!
//! [`send_once`] never follows redirects so the QuickJS host checks `@hosts` on every hop and
//! decodes response charsets via [`super::charset`].

use std::{fmt, pin::pin, rc::Rc, time::Duration};

use futures::future::{Either, select};
use nsh_core::{platform::HttpRequest, prelude::*};

use super::{
    host_limit,
    script::{FetchFuture, Fetcher, SleepFuture, Timer},
    worker::Engine,
};
use crate::i18n::tr;

/// Per-request timeout: resource sites usually reply in 0.4-3s, while dead ones hang indefinitely.
pub(crate) const TIMEOUT: Duration = Duration::from_secs(15);
/// Default User-Agent (some sites reject empty or overtly programmatic User-Agents).
pub(crate) const USER_AGENT: &str = "Mozilla/5.0 (Linux; Android 15) NTV/0.1";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HttpError {
    Timeout,
    Network(String),
}

impl HttpError {
    /// Stable error code (`TIMEOUT` / `NETWORK`) for plugin scripts, independent of UI language.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Timeout => "TIMEOUT",
            Self::Network(_) => "NETWORK",
        }
    }
}

impl fmt::Display for HttpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Timeout => f.write_str(&tr!("host.timeout")),
            Self::Network(message) => f.write_str(&tr!("host.network", reason = message)),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Request {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
}

impl Request {
    pub fn get(url: impl Into<String>, headers: Vec<(String, String)>) -> Self {
        Self {
            method: "GET".to_owned(),
            url: url.into(),
            headers,
            body: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Reply {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Reply {
    #[cfg(test)]
    pub fn text(body: impl Into<String>) -> Self {
        Self {
            status: 200,
            headers: Vec::new(),
            body: body.into().into_bytes(),
        }
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }
}

/// Sends one HTTP request without following redirects, racing [`TIMEOUT`].
pub async fn send_once(request: &Request) -> Result<Reply, HttpError> {
    let mut http = HttpRequest::new(request.method.as_str(), request.url.as_str());
    http.follow_redirects = false;
    if !request
        .headers
        .iter()
        .any(|(k, _)| k.eq_ignore_ascii_case("user-agent"))
    {
        http = http.header("User-Agent", USER_AGENT);
    }
    for (key, value) in &request.headers {
        http = http.header(key.as_str(), value.as_str());
    }
    if let Some(body) = &request.body {
        http = http.body(body.clone());
    }
    // Race request against timeout; whichever finishes first drops and cancels the other.
    let response = match select(pin!(fetch(http)), pin!(timer(TIMEOUT))).await {
        Either::Left((Ok(res), _)) => res,
        Either::Left((Err(msg), _)) => return Err(HttpError::Network(msg)),
        Either::Right(((), _)) => return Err(HttpError::Timeout),
    };
    Ok(Reply {
        status: response.status(),
        headers: response
            .head
            .headers
            .iter()
            .map(|(k, v)| (k.to_ascii_lowercase(), v.clone()))
            .collect(),
        body: response.body,
    })
}

struct NshFetcher;

impl Fetcher for NshFetcher {
    fn send(&self, request: Request) -> FetchFuture {
        Box::pin(async move {
            let _permit = host_limit::acquire(&request.url).await;
            send_once(&request).await
        })
    }
}

struct NshTimer;

impl Timer for NshTimer {
    fn sleep(&self, duration: Duration) -> SleepFuture {
        Box::pin(timer(duration))
    }
}

/// Real engine-thread network and timer services for the worker pool.
pub fn engine() -> Engine {
    Engine {
        fetcher: Rc::new(NshFetcher),
        timer: Rc::new(NshTimer),
    }
}
