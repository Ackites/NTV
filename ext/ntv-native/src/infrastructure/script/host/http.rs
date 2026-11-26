//! The global `http`: the only way a plugin goes online.
//!
//! - `http.request({ method?, url, headers?, body?, redirect?, responseType? })` →
//!   `{ status, url, headers, setCookie, body }`: any method (PROPFIND, POST and so on) without throwing on a status code;
//!   with `redirect: "manual"` redirects are not followed (the 3xx is handed back as it is and `headers.location` is the target);
//!   with `responseType: "base64"` the body is Base64 (binary content).
//!
//! Only the hosts a plugin declares can be reached (subdomains included, `*` for any host) and only http / https is allowed. Redirects are followed here hop by hop
//! with the host checked again on every hop (otherwise one open redirect on a declared host could take the request to any host);

use std::{cell::RefCell, future::Future, pin::Pin};

use base64::Engine;
use boa_engine::{
    Context, JsArgs, JsResult, JsString, JsValue, NativeFunction, js_string,
    object::ObjectInitializer, property::Attribute,
};
use serde_json::{Map, Value, json};
use url::Url;

use super::{host, js_error};
use crate::infrastructure::http::{Reply, Request};

/// The result of one request: the response (without following redirects) or a Chinese failure reason.
pub type FetchFuture = Pin<Box<dyn Future<Output = Result<Reply, String>>>>;

/// The maximum number of redirects one request follows.
const MAX_REDIRECTS: usize = 5;

/// The side that really sends requests: nsh's `fetch` in the app and fake data in tests.
pub trait Fetcher {
    /// Sends `request`; redirects are **not** followed automatically.
    fn send(&self, request: Request) -> FetchFuture;
}

pub(super) fn install(context: &mut Context) -> JsResult<()> {
    let http = ObjectInitializer::new(context)
        .function(NativeFunction::from_async_fn(get), js_string!("get"), 2)
        .function(
            NativeFunction::from_async_fn(request),
            js_string!("request"),
            1,
        )
        .build();
    context.register_global_property(js_string!("http"), http, Attribute::all())
}

/// `http.get(url, headers?)`.
async fn get(
    _this: &JsValue,
    args: &[JsValue],
    context: &RefCell<&mut Context>,
) -> JsResult<JsValue> {
    let request = {
        let context = &mut context.borrow_mut();
        let url = super::string_arg(args, 0, context)?;
        Request::get(url, headers(args.get_or_undefined(1), context)?)
    };
    let reply = exchange(context, request, true).await?.0;
    if !(200..300).contains(&reply.status) {
        return Err(js_error(format!("服务器返回 HTTP {}", reply.status)));
    }
    Ok(JsString::from(String::from_utf8_lossy(&reply.body).as_ref()).into())
}

/// `http.request(options)`.
async fn request(
    _this: &JsValue,
    args: &[JsValue],
    context: &RefCell<&mut Context>,
) -> JsResult<JsValue> {
    let (request, follow, base64) = {
        let context = &mut context.borrow_mut();
        let Some(Value::Object(options)) = args.get_or_undefined(0).to_json(context)? else {
            return Err(js_error(
                "http.request 的参数应为 { url, method?, headers?, body? }",
            ));
        };
        let text = |key: &str| options.get(key).and_then(Value::as_str).map(str::to_owned);
        let url = text("url").ok_or_else(|| js_error("http.request 缺少 url"))?;
        let method = text("method")
            .unwrap_or_else(|| "GET".to_owned())
            .to_ascii_uppercase();
        if method.is_empty() || !method.chars().all(|c| c.is_ascii_alphabetic()) {
            return Err(js_error(format!("不支持的请求方法：{method}")));
        }
        let headers = match options.get("headers") {
            Some(Value::Object(map)) => string_pairs(map),
            _ => Vec::new(),
        };
        let request = Request {
            method,
            url,
            headers,
            body: text("body").map(String::into_bytes),
        };
        let follow = text("redirect").as_deref() != Some("manual");
        let base64 = text("responseType").as_deref() == Some("base64");
        (request, follow, base64)
    };
    let (reply, url) = exchange(context, request, follow).await?;
    let body = if base64 {
        base64::engine::general_purpose::STANDARD.encode(&reply.body)
    } else {
        String::from_utf8_lossy(&reply.body).into_owned()
    };
    let mut headers = Map::new();
    let mut cookies = Vec::new();
    for (name, value) in &reply.headers {
        if name == "set-cookie" {
            cookies.push(Value::String(value.clone()));
            continue;
        }
        // Same-named response headers are joined with ", " as the standard says
        let merged = match headers.get(name).and_then(Value::as_str) {
            Some(prev) => format!("{prev}, {value}"),
            None => value.clone(),
        };
        headers.insert(name.clone(), Value::String(merged));
    }
    let result = json!({
        "status": reply.status,
        "url": url,
        "headers": headers,
        "setCookie": cookies,
        "body": body,
    });
    JsValue::from_json(&result, &mut context.borrow_mut())
}

/// Sends a request: checks the host and follows redirects hop by hop as needed, returning the last hop's response and its URL.
async fn exchange(
    context: &RefCell<&mut Context>,
    mut request: Request,
    follow: bool,
) -> JsResult<(Reply, String)> {
    let host = host(&context.borrow())?;
    let check = |url: &str| {
        allowed_url(url, &host.allowed_hosts)
            .ok_or_else(|| js_error(format!("不允许访问 {url}：不在插件声明的域名内")))
    };
    request.url = check(&request.url)?;
    for _ in 0..=MAX_REDIRECTS {
        let reply = host
            .services
            .fetcher
            .send(request.clone())
            .await
            .map_err(js_error)?;
        let location = reply
            .header("location")
            .filter(|_| follow && is_redirect(reply.status));
        let Some(location) = location else {
            return Ok((reply, request.url));
        };
        let next = Url::parse(&request.url)
            .and_then(|base| base.join(location))
            .map_err(|_| js_error(format!("服务器返回的重定向地址无效：{location}")))?;
        let see_other =
            reply.status == 303 || (matches!(reply.status, 301 | 302) && request.method == "POST");
        if see_other && request.method != "HEAD" {
            request.method = "GET".to_owned();
            request.body = None;
        }
        request.url = check(next.as_str())?;
    }
    Err(js_error(format!("重定向次数过多：{}", request.url)))
}

fn is_redirect(status: u16) -> bool {
    matches!(status, 301 | 302 | 303 | 307 | 308)
}

fn headers(value: &JsValue, context: &mut Context) -> JsResult<Vec<(String, String)>> {
    Ok(match value.to_json(context)? {
        Some(Value::Object(map)) => string_pairs(&map),
        _ => Vec::new(),
    })
}

fn string_pairs(map: &Map<String, Value>) -> Vec<(String, String)> {
    map.iter()
        .filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_owned())))
        .collect()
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
    let host = parsed.host_str()?.trim_end_matches('.');
    let allowed = allowed_hosts.iter().any(|allowed| {
        if allowed.trim() == "*" {
            return true;
        }
        let allowed = allowed.trim().trim_start_matches("*.").to_ascii_lowercase();
        !allowed.is_empty()
            && (host == allowed
                || host
                    .strip_suffix(allowed.as_str())
                    .is_some_and(|prefix| prefix.ends_with('.')))
    });
    allowed.then(|| parsed.into())
}
