//! Global `http`: the only way a plugin accesses HTTP/HTTPS.
//!
//! - `http.get(url, headers?, options?)` -> decoded response text; non-2xx throws `HostError`
//!   with `code: "HTTP"` and `status`. Text bodies are charset-decoded via [`charset`] (BOM ->
//!   `Content-Type` charset -> XML encoding -> UTF-8 -> GB18030) for legacy GBK resource sites.
//! - `http.request({ method?, url, headers?, body?, redirect?, responseType?, cache? })` ->
//!   `{ status, url, headers, setCookie, body }` without throwing on status codes; supports
//!   `redirect: "manual"` and `responseType: "base64"`. Both support `cache: seconds` ([`http_cache`]).
//!
//! Security model:
//! - Only `http` / `https` URLs targeting manifest-declared hosts (or subdomains / `*`) are allowed.
//! - Redirects are followed hop-by-hop here so every hop is re-checked against `@hosts` (preventing
//!   an open redirect on a declared host from reaching arbitrary hosts).
//! - Per Fetch, `POST` + 301/302 and any method + 303 rewrite to `GET` without a body; 307/308
//!   resend as-is.
//! - Cross-origin hops strip [`CREDENTIAL_HEADERS`] (Fetch strips `Authorization`; curl also strips
//!   `Cookie`), preventing cloud-drive tokens from leaking to a CDN or third-party redirect target.

use std::{collections::HashMap, future::Future, pin::Pin, sync::Arc, time::Duration};

use base64::Engine;
use rquickjs::{
    Array, Coerced, Ctx, Function, Object, Value as JsValue,
    function::{Async, Opt},
};
use url::Url;

use super::{
    coded_error, host,
    http_cache::{self, CachedResponse, Hit, Turn},
    js_error, opt_f64, opt_str, plain_object, stop_error,
    ttl_cache::ttl_of,
};
use crate::i18n::tr;
use crate::infrastructure::{
    charset,
    http::{HttpError, Reply, Request},
};

pub type FetchFuture = Pin<Box<dyn Future<Output = Result<Reply, HttpError>>>>;

/// Maximum redirects followed for one request.
const MAX_REDIRECTS: usize = 5;
/// Lowercase header names stripped on cross-origin redirects so credentials stay on the target origin.
const CREDENTIAL_HEADERS: &[&str] = &["authorization", "cookie", "proxy-authorization"];

/// Transport backend for plugin HTTP requests (redirects are NOT followed automatically).
pub trait Fetcher {
    fn send(&self, request: Request) -> FetchFuture;
}

pub(super) fn install<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<()> {
    let http = Object::new(ctx.clone())?;
    http.set("get", Function::new(ctx.clone(), Async(get))?)?;
    http.set("request", Function::new(ctx.clone(), Async(request))?)?;
    ctx.globals().set("http", http)
}

async fn get<'js>(
    ctx: Ctx<'js>,
    url: Coerced<String>,
    headers: Opt<JsValue<'js>>,
    options: Opt<JsValue<'js>>,
) -> rquickjs::Result<rquickjs::String<'js>> {
    let headers = headers
        .0
        .and_then(plain_object)
        .map(js_string_pairs)
        .unwrap_or_default();
    let ttl = options
        .0
        .and_then(plain_object)
        .and_then(|o| opt_f64(&o, "cache"))
        .and_then(ttl_of);
    let hit = cached(&ctx, Request::get(url.0, headers), true, ttl).await?;
    let status = hit.reply.status;
    if !(200..300).contains(&status) {
        return Err(coded_error(
            &ctx,
            &tr!("host.http_status", status = status),
            "HTTP",
            Some(status),
        ));
    }
    text_to_js(&ctx, hit)
}

/// Decodes the response body into a QuickJS string; unshared responses move their buffer directly,
/// while cached responses pass their lazily decoded `Arc<str>` straight to QuickJS without an extra copy.
fn text_to_js<'js>(ctx: &Ctx<'js>, hit: Hit) -> rquickjs::Result<rquickjs::String<'js>> {
    match Arc::try_unwrap(hit) {
        Ok(resp) => {
            let ct = resp.reply.header("content-type").map(str::to_owned);
            let decoded = charset::decode_owned(resp.reply.body, ct.as_deref());
            rquickjs::String::from_str(ctx.clone(), &decoded)
        }
        Err(shared) => rquickjs::String::from_str(ctx.clone(), shared.text()),
    }
}

