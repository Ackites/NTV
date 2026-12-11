//! HTML page metadata fetcher (`Resolvers.fetchPageMeta(url, cancel?)`): extracts Open Graph,
//! Twitter Card, and HTML title/cover metadata for pasted web links while short-circuiting
//! direct video/audio/playlist streams without downloading large payloads.
//!
//! Security & resource invariants:
//! - Only `http://` and `https://` URLs without embedded credentials (`user:pass@host`) are allowed.
//! - Loopback, link-local / cloud metadata (`169.254.169.254`, `100.64.0.0/10`), private LAN,
//!   unspecified, multicast, broadcast, and internal domains are blocked on both initial requests,
//!   every redirect hop (max 5), and extracted image URLs.
//! - A `HEAD` pre-flight short-circuits non-HTML media/playlist responses (`video/*`, `audio/*`,
//!   `application/vnd.apple.mpegurl`, `application/dash+xml`, `application/octet-stream`, etc.)
//!   before issuing a `GET`; `GET` also short-circuits on non-HTML `Content-Type` and enforces a
//!   strict 512 KiB body cap prior to charset decoding and `scraper` HTML parsing.

use std::{
    cell::RefCell,
    collections::{HashMap, VecDeque},
    fmt,
    net::{Ipv4Addr, Ipv6Addr},
    pin::pin,
    rc::Rc,
    task::Poll,
    time::{Duration, Instant},
};

use encoding_rs::Encoding;
use futures_timer::Delay;
use nsh_core::prelude::*;
use scraper::{ElementRef, Html};
use serde::Serialize;
use url::{Host, Url};

use crate::{
    i18n::tr,
    infrastructure::{
        charset,
        http::{self, HttpError, Reply, Request},
        script::{Fetcher, Services, cancel::CancelToken},
        worker,
    },
};

/// Maximum response payload decoded and parsed as HTML (512 KiB).
pub const MAX_BODY_BYTES: usize = 512 * 1024;
/// Maximum HTTP redirect hops followed for a single metadata lookup.
const MAX_REDIRECTS: usize = 5;
/// Total wall-clock timeout for a metadata lookup (preflight + GET + redirects).
const FETCH_TIMEOUT: Duration = Duration::from_secs(12);
/// Maximum length retained for an extracted page title (Unicode scalar values).
const MAX_TITLE_CHARS: usize = 300;
/// Maximum early cancellations remembered before their matching `Resolvers.fetchPageMeta` starts.
const MAX_EARLY_CANCELS: usize = 256;
/// Credential headers stripped if a redirect crosses origins.
const CREDENTIAL_HEADERS: &[&str] = &["authorization", "cookie", "proxy-authorization"];
/// Accept header favoring HTML documents while permitting media/playlist probing.
const ACCEPT_HEADER: &str = "text/html,application/xhtml+xml,*/*;q=0.8";

/// Metadata extracted from a web page or detected on a direct media/playlist URL.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageMeta {
    pub url: String,
    pub final_url: String,
    pub is_html: bool,
    pub content_type: Option<String>,
    pub title: Option<String>,
    pub image: Option<String>,
}

/// Why a URL failed scheme/credential/SSRF validation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UrlError {
    Empty,
    Invalid,
    Scheme,
    Userinfo,
    BlockedHost(String),
}

impl fmt::Display for UrlError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Empty => f.write_str("URL is empty"),
            Self::Invalid => f.write_str("Invalid URL"),
            Self::Scheme => f.write_str("URL must use http:// or https://"),
            Self::Userinfo => f.write_str("URL must not contain embedded credentials"),
            Self::BlockedHost(host) => write!(f, "Blocked host: {host}"),
        }
    }
}

/// Why fetching or validating page metadata failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WebMetaError {
    Url(UrlError),
    Cancelled,
    Timeout,
    Network(String),
    HttpStatus(u16),
    BadRedirect(String),
    TooManyRedirects(String),
}

impl From<UrlError> for WebMetaError {
    fn from(err: UrlError) -> Self {
        Self::Url(err)
    }
}

impl fmt::Display for WebMetaError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Url(err) => err.fmt(f),
            Self::Cancelled => f.write_str(&tr!("host.cancelled")),
            Self::Timeout => f.write_str(&tr!("host.timeout")),
            Self::Network(reason) => f.write_str(&tr!("host.network", reason = reason)),
            Self::HttpStatus(status) => f.write_str(&tr!("host.http_status", status = status)),
            Self::BadRedirect(location) => {
                f.write_str(&tr!("host.bad_redirect", location = location))
            }
            Self::TooManyRedirects(url) => f.write_str(&tr!("host.too_many_redirects", url = url)),
        }
    }
}

#[derive(Default)]
struct CancelRegistry {
    running: HashMap<String, CancelToken>,
    early: VecDeque<String>,
}

thread_local! {
    static CANCEL_REGISTRY: RefCell<CancelRegistry> = RefCell::default();
}

struct CancelGuard {
    key: Option<String>,
    token: CancelToken,
}

impl Drop for CancelGuard {
    fn drop(&mut self) {
        if let Some(key) = self.key.take() {
            CANCEL_REGISTRY.with_borrow_mut(|r| {
                r.running.remove(&key);
            });
        }
    }
}

fn register_cancel(token_id: Option<String>) -> CancelGuard {
    let key = token_id
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let token = CancelToken::default();
    if let Some(k) = &key {
        CANCEL_REGISTRY.with_borrow_mut(|r| {
            if let Some(pos) = r.early.iter().position(|e| e == k) {
                r.early.remove(pos);
                token.cancel();
            }
            r.running.insert(k.clone(), token.clone());
        });
    }
    CancelGuard { key, token }
}

