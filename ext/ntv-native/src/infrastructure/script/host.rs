
use std::{cell::RefCell, future::Future, pin::Pin, rc::Rc};

use boa_engine::{
    Context, JsArgs, JsNativeError, JsResult, JsString, JsValue, NativeFunction, js_string,
    object::ObjectInitializer, property::Attribute,
};
use serde_json::Value;
use url::Url;

use crate::infrastructure::http::Reply;

pub type FetchFuture = Pin<Box<dyn Future<Output = Result<Reply, String>>>>;

const MAX_REDIRECTS: usize = 5;

/// The side that really sends requests: nsh's `fetch` in the app and fake data in tests.
pub trait Fetcher {
    fn get(&self, url: &str, headers: Vec<(String, String)>) -> FetchFuture;
}

#[derive(Clone)]
struct Host {
    allowed_hosts: Rc<[String]>,
    fetcher: Rc<dyn Fetcher>,
}

pub(super) fn install(
    context: &mut Context,
    allowed_hosts: &[String],
    values: &[(String, String)],
    fetcher: Rc<dyn Fetcher>,
) -> JsResult<()> {
    let mut config = ObjectInitializer::new(context);
    for (name, value) in values {
        config.property(
            JsString::from(name.as_str()),
            JsString::from(value.as_str()),
            Attribute::READONLY | Attribute::ENUMERABLE,
        );
    }
    let config = config.build();
    config.set_integrity_level(boa_engine::object::IntegrityLevel::Frozen, context)?;
    context.register_global_property(js_string!("config"), config, Attribute::READONLY)?;

    context.insert_data(Host {
        allowed_hosts: allowed_hosts.into(),
        fetcher,
    });
    let http = ObjectInitializer::new(context)
        .function(
            NativeFunction::from_async_fn(http_get),
            js_string!("get"),
            2,
        )
        .build();
    context.register_global_property(js_string!("http"), http, Attribute::all())
}

/// `http.get(url, headers?)`.
async fn http_get(
    _this: &JsValue,
    args: &[JsValue],
    context: &RefCell<&mut Context>,
) -> JsResult<JsValue> {
    let (url, headers, host) = {
        let context = &mut context.borrow_mut();
        let url = args
            .get_or_undefined(0)
            .to_string(context)?
            .to_std_string_escaped();
        let headers = match args.get_or_undefined(1).to_json(context)? {
            Some(Value::Object(map)) => map
                .into_iter()
                .filter_map(|(k, v)| v.as_str().map(|v| (k, v.to_owned())))
                .collect(),
            _ => Vec::new(),
        };
        let host = context
            .get_data::<Host>()
            .cloned()
            .ok_or_else(|| JsNativeError::error().with_message("宿主未初始化"))?;
        (url, headers, host)
    };
    let check = |url: &str| {
        allowed_url(url, &host.allowed_hosts).ok_or_else(|| {
            JsNativeError::error().with_message(format!("不允许访问 {url}：不在插件声明的域名内"))
        })
    };
    let mut url = check(&url)?;
    for _ in 0..=MAX_REDIRECTS {
        let reply = host
            .fetcher
            .get(&url, headers.clone())
            .await
            .map_err(|e| JsNativeError::error().with_message(e))?;
        match reply {
            Reply::Text(text) => return Ok(JsString::from(text.as_str()).into()),
            Reply::Redirect(next) => url = check(&next)?,
        }
    }
    Err(JsNativeError::error()
        .with_message(format!("重定向次数过多：{url}"))
        .into())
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
