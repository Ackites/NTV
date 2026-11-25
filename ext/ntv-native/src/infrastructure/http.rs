//! HTTP access: nsh's `fetch` (going through the platform's network stack) with a unified UA and timeout on top.

use std::{fmt, future::Future, pin::pin, task::Poll, time::Duration};

use nsh_core::{platform::HttpRequest, prelude::*};

/// The timeout of one request: resource sites commonly answer in 0.4 to 3 seconds while a few sites leave a connection hanging for a long time.
const TIMEOUT: Duration = Duration::from_secs(15);

const USER_AGENT: &str = "Mozilla/5.0 (Linux; Android 15) NTV/0.1";

/// Why an HTTP request failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HttpError {
    /// No response within [`TIMEOUT`].
    Timeout,
    Status(u16),
    /// A network layer failure (DNS, connecting, TLS and so on).
    Network(String),
}

impl fmt::Display for HttpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Timeout => write!(f, "请求超时"),
            Self::Status(code) => write!(f, "服务器返回 HTTP {code}"),
            Self::Network(message) => write!(f, "网络错误：{message}"),
        }
    }
}

pub async fn get_text(url: &str) -> Result<String, HttpError> {
    get_text_with(url, &[]).await
}

pub async fn get_text_with(url: &str, headers: &[(String, String)]) -> Result<String, HttpError> {
    let mut request = HttpRequest::get(url);
    if !headers
        .iter()
        .any(|(k, _)| k.eq_ignore_ascii_case("user-agent"))
    {
        request = request.header("User-Agent", USER_AGENT);
    }
    for (key, value) in headers {
        request = request.header(key.as_str(), value.as_str());
    }
    let mut response = pin!(fetch(request));
    let mut deadline = pin!(timer(TIMEOUT));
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
        Some(Ok(response)) if !response.ok() => Err(HttpError::Status(response.status())),
        Some(Ok(response)) => Ok(response.text()),
    }
}