/// Cancels an in-flight `Resolvers.fetchPageMeta` call carrying `token`, aborting pending I/O.
pub fn cancel(token: &str) {
    let key = token.trim();
    if key.is_empty() {
        return;
    }
    CANCEL_REGISTRY.with_borrow_mut(|r| match r.running.get(key) {
        Some(t) => t.cancel(),
        None => {
            if r.early.len() >= MAX_EARLY_CANCELS {
                r.early.pop_front();
            }
            r.early.push_back(key.to_owned());
        }
    });
}

/// Runs [`WebMetaClient::fetch_page_meta`] on the shared worker pool while proxying HTTP hops
/// through the engine thread's [`http::send_once`] transport.
pub async fn fetch(url: String, cancel_id: Option<String>) -> Result<PageMeta, String> {
    let guard = register_cancel(cancel_id);
    let cancel_token = guard.token.clone();
    let work = move |services: Services| -> futures::future::LocalBoxFuture<'static, Result<PageMeta, String>> {
        let client = WebMetaClient::new(services.fetcher);
        let cancel = services.cancel;
        Box::pin(async move {
            client
                .fetch_page_meta(&url, &cancel)
                .await
                .map_err(|e| e.to_string())
        })
    };
    worker::start(nsh_core::data_dir());
    worker::run(
        "resolver.fetch_page_meta".to_owned(),
        http::engine(),
        cancel_token,
        work,
    )
    .await?
}

/// Bounded, SSRF-hardened HTML page metadata client backed by an NTV [`Fetcher`].
#[derive(Clone)]
pub struct WebMetaClient {
    fetcher: Rc<dyn Fetcher>,
    allow_loopback: bool,
}

impl WebMetaClient {
    /// Production client with strict SSRF host blocking (including loopback).
    pub fn new(fetcher: Rc<dyn Fetcher>) -> Self {
        Self {
            fetcher,
            allow_loopback: false,
        }
    }

    /// Creates a client with configurable loopback opt-in for unit tests.
    #[cfg(test)]
    pub fn for_test(fetcher: Rc<dyn Fetcher>, allow_loopback: bool) -> Self {
        Self {
            fetcher,
            allow_loopback,
        }
    }

    /// Fetches and extracts HTML metadata (`og:title`/`twitter:title`/`<title>` and resolved
    /// `og:image`/`twitter:image`/`link[rel=image_src]`), or short-circuits non-HTML media URLs.
    pub async fn fetch_page_meta(
        &self,
        raw_url: &str,
        cancel: &CancelToken,
    ) -> Result<PageMeta, WebMetaError> {
        if cancel.is_cancelled() {
            return Err(WebMetaError::Cancelled);
        }
        let initial = validate_http_url(raw_url, self.allow_loopback)?;
        let initial_url: String = initial.into();
        let deadline = Instant::now() + FETCH_TIMEOUT;

        // Pre-flight with HEAD so multi-gigabyte direct video/audio/playlist streams return
        // `isHtml: false` immediately without transferring any body bytes.
        let (get_start_url, remaining_redirects, use_range) = match self
            .exchange_with_redirects(
                "HEAD",
                &initial_url,
                vec![("Accept".to_owned(), ACCEPT_HEADER.to_owned())],
                MAX_REDIRECTS,
                deadline,
                cancel,
            )
            .await
        {
            Ok((reply, head_final_url, hops)) if (200..300).contains(&reply.status) => {
                let mime = mime_essence(reply.header("content-type"));
                if let Some(ct) = mime.as_deref()
                    && !is_html_mime(ct)
                {
                    return Ok(PageMeta {
                        url: initial_url,
                        final_url: head_final_url,
                        is_html: false,
                        content_type: mime,
                        title: None,
                        image: None,
                    });
                }
                let oversized = reply
                    .header("content-length")
                    .and_then(|v| v.trim().parse::<usize>().ok())
                    .is_some_and(|len| len > MAX_BODY_BYTES);
                (
                    head_final_url,
                    MAX_REDIRECTS.saturating_sub(hops),
                    oversized,
                )
            }
            // Security, redirect, timeout, and cancellation failures must never fall back to GET.
            Err(
                err @ (WebMetaError::Cancelled
                | WebMetaError::Timeout
                | WebMetaError::Url(_)
                | WebMetaError::BadRedirect(_)
                | WebMetaError::TooManyRedirects(_)),
            ) => return Err(err),
            // Servers that reject or drop HEAD (e.g. 405/501/403) fall back cleanly to GET.
            Ok(_) | Err(WebMetaError::Network(_) | WebMetaError::HttpStatus(_)) => {
                (initial_url.clone(), MAX_REDIRECTS, false)
            }
        };

        let mut get_headers = vec![("Accept".to_owned(), ACCEPT_HEADER.to_owned())];
        if use_range {
            get_headers.push((
                "Range".to_owned(),
                format!("bytes=0-{}", MAX_BODY_BYTES - 1),
            ));
        }

        let (mut reply, mut final_url, _) = self
            .exchange_with_redirects(
                "GET",
                &get_start_url,
                get_headers,
                remaining_redirects,
                deadline,
                cancel,
            )
            .await?;

        // Retry once without Range if a server advertised a large Content-Length on HEAD but
        // rejected the ranged GET with 416 Range Not Satisfiable.
        if use_range && reply.status == 416 {
            let retried = self
                .exchange_with_redirects(
                    "GET",
                    &final_url,
                    vec![("Accept".to_owned(), ACCEPT_HEADER.to_owned())],
                    remaining_redirects,
                    deadline,
                    cancel,
                )
                .await?;
            reply = retried.0;
            final_url = retried.1;
        }

        if !(200..300).contains(&reply.status) {
            return Err(WebMetaError::HttpStatus(reply.status));
        }

        let raw_ct = reply.header("content-type").map(str::to_owned);
        let mime = mime_essence(raw_ct.as_deref());
        if let Some(ct) = mime.as_deref()
            && !is_html_mime(ct)
        {
            return Ok(PageMeta {
                url: initial_url,
                final_url,
                is_html: false,
                content_type: mime,
                title: None,
                image: None,
            });
        }

        // Enforce strict 512 KiB cap before sniffing, charset decoding, or HTML DOM parsing.
        let mut body = reply.body;
        let truncated = body.len() > MAX_BODY_BYTES;
        if truncated {
            body.truncate(MAX_BODY_BYTES);
        }

        if mime.is_none() && !looks_like_html(&body) {
            return Ok(PageMeta {
                url: initial_url,
                final_url,
                is_html: false,
                content_type: None,
                title: None,
                image: None,
            });
        }

        let decoded = decode_html(&body, raw_ct.as_deref(), truncated);
        let base_url = Url::parse(&final_url).map_err(|_| UrlError::Invalid)?;
        let (title, image) = extract_html_meta(&decoded, &base_url, self.allow_loopback);

        Ok(PageMeta {
            url: initial_url,
            final_url,
            is_html: true,
            content_type: mime,
            title,
            image,
        })
    }