async fn request<'js>(ctx: Ctx<'js>, options: JsValue<'js>) -> rquickjs::Result<JsValue<'js>> {
    let Some(options) = plain_object(options) else {
        return Err(js_error(&ctx, tr!("host.request_usage")));
    };
    let url = opt_str(&options, "url").ok_or_else(|| js_error(&ctx, tr!("host.request_url")))?;
    let method = opt_str(&options, "method")
        .unwrap_or_else(|| "GET".to_owned())
        .to_ascii_uppercase();
    if method.is_empty() || !method.bytes().all(|b| b.is_ascii_alphabetic()) {
        return Err(js_error(&ctx, tr!("host.method", method = method)));
    }
    let headers = options
        .get::<_, JsValue>("headers")
        .ok()
        .and_then(plain_object)
        .map(js_string_pairs)
        .unwrap_or_default();
    let req = Request {
        method,
        url,
        headers,
        body: opt_str(&options, "body").map(String::into_bytes),
    };
    let follow = opt_str(&options, "redirect").as_deref() != Some("manual");
    let base64 = opt_str(&options, "responseType").as_deref() == Some("base64");
    let ttl = opt_f64(&options, "cache").and_then(ttl_of);
    let hit = cached(&ctx, req, follow, ttl).await?;

    let js_headers = Object::new(ctx.clone())?;
    let js_cookies = Array::new(ctx.clone())?;
    let mut merged: HashMap<&str, String> = HashMap::new();
    let mut order: Vec<&str> = Vec::with_capacity(hit.reply.headers.len());
    let mut cookie_idx = 0usize;
    for (name, value) in &hit.reply.headers {
        if name == "set-cookie" {
            js_cookies.set(cookie_idx, value.as_str())?;
            cookie_idx += 1;
        } else if let Some(prev) = merged.get_mut(name.as_str()) {
            prev.push_str(", ");
            prev.push_str(value);
        } else {
            order.push(name.as_str());
            merged.insert(name.as_str(), value.clone());
        }
    }
    for name in order {
        js_headers.set(name, merged.remove(name).unwrap())?;
    }

    let out = Object::new(ctx.clone())?;
    out.set("status", hit.reply.status)?;
    out.set("url", hit.url.clone())?;
    out.set("headers", js_headers)?;
    out.set("setCookie", js_cookies)?;
    if base64 {
        let encoded = base64::engine::general_purpose::STANDARD.encode(&hit.reply.body);
        out.set("body", encoded)?;
    } else {
        out.set("body", text_to_js(&ctx, hit)?)?;
    }
    Ok(out.into_value())
}

/// Sends a request with optional response caching and single-flight deduplication (`http_cache::join`).
async fn cached(
    ctx: &Ctx<'_>,
    request: Request,
    follow: bool,
    ttl: Option<Duration>,
) -> rquickjs::Result<Hit> {
    let Some(ttl) = ttl else {
        let (reply, url) = exchange(ctx, request, follow).await?;
        return Ok(Arc::new(CachedResponse::new(reply, url)));
    };
    let host = host(ctx)?;
    let cache = &host.services.http_cache;
    let key = http_cache::Key::new(&host.plugin, &request, follow);
    loop {
        if let Some(hit) = cache.get(&key) {
            return Ok(hit);
        }
        match cache.join(&key) {
            Turn::Leader(leader) => {
                // Re-check in case the previous leader finished right before we became leader.
                if let Some(hit) = cache.get(&key) {
                    return Ok(hit);
                }
                // On error/cancellation `leader` drops without `finish`, waking waiters to retry.
                let (reply, url) = exchange(ctx, request, follow).await?;
                let hit = Arc::new(CachedResponse::new(reply, url));
                leader.finish(&hit, ttl);
                return Ok(hit);
            }
            Turn::Follower(waiting) => match host.guarded(waiting).await {
                Ok(Ok(hit)) => return Ok(hit),
                // Leader failed or was cancelled: loop and try again.
                Ok(Err(_)) => continue,
                Err(stop) => return Err(stop_error(ctx, stop)),
            },
        }
    }
}

