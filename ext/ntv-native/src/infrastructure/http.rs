//! HTTP access: nsh's `fetch` (going through the platform's network stack) with a unified UA and timeout on top.

use std::{fmt, future::Future, pin::pin, task::Poll, time::Duration};

use nsh_core::{platform::HttpRequest, prelude::*};
use url::Url;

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
    Redirect,
}

impl fmt::Display for HttpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Timeout => write!(f, "请求超时"),
            Self::Status(code) => write!(f, "服务器返回 HTTP {code}"),
            Self::Network(message) => write!(f, "网络错误：{message}"),
            Self::Redirect => write!(f, "服务器返回的重定向地址无效"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reply {
    Text(String),
    Redirect(String),
}

pub async fn get_text(url: &str) -> Result<String, HttpError> {
    text(send(request(url, &[])).await?)
}

pub async fn get_once(url: &str, headers: &[(String, String)]) -> Result<Reply, HttpError> {
    let mut request = request(url, headers);
    request.follow_redirects = false;
    let response = send(request).await?;
    if (300..400).contains(&response.status()) {
        let location = response.header("location").ok_or(HttpError::Redirect)?;
        let target = Url::parse(url)
            .and_then(|base| base.join(location))
            .map_err(|_| HttpError::Redirect)?;
        return Ok(Reply::Redirect(target.into()));
    }
    text(response).map(Reply::Text)
}

fn request(url: &str, headers: &[(String, String)]) -> HttpRequest {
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
    request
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

fn text(response: HttpResponse) -> Result<String, HttpError> {
    if response.ok() {
        Ok(response.text())
    } else {
        Err(HttpError::Status(response.status()))
    }
}