    async fn exchange_with_redirects(
        &self,
        method: &str,
        initial_url: &str,
        headers: Vec<(String, String)>,
        max_redirects: usize,
        deadline: Instant,
        cancel: &CancelToken,
    ) -> Result<(Reply, String, usize), WebMetaError> {
        let mut request = Request {
            method: method.to_owned(),
            url: initial_url.to_owned(),
            headers,
            body: None,
        };

        for hop in 0..=max_redirects {
            if cancel.is_cancelled() {
                return Err(WebMetaError::Cancelled);
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(WebMetaError::Timeout);
            }

            let reply = race_fetch(self.fetcher.send(request.clone()), cancel, remaining)
                .await
                .map_err(|stop| match stop {
                    RaceStop::Cancelled => WebMetaError::Cancelled,
                    RaceStop::Timeout | RaceStop::Http(HttpError::Timeout) => WebMetaError::Timeout,
                    RaceStop::Http(HttpError::Network(msg)) => WebMetaError::Network(msg),
                })?;

            let Some(location) = reply
                .header("location")
                .filter(|_| matches!(reply.status, 301 | 302 | 303 | 307 | 308))
            else {
                return Ok((reply, request.url, hop));
            };

            let current = Url::parse(&request.url)
                .map_err(|_| WebMetaError::BadRedirect(location.to_owned()))?;
            let joined = current
                .join(location)
                .map_err(|_| WebMetaError::BadRedirect(location.to_owned()))?;
            let validated_next = validate_http_url(joined.as_str(), self.allow_loopback).map_err(
                |err| match err {
                    UrlError::BlockedHost(_) | UrlError::Scheme | UrlError::Userinfo => {
                        WebMetaError::Url(err)
                    }
                    _ => WebMetaError::BadRedirect(location.to_owned()),
                },
            )?;

            if current.origin() != validated_next.origin() {
                request.headers.retain(|(name, _)| {
                    !CREDENTIAL_HEADERS
                        .iter()
                        .any(|c| name.eq_ignore_ascii_case(c))
                });
            }
            request.url = validated_next.into();
        }

        Err(WebMetaError::TooManyRedirects(initial_url.to_owned()))
    }
}

enum RaceStop {
    Cancelled,
    Timeout,
    Http(HttpError),
}

async fn race_fetch(
    fut: impl std::future::Future<Output = Result<Reply, HttpError>>,
    cancel: &CancelToken,
    timeout: Duration,
) -> Result<Reply, RaceStop> {
    let mut fut = pin!(fut);
    let mut cancelled = pin!(cancel.cancelled());
    let mut timer = pin!(Delay::new(timeout));
    std::future::poll_fn(|cx| {
        if let Poll::Ready(res) = fut.as_mut().poll(cx) {
            return Poll::Ready(res.map_err(RaceStop::Http));
        }
        if cancelled.as_mut().poll(cx).is_ready() {
            return Poll::Ready(Err(RaceStop::Cancelled));
        }
        if timer.as_mut().poll(cx).is_ready() {
            return Poll::Ready(Err(RaceStop::Timeout));
        }
        Poll::Pending
    })
    .await
}

/// Validates an HTTP(S) URL against strict scheme, credential, and SSRF host rules.
pub fn validate_http_url(raw: &str, allow_loopback: bool) -> Result<Url, UrlError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(UrlError::Empty);
    }
    let mut parsed = Url::parse(trimmed).map_err(|_| UrlError::Invalid)?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(UrlError::Scheme);
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(UrlError::Userinfo);
    }
    validate_host(&parsed, allow_loopback)?;
    parsed.set_fragment(None);
    Ok(parsed)
}

fn validate_host(url: &Url, allow_loopback: bool) -> Result<(), UrlError> {
    let Some(host) = url.host() else {
        return Err(UrlError::Invalid);
    };
    match host {
        Host::Ipv4(v4) => {
            if is_blocked_ipv4(v4, allow_loopback) {
                return Err(UrlError::BlockedHost(v4.to_string()));
            }
        }
        Host::Ipv6(v6) => {
            if is_blocked_ipv6(v6, allow_loopback) {
                return Err(UrlError::BlockedHost(format!("[{v6}]")));
            }
        }
        Host::Domain(domain) => {
            let clean = domain.trim_end_matches('.').to_ascii_lowercase();
            if clean.is_empty() {
                return Err(UrlError::Invalid);
            }
            if is_blocked_domain(&clean, allow_loopback) {
                return Err(UrlError::BlockedHost(clean));
            }
        }
    }
    Ok(())
}

