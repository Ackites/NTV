//! HTTP access: nsh's `fetch` (going through the platform's network stack) with a unified UA and timeout on top.
//!
//! [`send_once`]: any method and body, **not** following redirects, handing back the status code, headers and body unchanged.
//! Every plugin request goes out through it, redirects are followed by the plugin runtime after checking the host hop by hop, and the body's encoding is decoded by the runtime with [`super::charset`].

use std::{fmt, future::Future, pin::pin, task::Poll, time::Duration};

use crate::i18n::tr;
use nsh_core::{platform::HttpRequest, prelude::*};

/// The timeout of one request: resource sites commonly answer in 0.4 to 3 seconds while a few sites leave a connection hanging for a long time.
pub(crate) const TIMEOUT: Duration = Duration::from_secs(15);

/// The default UA (some sites refuse an empty UA or an obviously programmatic one).
pub(crate) const USER_AGENT: &str = "Mozilla/5.0 (Linux; Android 15) NTV/0.1";

/// Why an HTTP request failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HttpError {
    /// No response within [`TIMEOUT`].
    Timeout,
    /// A network layer failure (DNS, connecting, TLS and so on).
    Network(String),
}

impl HttpError {
    /// The code a plugin tests (`e.code`) instead of the message, which follows the app's language.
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

/// One request.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Request {
    /// The method name in uppercase.
    pub method: String,
    pub url: String,
    /// The headers; the default UA is added when no `User-Agent` is given.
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

/// The response of one request (redirects are not followed, a 3xx is handed back as it is).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Reply {
    pub status: u16,
    /// The response headers, names lowercased.
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Reply {
    /// A 2xx text response (for tests).
    #[cfg(test)]
    pub fn text(body: impl Into<String>) -> Self {
        Self {
            status: 200,
            headers: Vec::new(),
            body: body.into().into_bytes(),
        }
    }

    /// The first response header named `name` (lowercase).
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }
}

/// Sends one request, **not** following redirects.
pub async fn send_once(request: &Request) -> Result<Reply, HttpError> {
    let mut http = build(request);
    http.follow_redirects = false;
    let response = send(http).await?;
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

/// A platform request: it carries the headers and uses the default UA when none is given.
fn build(request: &Request) -> HttpRequest {
    let mut http = HttpRequest::new(request.method.as_str(), request.url.as_str());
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
    http
}

/// Sends the request, racing the [`TIMEOUT`] timer.
async fn send(request: HttpRequest) -> Result<HttpResponse, HttpError> {
    let mut response = pin!(fetch(request));
    let mut deadline = pin!(timer(TIMEOUT));
    // Whichever finishes first decides the result; the other is dropped on return (cancelling the request)
    let outcome = std::future::poll_fn(|cx| {
        if let Poll::Ready(result) = response.as_mut().poll(cx) {
            return Poll::Ready(Some(result));
        }
        deadline.as_mut().poll(cx).map(|()| None)
    })
    .await;
    match outcome {
        None => Err(HttpError::Timeout),
        Some(Err(message)) => Err(HttpError::Network(message)),
        Some(Ok(response)) => Ok(response),
    }
}
