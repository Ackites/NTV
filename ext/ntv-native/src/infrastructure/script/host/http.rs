//! The global `http`: the only way a plugin goes online.
//!
//! - `http.get(url, headers?, options?)` → the response text; a non-2xx throws an error with `code` "HTTP" and the `status`, its message in the app's language.
//! - Either may write `cache: seconds` (for `http.get` in the third argument): within that window the same request uses the cached response directly ([`super::http_cache`]).
//! - A text body is decoded by encoding ([`charset::decode`]: BOM, the `Content-Type` charset and the XML declaration, and without any of them invalid UTF-8 means GB18030),
//!   so old GBK resource sites and web pages come out as correct text too.
//! - `http.request({ method?, url, headers?, body?, redirect?, responseType? })` →
//!   `{ status, url, headers, setCookie, body }`: any method (PROPFIND, POST and so on) without throwing on a status code;
//!   with `redirect: "manual"` redirects are not followed (the 3xx is handed back as it is and `headers.location` is the target);
//!   with `responseType: "base64"` the body is Base64 (binary content).
//!
//! Only the hosts a plugin declares can be reached (subdomains included, `*` for any host) and only http / https is allowed. Redirects are followed here hop by hop
//! with the host checked again on every hop (otherwise one open redirect on a declared host could take the request to any host);
//! per the Fetch standard a POST answered with 301/302 or any request answered with 303 becomes a GET without a body and 307/308 are resent as they are; on a hop to another origin (a different scheme, host or port)
//! the credential headers are dropped ([`CREDENTIAL_HEADERS`]: the Fetch standard drops `Authorization` and curl drops `Cookie` as well),
//! so a cloud drive's token never follows a redirect to a CDN or another site.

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
    js_error, stop_error,
    ttl_cache::ttl_of,
};
use crate::i18n::tr;
use crate::infrastructure::{
    charset,
    http::{HttpError, Reply, Request},
};

/// The result of one request: the response (without following redirects) or why it failed.
pub type FetchFuture = Pin<Box<dyn Future<Output = Result<Reply, HttpError>>>>;

/// The maximum number of redirects one request follows.
const MAX_REDIRECTS: usize = 5;

/// The headers dropped when hopping to another origin (lowercase): credentials only valid for the site the plugin originally requested.
const CREDENTIAL_HEADERS: &[&str] = &["authorization", "cookie", "proxy-authorization"];

/// The side that really sends requests: nsh's `fetch` in the app and fake data in tests.
pub trait Fetcher {
    /// Sends `request`; redirects are **not** followed automatically.
    fn send(&self, request: Request) -> FetchFuture;
}

pub(super) fn install<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<()> {
    let http = Object::new(ctx.clone())?;
    http.set("get", Function::new(ctx.clone(), Async(get))?)?;
    http.set("request", Function::new(ctx.clone(), Async(request))?)?;
    ctx.globals().set("http", http)
}

/// `http.get(url, headers?, options?)`; `options.cache` is the cache window in seconds.
async fn get<'js>(
    ctx: Ctx<'js>,
    url: Coerced<String>,
    headers: Opt<JsValue<'js>>,
    options: Opt<JsValue<'js>>,
) -> rquickjs::Result<rquickjs::String<'js>> {
    let headers = headers
        .0
        .and_then(JsValue::into_object)
        .filter(|o| !o.is_array())
        .map(js_string_pairs)
        .unwrap_or_default();
    let ttl = options
        .0
        .and_then(JsValue::into_object)
        .filter(|o| !o.is_array())
        .and_then(|o| js_opt_f64(&o, "cache"))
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
/// while cached responses pass the lazily decoded `Arc<str>` straight to QuickJS without an extra Rust `String` copy.
fn text_to_js<'js>(ctx: &Ctx<'js>, hit: Hit) -> rquickjs::Result<rquickjs::String<'js>> {
    match Arc::try_unwrap(hit) {
        Ok(resp) => {
            let content_type = resp.reply.header("content-type").map(str::to_owned);
            let decoded = charset::decode_owned(resp.reply.body, content_type.as_deref());
            rquickjs::String::from_str(ctx.clone(), &decoded)
        }
        Err(shared) => rquickjs::String::from_str(ctx.clone(), shared.text()),
    }
}