fn is_blocked_ipv4(ip: Ipv4Addr, allow_loopback: bool) -> bool {
    if ip.is_loopback() {
        return !allow_loopback;
    }
    let octets = ip.octets();
    let is_cgnat = octets[0] == 100 && (octets[1] & 0b1100_0000) == 64; // 100.64.0.0/10
    let is_benchmark = octets[0] == 198 && (octets[1] == 18 || octets[1] == 19); // 198.18.0.0/15
    let is_reserved = octets[0] >= 240; // 240.0.0.0/4
    let is_this_network = octets[0] == 0; // 0.0.0.0/8

    ip.is_unspecified()
        || is_this_network
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_multicast()
        || ip.is_broadcast()
        || ip.is_documentation()
        || is_cgnat
        || is_benchmark
        || is_reserved
}

fn is_blocked_ipv6(ip: Ipv6Addr, allow_loopback: bool) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_blocked_ipv4(v4, allow_loopback);
    }
    #[allow(deprecated)]
    if let Some(v4) = ip.to_ipv4()
        && !ip.is_loopback()
        && !ip.is_unspecified()
    {
        return is_blocked_ipv4(v4, allow_loopback);
    }
    if ip.is_loopback() {
        return !allow_loopback;
    }
    let segs = ip.segments();
    let is_unique_local = (segs[0] & 0xFE00) == 0xFC00; // fc00::/7
    let is_link_local = (segs[0] & 0xFFC0) == 0xFE80; // fe80::/10
    let is_site_local = (segs[0] & 0xFFC0) == 0xFEC0; // fec0::/10

    ip.is_unspecified() || ip.is_multicast() || is_unique_local || is_link_local || is_site_local
}

fn is_blocked_domain(domain: &str, allow_loopback: bool) -> bool {
    if domain == "localhost" || domain.ends_with(".localhost") {
        return !allow_loopback;
    }
    matches!(
        domain,
        "metadata.google.internal" | "metadata.goog" | "instance-data" | "metadata"
    ) || domain.ends_with(".local")
        || domain.ends_with(".internal")
        || domain.ends_with(".home.arpa")
        || domain.ends_with(".localdomain")
}

/// Extracts the lowercased MIME essence (`"text/html"` from `"text/html; charset=GBK"`).
fn mime_essence(raw: Option<&str>) -> Option<String> {
    let ct = raw?.split(';').next()?.trim();
    (!ct.is_empty()).then(|| ct.to_ascii_lowercase())
}

/// Returns true only for HTML/XHTML MIME types that should be decoded and parsed.
fn is_html_mime(mime: &str) -> bool {
    matches!(mime, "text/html" | "application/xhtml+xml")
}

/// Conservative HTML sniff used only when the server omitted `Content-Type`.
fn looks_like_html(body: &[u8]) -> bool {
    let bytes = body.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(body);
    let head = &bytes[..bytes.len().min(512)];
    let text = String::from_utf8_lossy(head);
    let trimmed = text.trim_start().to_ascii_lowercase();
    [
        "<!doctype html",
        "<html",
        "<head",
        "<meta",
        "<title",
        "<body",
    ]
    .iter()
    .any(|prefix| trimmed.starts_with(prefix))
}

/// Decodes an HTML body respecting BOM, HTTP `Content-Type` charset, HTML `<meta charset>`,
/// UTF-8 (handling mid-codepoint 512 KiB truncation cleanly), and GB18030/GBK fallback.
fn decode_html(body: &[u8], content_type: Option<&str>, truncated: bool) -> String {
    let slice = if truncated {
        trim_incomplete_utf8_tail(body)
    } else {
        body
    };
    if Encoding::for_bom(slice).is_none()
        && !has_header_charset(content_type)
        && let Some(meta_enc) = html_meta_encoding(slice)
    {
        return meta_enc.decode(slice).0.into_owned();
    }
    charset::decode(slice, content_type)
}

/// Trims a trailing incomplete UTF-8 sequence created by a fixed-byte truncation boundary so
/// `charset::decode` does not misclassify truncated valid UTF-8 as GB18030.
fn trim_incomplete_utf8_tail(body: &[u8]) -> &[u8] {
    match std::str::from_utf8(body) {
        Ok(_) => body,
        Err(err) if err.error_len().is_none() => &body[..err.valid_up_to()],
        Err(_) => body,
    }
}

fn has_header_charset(content_type: Option<&str>) -> bool {
    content_type.is_some_and(|ct| {
        ct.split(';').skip(1).any(|param| {
            param.split_once('=').is_some_and(|(k, v)| {
                k.trim().eq_ignore_ascii_case("charset") && !v.trim().is_empty()
            })
        })
    })
}

/// Scans the leading 2 KiB for `<meta charset="...">` or `<meta http-equiv="content-type" content="...; charset=...">`.
fn html_meta_encoding(body: &[u8]) -> Option<&'static Encoding> {
    let head = &body[..body.len().min(2048)];
    let lower = String::from_utf8_lossy(head).to_ascii_lowercase();
    let mut rest = lower.as_str();
    while let Some(pos) = rest.find("charset") {
        let after = rest[pos + "charset".len()..].trim_start();
        if let Some(after_eq) = after.strip_prefix('=') {
            let trimmed = after_eq.trim_start();
            let raw_val = if let Some(q) =
                trimmed.bytes().next().filter(|&b| b == b'"' || b == b'\'')
            {
                let inner = &trimmed[1..];
                inner.split(q as char).next().unwrap_or("")
            } else {
                trimmed
                    .split(|c: char| c.is_whitespace() || matches!(c, ';' | '"' | '\'' | '>' | '/'))
                    .next()
                    .unwrap_or("")
            };
            if let Some(enc) = Encoding::for_label(raw_val.trim().as_bytes()) {
                return Some(enc);
            }
        }
        rest = &rest[pos + "charset".len()..];
    }
    None
}