/// Checks `@hosts` on the initial URL and every redirect hop, stripping credentials cross-origin.
async fn exchange(
    ctx: &Ctx<'_>,
    mut request: Request,
    follow: bool,
) -> rquickjs::Result<(Reply, String)> {
    let host = host(ctx)?;
    let check = |url: &str| {
        allowed_url(url, &host.allowed_hosts)
            .ok_or_else(|| js_error(ctx, tr!("host.not_allowed", url = url)))
    };
    request.url = check(&request.url)?;
    for _ in 0..=MAX_REDIRECTS {
        let reply = host
            .guarded(host.services.fetcher.send(request.clone()))
            .await
            .map_err(|stop| stop_error(ctx, stop))?
            .map_err(|e| coded_error(ctx, &e.to_string(), e.code(), None))?;
        let Some(location) = reply
            .header("location")
            .filter(|_| follow && matches!(reply.status, 301 | 302 | 303 | 307 | 308))
        else {
            return Ok((reply, request.url));
        };
        let invalid = || js_error(ctx, tr!("host.bad_redirect", location = location));
        let current = Url::parse(&request.url).map_err(|_| invalid())?;
        let next = current.join(location).map_err(|_| invalid())?;
        let see_other =
            reply.status == 303 || (matches!(reply.status, 301 | 302) && request.method == "POST");
        if see_other && request.method != "HEAD" {
            request.method = "GET".to_owned();
            request.body = None;
        }
        // Drop credential headers when crossing scheme/host/port so tokens never leak to CDNs.
        if current.origin() != next.origin() {
            request.headers.retain(|(name, _)| {
                !CREDENTIAL_HEADERS
                    .iter()
                    .any(|c| name.eq_ignore_ascii_case(c))
            });
        }
        // Re-validate every redirect hop against `@hosts` to block open-redirect escapes.
        request.url = check(next.as_str())?;
    }
    Err(js_error(
        ctx,
        tr!("host.too_many_redirects", url = request.url),
    ))
}

fn js_string_pairs<'js>(obj: Object<'js>) -> Vec<(String, String)> {
    obj.props::<rquickjs::String<'js>, JsValue<'js>>()
        .filter_map(|prop| {
            let (k, v) = prop.ok()?;
            let (kc, vc) = (k.to_cstring().ok()?, v.into_string()?.to_cstring().ok()?);
            Some((kc.as_str().to_owned(), vc.as_str().to_owned()))
        })
        .collect()
}

/// Validates that `url` is `http(s)` and matches `allowed_hosts`, returning the normalized URL.
///
/// Parsed with the WHATWG URL standard (matching browsers and the network stack): hand-splitting
/// could mistake `https://evil.com\@m.douban.com/` for `m.douban.com` while the transport connects
/// to `evil.com`. Returning the serialized parsed URL ensures check and request never disagree.
pub fn allowed_url(url: &str, allowed_hosts: &[String]) -> Option<String> {
    let parsed = Url::parse(url.trim()).ok()?;
    // `Url::parse` already lowercased and punycode-normalized the host.
    (matches!(parsed.scheme(), "http" | "https")
        && parsed
            .host_str()
            .is_some_and(|h| host_allowed(h, allowed_hosts)))
    .then(|| parsed.into())
}

/// Checks whether a lowercase host matches any pattern (`*`, `*.example.com`, or exact/subdomain).
/// Shared by `http` and `smb`; a trailing FQDN dot means the same host.
pub(super) fn host_allowed(host: &str, allowed_hosts: &[String]) -> bool {
    let host = host.trim_end_matches('.');
    allowed_hosts.iter().any(|allowed| {
        if allowed.trim() == "*" {
            return true;
        }
        let allowed = allowed.trim().trim_start_matches("*.").to_ascii_lowercase();
        !allowed.is_empty()
            && (host == allowed
                || host
                    .strip_suffix(allowed.as_str())
                    .is_some_and(|prefix| prefix.ends_with('.')))
    })
}