/// `http.request(options)`.
async fn request<'js>(ctx: Ctx<'js>, options: JsValue<'js>) -> rquickjs::Result<JsValue<'js>> {
    let usage = tr!("host.request_usage");
    let Some(options) = options.into_object().filter(|o| !o.is_array()) else {
        return Err(js_error(&ctx, usage));
    };
    let url = js_opt_str(&options, "url").ok_or_else(|| js_error(&ctx, tr!("host.request_url")))?;
    let method = js_opt_str(&options, "method")
        .unwrap_or_else(|| "GET".to_owned())
        .to_ascii_uppercase();
    if method.is_empty() || !method.chars().all(|c| c.is_ascii_alphabetic()) {
        return Err(js_error(&ctx, tr!("host.method", method = method)));
    }
    let headers = options
        .get::<_, JsValue>("headers")
        .ok()
        .and_then(JsValue::into_object)
        .filter(|o| !o.is_array())
        .map(js_string_pairs)
        .unwrap_or_default();
    let request = Request {
        method,
        url,
        headers,
        body: js_opt_str(&options, "body").map(String::into_bytes),
    };
    let follow = js_opt_str(&options, "redirect").as_deref() != Some("manual");
    let base64 = js_opt_str(&options, "responseType").as_deref() == Some("base64");
    let ttl = js_opt_f64(&options, "cache").and_then(ttl_of);
    let hit = cached(&ctx, request, follow, ttl).await?;
    let status = hit.reply.status;
    let final_url = hit.url.clone();

    let js_headers = Object::new(ctx.clone())?;
    let js_cookies = Array::new(ctx.clone())?;
    let mut cookie_idx = 0usize;
    // Track merged multi-value headers without allocating when names are unique (common case).
    let mut merged: HashMap<&str, String> = HashMap::new();
    let mut seen_names: Vec<&str> = Vec::with_capacity(hit.reply.headers.len());
    for (name, value) in &hit.reply.headers {
        if name == "set-cookie" {
            js_cookies.set(cookie_idx, value.as_str())?;
            cookie_idx += 1;
            continue;
        }
        if let Some(prev) = merged.get_mut(name.as_str()) {
            prev.push_str(", ");
            prev.push_str(value);
        } else {
            seen_names.push(name.as_str());
            merged.insert(name.as_str(), value.clone());
        }
    }
    for name in seen_names {
        if let Some(val) = merged.remove(name) {
            js_headers.set(name, val)?;
        }
    }

    let out = Object::new(ctx.clone())?;
    out.set("status", status)?;
    out.set("url", final_url)?;
    out.set("headers", js_headers)?;
    out.set("setCookie", js_cookies)?;
    if base64 {
        let encoded = base64::engine::general_purpose::STANDARD.encode(&hit.reply.body);
        out.set("body", encoded)?;
    } else {
        match Arc::try_unwrap(hit) {
            Ok(resp) => {
                let content_type = resp.reply.header("content-type").map(str::to_owned);
                let decoded = charset::decode_owned(resp.reply.body, content_type.as_deref());
                out.set("body", decoded)?;
            }
            Err(shared) => {
                // Pass cached decoded `&str` straight to QuickJS without an extra Rust String copy.
                out.set("body", shared.text())?;
            }
        }
    }
    Ok(out.into_value())
}

/// Sends a request, checking the cache first when `ttl` is set and storing the result on success (the key holds the plugin id, so plugins cannot see each other's);
/// an identical request already in flight is waited for instead of sent again ([`http_cache::join`]).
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
                // The previous leader finished right in between: the cache already has it
                if let Some(hit) = cache.get(&key) {
                    return Ok(hit);
                }
                // On failure or interruption the leader is dropped and the waiters each start over
                let (reply, url) = exchange(ctx, request, follow).await?;
                let hit = Arc::new(CachedResponse::new(reply, url));
                leader.finish(&hit, ttl);
                return Ok(hit);
            }
            Turn::Follower(waiting) => match host.guarded(waiting).await {
                Ok(Ok(hit)) => return Ok(hit),
                // The leader gave up: start over
                Ok(Err(_)) => continue,
                Err(stop) => return Err(stop_error(ctx, stop)),
            },
        }
    }
}

/// Sends a request: checks the host and follows redirects hop by hop as needed, returning the last hop's response and its URL.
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
            .map_err(|stop| super::stop_error(ctx, stop))?
            .map_err(|e| coded_error(ctx, &e.to_string(), e.code(), None))?;
        let location = reply
            .header("location")
            .filter(|_| follow && is_redirect(reply.status));
        let Some(location) = location else {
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
        if current.origin() != next.origin() {
            request.headers.retain(|(name, _)| {
                !CREDENTIAL_HEADERS
                    .iter()
                    .any(|c| name.eq_ignore_ascii_case(c))
            });
        }
        request.url = check(next.as_str())?;
    }
    Err(js_error(
        ctx,
        tr!("host.too_many_redirects", url = request.url),
    ))
}

fn is_redirect(status: u16) -> bool {
    matches!(status, 301 | 302 | 303 | 307 | 308)
}

fn js_opt_str(obj: &Object<'_>, key: &str) -> Option<String> {
    let val: JsValue<'_> = obj.get(key).ok()?;
    let s = val.into_string()?;
    s.to_cstring().ok().map(|c| c.as_str().to_owned())
}

fn js_opt_f64(obj: &Object<'_>, key: &str) -> Option<f64> {
    let val: JsValue<'_> = obj.get(key).ok()?;
    val.as_int().map(f64::from).or_else(|| val.as_float())
}

fn js_string_pairs<'js>(obj: Object<'js>) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for prop in obj.props::<rquickjs::String<'js>, JsValue<'js>>() {
        if let Ok((k, v)) = prop
            && let Some(vs) = v.into_string()
            && let (Ok(kc), Ok(vc)) = (k.to_cstring(), vs.to_cstring())
        {
            out.push((kc.as_str().to_owned(), vc.as_str().to_owned()));
        }
    }
    out
}

/// Checks the URL a plugin wants to reach: it must be http / https and its host must be a declared host itself or a subdomain of one (a declaration may be written `*.example.com`;
/// a lone `*` is any host). On success the normalized URL is returned and that is what the request uses.
///
/// URLs are parsed by the WHATWG URL standard (the same as browsers and the platform's network stack): splitting the string by hand would take `https://evil.com\@m.douban.com/`
/// for `m.douban.com` while the real request goes to `evil.com`. The check and the request use the same parsed result, so the two cannot disagree.
pub fn allowed_url(url: &str, allowed_hosts: &[String]) -> Option<String> {
    let parsed = Url::parse(url.trim()).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    // Parsing already lowercased the host (an internationalized one becoming punycode)
    host_allowed(parsed.host_str()?, allowed_hosts).then(|| parsed.into())
}

/// Whether the (lowercase) host is a declared host itself or a subdomain of one (a declaration may be written `*.example.com`; a lone `*` is any host).
/// `http` and `smb` share this rule. A trailing dot means the same host.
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