/// Extracts `(title, image)` from HTML using `scraper`:
/// - Title priority: `og:title` -> `twitter:title` -> `<title>` (excluding `<svg><title>`).
/// - Image priority: `og:image` (`:secure_url`/`:url`) -> `twitter:image` (`:src`) -> `link[rel=image_src]`,
///   resolved against `base_url` and filtered to safe `http(s)` URLs.
fn extract_html_meta(
    html: &str,
    base_url: &Url,
    allow_loopback: bool,
) -> (Option<String>, Option<String>) {
    let doc = Html::parse_document(html);

    let mut og_title: Option<String> = None;
    let mut twitter_title: Option<String> = None;
    let mut doc_title: Option<String> = None;

    let mut og_image: Option<String> = None;
    let mut og_image_alt: Option<String> = None;
    let mut twitter_image: Option<String> = None;
    let mut link_image: Option<String> = None;

    for node in doc.tree.nodes() {
        let Some(el) = ElementRef::wrap(node) else {
            continue;
        };
        let tag = el.value().name();
        if tag.eq_ignore_ascii_case("meta") {
            let Some(content) = el.value().attr("content") else {
                continue;
            };
            let prop = el.value().attr("property").map(str::trim);
            let name = el.value().attr("name").map(str::trim);
            let key = prop.filter(|s| !s.is_empty()).or(name).unwrap_or("");
            if key.is_empty() {
                continue;
            }
            if key.eq_ignore_ascii_case("og:title") {
                if og_title.is_none() {
                    og_title = clean_title(content);
                }
            } else if key.eq_ignore_ascii_case("twitter:title") {
                if twitter_title.is_none() {
                    twitter_title = clean_title(content);
                }
            } else if key.eq_ignore_ascii_case("og:image") {
                if og_image.is_none() {
                    og_image = resolve_safe_image(base_url, content, allow_loopback);
                }
            } else if (key.eq_ignore_ascii_case("og:image:secure_url")
                || key.eq_ignore_ascii_case("og:image:url"))
                && og_image_alt.is_none()
            {
                og_image_alt = resolve_safe_image(base_url, content, allow_loopback);
            } else if (key.eq_ignore_ascii_case("twitter:image")
                || key.eq_ignore_ascii_case("twitter:image:src"))
                && twitter_image.is_none()
            {
                twitter_image = resolve_safe_image(base_url, content, allow_loopback);
            }
        } else if tag.eq_ignore_ascii_case("title") {
            if doc_title.is_none() && !inside_svg(el) {
                let raw: String = el.text().collect();
                doc_title = clean_title(&raw);
            }
        } else if tag.eq_ignore_ascii_case("link")
            && link_image.is_none()
            && el.value().attr("rel").is_some_and(|rel| {
                rel.split_whitespace()
                    .any(|tok| tok.eq_ignore_ascii_case("image_src"))
            })
            && let Some(href) = el.value().attr("href")
        {
            link_image = resolve_safe_image(base_url, href, allow_loopback);
        }
    }

    let title = og_title.or(twitter_title).or(doc_title);
    let image = og_image.or(og_image_alt).or(twitter_image).or(link_image);
    (title, image)
}

fn inside_svg(el: ElementRef<'_>) -> bool {
    el.ancestors().any(|a| {
        ElementRef::wrap(a).is_some_and(|parent| parent.value().name().eq_ignore_ascii_case("svg"))
    })
}

fn clean_title(raw: &str) -> Option<String> {
    let mut out = String::new();
    let mut pending_space = false;
    let mut count = 0usize;
    for ch in raw.chars() {
        if ch.is_whitespace() || ch.is_control() {
            pending_space = !out.is_empty();
            continue;
        }
        if pending_space {
            if count + 1 >= MAX_TITLE_CHARS {
                break;
            }
            out.push(' ');
            count += 1;
            pending_space = false;
        }
        if count >= MAX_TITLE_CHARS {
            break;
        }
        out.push(ch);
        count += 1;
    }
    (!out.is_empty()).then_some(out)
}

/// Resolves a relative or absolute image URL against `base_url` and validates that the result is
/// a safe `http://` or `https://` URL free of credentials and SSRF hosts.
fn resolve_safe_image(base_url: &Url, raw: &str, allow_loopback: bool) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let joined = base_url.join(trimmed).ok()?;
    let validated = validate_http_url(joined.as_str(), allow_loopback).ok()?;
    Some(validated.into())
}

#[cfg(test)]
mod tests {
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::{
            Arc, Mutex,
            atomic::{AtomicUsize, Ordering},
        },
    };

    use encoding_rs::GB18030;

    use super::*;
    use crate::infrastructure::{
        cli_net::CliFetcher,
        script::{FetchFuture, block_on},
    };

    struct MockFetcher {
        handler: Box<dyn Fn(Request) -> FetchFuture>,
    }

    impl MockFetcher {
        fn new(f: impl Fn(Request) -> FetchFuture + 'static) -> Rc<Self> {
            Rc::new(Self {
                handler: Box::new(f),
            })
        }
    }

    impl Fetcher for MockFetcher {
        fn send(&self, request: Request) -> FetchFuture {
            (self.handler)(request)
        }
    }

    fn loopback_client() -> WebMetaClient {
        let fetcher = Rc::new(CliFetcher::new(HashMap::new(), false, None));
        WebMetaClient::for_test(fetcher, true)
    }

    /// Spawns a minimal single-pass HTTP/1.1 loopback test server handling `max_requests` requests.
    fn spawn_server(
        max_requests: usize,
        handler: impl Fn(&str, &str, &str) -> (u16, Vec<(&'static str, String)>, Vec<u8>)
        + Send
        + 'static,
    ) -> (std::net::SocketAddr, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            for _ in 0..max_requests {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let mut parts = first_line.split_whitespace();
                let method = parts.next().unwrap_or("GET");
                let path = parts.next().unwrap_or("/");
                let (status, headers, body) = handler(method, path, &req);
                let reason = match status {
                    200 => "OK",
                    206 => "Partial Content",
                    302 => "Found",
                    404 => "Not Found",
                    405 => "Method Not Allowed",
                    _ => "Status",
                };
                let mut resp = format!("HTTP/1.1 {status} {reason}\r\n");
                let mut has_len = false;
                for (k, v) in headers {
                    if k.eq_ignore_ascii_case("content-length") {
                        has_len = true;
                    }
                    resp.push_str(&format!("{k}: {v}\r\n"));
                }
                if !has_len {
                    resp.push_str(&format!("Content-Length: {}\r\n", body.len()));
                }
                resp.push_str("Connection: close\r\n\r\n");
                let _ = stream.write_all(resp.as_bytes());
                if method != "HEAD" {
                    let _ = stream.write_all(&body);
                }
            }
        });
        (addr, handle)
    }

    #[test]
    fn extracts_utf8_og_meta_and_resolves_relative_image_after_redirect() {
        let (addr, server) = spawn_server(3, |method, path, _| match (method, path) {
            ("HEAD", "/go") => (
                302,
                vec![("Location", "/watch/show/index.html".to_owned())],
                Vec::new(),
            ),
            ("HEAD", "/watch/show/index.html") => (
                200,
                vec![("Content-Type", "text/html; charset=utf-8".to_owned())],
                Vec::new(),
            ),
            ("GET", "/watch/show/index.html") => (
                200,
                vec![("Content-Type", "text/html; charset=utf-8".to_owned())],
                br#"<!doctype html><html><head>
                    <title>Fallback Title</title>
                    <meta property="og:title" content="  Interstellar &amp; Beyond  ">
                    <meta property="og:image" content="../covers/poster.jpg?w=640">
                </head><body></body></html>"#
                    .to_vec(),
            ),
            _ => (404, vec![], Vec::new()),
        });

        let client = loopback_client();
        let start = format!("http://{addr}/go");
        let meta = block_on(client.fetch_page_meta(&start, &CancelToken::default())).unwrap();
        assert_eq!(
            meta,
            PageMeta {
                url: start,
                final_url: format!("http://{addr}/watch/show/index.html"),
                is_html: true,
                content_type: Some("text/html".to_owned()),
                title: Some("Interstellar & Beyond".to_owned()),
                image: Some(format!("http://{addr}/watch/covers/poster.jpg?w=640")),
            }
        );
        server.join().unwrap();
    }

    #[test]
    fn decodes_gbk_html_with_and_without_header_charset() {
        let gbk_html = GB18030
            .encode(
                r#"<html><head><meta charset="gbk"><meta property="og:title" content="凡人修仙传"><meta property="og:image" content="/img/fanren.jpg"></head></html>"#,
            )
            .0
            .into_owned();
        let gbk_no_header = GB18030
            .encode(r#"<html><head><title>庆余年 第二季</title><link rel="image_src" href="cover.png"></head></html>"#)
            .0
            .into_owned();

        let (addr, server) = spawn_server(4, move |method, path, _| match (method, path) {
            ("HEAD", "/gbk-header") => (
                200,
                vec![("Content-Type", "text/html; charset=GBK".to_owned())],
                Vec::new(),
            ),
            ("GET", "/gbk-header") => (
                200,
                vec![("Content-Type", "text/html; charset=GBK".to_owned())],
                gbk_html.clone(),
            ),
            ("HEAD", "/gbk-meta/page") => (
                200,
                vec![("Content-Type", "text/html".to_owned())],
                Vec::new(),
            ),
            ("GET", "/gbk-meta/page") => (
                200,
                vec![("Content-Type", "text/html".to_owned())],
                gbk_no_header.clone(),
            ),
            _ => (404, vec![], Vec::new()),
        });

        let client = loopback_client();
        let m1 = block_on(client.fetch_page_meta(
            &format!("http://{addr}/gbk-header"),
            &CancelToken::default(),
        ))
        .unwrap();
        assert!(m1.is_html);
        assert_eq!(m1.title.as_deref(), Some("凡人修仙传"));
        assert_eq!(
            m1.image.as_deref(),
            Some(format!("http://{addr}/img/fanren.jpg").as_str())
        );

        let m2 = block_on(client.fetch_page_meta(
            &format!("http://{addr}/gbk-meta/page"),
            &CancelToken::default(),
        ))
        .unwrap();
        assert!(m2.is_html);
        assert_eq!(m2.title.as_deref(), Some("庆余年 第二季"));
        assert_eq!(
            m2.image.as_deref(),
            Some(format!("http://{addr}/gbk-meta/cover.png").as_str())
        );
        server.join().unwrap();
    }

    #[test]
    fn video_audio_and_playlist_content_types_short_circuit_immediately() {
        let methods = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
        let methods_ref = methods.clone();

        let (addr, server) = spawn_server(7, move |method, path, _| {
            methods_ref
                .lock()
                .unwrap()
                .push((method.to_owned(), path.to_owned()));
            match (method, path) {
                ("HEAD", "/movie.mp4") => (
                    200,
                    vec![
                        ("Content-Type", "video/mp4".to_owned()),
                        ("Content-Length", "4294967296".to_owned()),
                    ],
                    Vec::new(),
                ),
                ("HEAD", "/song.mp3") => (
                    200,
                    vec![("Content-Type", "audio/mpeg".to_owned())],
                    Vec::new(),
                ),
                ("HEAD", "/live.m3u8") => (
                    200,
                    vec![(
                        "Content-Type",
                        "application/vnd.apple.mpegurl; charset=utf-8".to_owned(),
                    )],
                    Vec::new(),
                ),
                ("HEAD", "/manifest.mpd") => (
                    200,
                    vec![("Content-Type", "application/dash+xml".to_owned())],
                    Vec::new(),
                ),
                ("HEAD", "/blob.bin") => (
                    200,
                    vec![("Content-Type", "application/octet-stream".to_owned())],
                    Vec::new(),
                ),
                // Server rejects HEAD with 405: GET fallback still short-circuits on Content-Type.
                ("HEAD", "/no-head.mp4") => (405, vec![], Vec::new()),
                ("GET", "/no-head.mp4") => (
                    200,
                    vec![("Content-Type", "video/x-matroska".to_owned())],
                    b"not-html-binary".to_vec(),
                ),
                _ => (404, vec![], Vec::new()),
            }
        });

        let client = loopback_client();
        for (path, expected_ct) in [
            ("/movie.mp4", "video/mp4"),
            ("/song.mp3", "audio/mpeg"),
            ("/live.m3u8", "application/vnd.apple.mpegurl"),
            ("/manifest.mpd", "application/dash+xml"),
            ("/blob.bin", "application/octet-stream"),
            ("/no-head.mp4", "video/x-matroska"),
        ] {
            let url = format!("http://{addr}{path}");
            let meta = block_on(client.fetch_page_meta(&url, &CancelToken::default())).unwrap();
            assert_eq!(
                meta,
                PageMeta {
                    url: url.clone(),
                    final_url: url,
                    is_html: false,
                    content_type: Some(expected_ct.to_owned()),
                    title: None,
                    image: None,
                }
            );
        }
        server.join().unwrap();

        // Confirm HEAD short-circuited all 5 HEAD-capable media URLs with zero GET requests.
        let recorded = methods.lock().unwrap();
        assert_eq!(
            *recorded,
            vec![
                ("HEAD".to_owned(), "/movie.mp4".to_owned()),
                ("HEAD".to_owned(), "/song.mp3".to_owned()),
                ("HEAD".to_owned(), "/live.m3u8".to_owned()),
                ("HEAD".to_owned(), "/manifest.mpd".to_owned()),
                ("HEAD".to_owned(), "/blob.bin".to_owned()),
                ("HEAD".to_owned(), "/no-head.mp4".to_owned()),
                ("GET".to_owned(), "/no-head.mp4".to_owned()),
            ]
        );
    }

    #[test]
    fn enforces_512_kib_body_cap_and_preserves_truncated_utf8() {
        let mut huge = String::from(
            r#"<!doctype html><html><head><meta property="og:title" content="中文标题测试"></head><body>"#,
        );
        // Repeat 3-byte UTF-8 CJK characters across the 512 KiB boundary so truncation lands mid-codepoint.
        while huge.len() < MAX_BODY_BYTES + 1024 {
            huge.push('影');
        }
        huge.push_str(r#"<meta property="og:image" content="https://example.com/after-cap.jpg"></body></html>"#);
        let huge_bytes = huge.into_bytes();
        let range_seen = Arc::new(AtomicUsize::new(0));
        let range_ref = range_seen.clone();

        let (addr, server) = spawn_server(2, move |method, path, req| match (method, path) {
            ("HEAD", "/huge") => (
                200,
                vec![
                    ("Content-Type", "text/html".to_owned()),
                    ("Content-Length", huge_bytes.len().to_string()),
                ],
                Vec::new(),
            ),
            ("GET", "/huge") => {
                if req.to_ascii_lowercase().contains("range: bytes=0-524287") {
                    range_ref.fetch_add(1, Ordering::SeqCst);
                }
                (
                    200,
                    vec![("Content-Type", "text/html".to_owned())],
                    huge_bytes.clone(),
                )
            }
            _ => (404, vec![], Vec::new()),
        });

        let client = loopback_client();
        let meta = block_on(
            client.fetch_page_meta(&format!("http://{addr}/huge"), &CancelToken::default()),
        )
        .unwrap();
        assert!(meta.is_html);
        assert_eq!(meta.title.as_deref(), Some("中文标题测试"));
        // Tag placed past the 512 KiB boundary was never parsed.
        assert_eq!(meta.image, None);
        assert_eq!(range_seen.load(Ordering::SeqCst), 1);
        server.join().unwrap();
    }

    #[test]
    fn falls_back_across_title_and_image_tags_and_drops_unsafe_images() {
        let html = r#"<html><head>
            <meta name="twitter:title" content="  Twitter Card Title  ">
            <meta property="og:image" content="javascript:alert(1)">
            <meta name="twitter:image" content="data:image/svg+xml,<svg/>">
            <link rel="alternate image_src" href="/assets/fallback.webp">
        </head><body><svg><title>Ignored Icon</title></svg></body></html>"#;
        let base = Url::parse("https://video.example/watch/1").unwrap();
        let (title, image) = extract_html_meta(html, &base, false);
        assert_eq!(title.as_deref(), Some("Twitter Card Title"));
        assert_eq!(
            image.as_deref(),
            Some("https://video.example/assets/fallback.webp")
        );

        // Falls back to HTML <title> while skipping <svg><title> and blocking SSRF og:image.
        let html2 = r#"<html><head>
            <meta property="og:image" content="http://169.254.169.254/latest/meta-data/">
            <meta name="twitter:image" content="https://user:pass@cdn.example/secret.jpg">
        </head><body><svg><title>SVG Title</title></svg><title>Real Page Title</title></body></html>"#;
        let (title2, image2) = extract_html_meta(html2, &base, false);
        assert_eq!(title2.as_deref(), Some("Real Page Title"));
        assert_eq!(image2, None);
    }

    #[test]
    fn rejects_ssrf_hosts_unsafe_schemes_userinfo_and_unsafe_redirects() {
        let unused = MockFetcher::new(|_| panic!("fetcher must not run for blocked initial URLs"));
        let prod = WebMetaClient::new(unused);

        assert_eq!(
            block_on(prod.fetch_page_meta("   ", &CancelToken::default())).unwrap_err(),
            WebMetaError::Url(UrlError::Empty)
        );
        for bad_scheme in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<title>x</title>",
            "ftp://example.com/page.html",
            "stremio://example.com/manifest.json",
            "magnet:?xt=urn:btih:abc",
        ] {
            assert_eq!(
                block_on(prod.fetch_page_meta(bad_scheme, &CancelToken::default())).unwrap_err(),
                WebMetaError::Url(UrlError::Scheme),
                "{bad_scheme}"
            );
        }
        assert_eq!(
            block_on(prod.fetch_page_meta(
                "https://user:pass@example.com/watch",
                &CancelToken::default()
            ))
            .unwrap_err(),
            WebMetaError::Url(UrlError::Userinfo)
        );

        for blocked in [
            "http://127.0.0.1/watch",
            "http://localhost:8080/watch",
            "http://sub.localhost/watch",
            "http://[::1]/watch",
            "http://[::ffff:127.0.0.1]/watch",
            "http://0.0.0.0/watch",
            "http://169.254.169.254/latest/meta-data/",
            "http://[::ffff:169.254.169.254]/watch",
            "http://100.100.100.200/watch",
            "http://10.0.0.1/watch",
            "http://172.16.0.5/watch",
            "http://192.168.1.10/watch",
            "http://[fe80::1]/watch",
            "http://[fc00::1]/watch",
            "http://metadata.google.internal/watch",
            "http://nas.local/watch",
        ] {
            assert!(
                matches!(
                    block_on(prod.fetch_page_meta(blocked, &CancelToken::default())),
                    Err(WebMetaError::Url(UrlError::BlockedHost(_)))
                ),
                "expected BlockedHost for {blocked}"
            );
        }

        // Redirect hop to cloud metadata / private IP is blocked immediately on loopback test server.
        let (addr, server) = spawn_server(1, |_, _, _| {
            (
                302,
                vec![(
                    "Location",
                    "http://169.254.169.254/latest/meta-data/".to_owned(),
                )],
                Vec::new(),
            )
        });
        let ssrf_err = block_on(
            loopback_client()
                .fetch_page_meta(&format!("http://{addr}/bounce"), &CancelToken::default()),
        )
        .unwrap_err();
        assert!(matches!(
            ssrf_err,
            WebMetaError::Url(UrlError::BlockedHost(_))
        ));
        server.join().unwrap();

        // Exceeding MAX_REDIRECTS (5) fails with TooManyRedirects.
        let loop_fetcher = MockFetcher::new(|req| {
            let next = req.url.clone();
            Box::pin(async move {
                Ok(Reply {
                    status: 302,
                    headers: vec![("location".to_owned(), next)],
                    body: Vec::new(),
                })
            })
        });
        let loop_client = WebMetaClient::new(loop_fetcher);
        let loop_err = block_on(
            loop_client.fetch_page_meta("https://example.com/loop", &CancelToken::default()),
        )
        .unwrap_err();
        assert!(matches!(loop_err, WebMetaError::TooManyRedirects(_)));
    }

    #[test]
    fn honors_cancellation_and_exports_resolvers_module_signature() {
        let hanging = MockFetcher::new(|_| Box::pin(std::future::pending()));
        let client = WebMetaClient::new(hanging);
        let tok = CancelToken::default();
        let trigger = tok.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(25));
            trigger.cancel();
        });
        assert_eq!(
            block_on(client.fetch_page_meta("https://example.com/slow", &tok)).unwrap_err(),
            WebMetaError::Cancelled
        );

        // String cancel registry handles running & early cancellations.
        let running = register_cancel(Some("meta-1".to_owned()));
        assert!(!running.token.is_cancelled());
        cancel("meta-1");
        assert!(running.token.is_cancelled());
        drop(running);
        cancel("meta-early");
        let early = register_cancel(Some("meta-early".to_owned()));
        assert!(early.token.is_cancelled());
        drop(early);

        // Verify Resolvers native module registry exports fetchPageMeta(url, cancel?) and cancel(token).
        let reg = crate::registry();
        let resolvers = reg
            .module_specs()
            .into_iter()
            .find(|m| m.name == "Resolvers")
            .expect("Resolvers module must be registered");
        let fetch_fn = resolvers
            .functions
            .iter()
            .find(|f| f.name == "fetchPageMeta")
            .expect("missing Resolvers.fetchPageMeta");
        assert!(fetch_fn.promises());
        assert_eq!(fetch_fn.params.len(), 2);
        assert_eq!(fetch_fn.params[0].0, "url");
        assert!(!fetch_fn.params[0].2);
        assert_eq!(fetch_fn.params[1].0, "cancel");
        assert!(fetch_fn.params[1].2);

        let cancel_fn = resolvers
            .functions
            .iter()
            .find(|f| f.name == "cancel")
            .expect("missing Resolvers.cancel");
        assert!(!cancel_fn.promises());
    }
}
