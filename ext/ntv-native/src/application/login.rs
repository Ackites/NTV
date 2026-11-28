//! The login use cases (the manifest's `@login`): starting a scan login and polling its result. The flow is described in `domain::login`, where [`crate::domain::LoginKind`] lives.

use serde_json::{Value, json};

use super::runtime::{self, PluginError, PluginRef, decode};
use crate::{
    domain::{LoginPoll, LoginStatus, QrLogin},
    infrastructure::script::Services,
};

/// Starts a scan login (`login.start()`): the QR content and the session.
pub async fn start(plugin: &PluginRef, services: Services) -> Result<QrLogin, PluginError> {
    let (_, value) = runtime::call_login(plugin, "start", &[], services).await?;
    decode::<QrLogin>(value, "login.start")?
        .normalize()
        .ok_or_else(|| PluginError::Invalid("login.start 应返回 { qrcode, session }".to_owned()))
}

pub async fn poll(
    plugin: &PluginRef,
    services: Services,
    session: &str,
) -> Result<LoginPoll, PluginError> {
    let (manifest, value) =
        runtime::call_login(plugin, "poll", &[json!(session)], services).await?;
    let Value::Object(map) = value else {
        return Err(PluginError::Invalid(
            "login.poll 应返回 { status, settings? }".to_owned(),
        ));
    };
    let status = map
        .get("status")
        .and_then(Value::as_str)
        .map_or(LoginStatus::Waiting, LoginStatus::parse);
    if status != LoginStatus::Done {
        return Ok(LoginPoll {
            status,
            ..LoginPoll::default()
        });
    }
    let settings = match map.get("settings") {
        Some(Value::Object(s)) => runtime::adopt(&manifest.settings, s),
        _ => Default::default(),
    };
    if settings.is_empty() {
        return Err(PluginError::Invalid(
            "login.poll 登录成功时应在 settings 里交回声明过的配置项".to_owned(),
        ));
    }
    Ok(LoginPoll { status, settings })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::script::block_on;

    fn plugin(body: &str, login: bool) -> PluginRef {
        let login = if login { "// @login qrcode\n" } else { "" };
        PluginRef {
            source: format!(
                "// ==NTVPlugin==\n// @id l\n// @name 登录\n// @version 1\n// @api 2\n// @provides source\n// @setting COOKIE secret Cookie\n{login}// ==/NTVPlugin==\n{body}"
            ),
            ..PluginRef::default()
        }
    }

    const BODY: &str = r#"export const source = { search() { return { items: [] }; }, detail() { return null; } };
export const login = {
  start() { return { qrcode: "https://login.example/q?t=7", session: "7", expiresIn: 300 }; },
  poll(s) {
    if (s === "7") return { status: "scanned" };
    if (s === "bad") return { status: "done", settings: { OTHER: "x" } };
    return { status: "done", settings: { COOKIE: " a=1 ", OTHER: "x" } };
  },
};"#;

    #[test]
    fn 扫码登录_开始与查询() {
        let p = plugin(BODY, true);
        let s = block_on(start(&p, Services::offline())).unwrap();
        assert_eq!(
            (s.qrcode.as_str(), s.session.as_str(), s.expires_in),
            ("https://login.example/q?t=7", "7", Some(300))
        );
        let waiting = block_on(poll(&p, Services::offline(), "7")).unwrap();
        assert_eq!(
            (waiting.status, waiting.settings.len()),
            (LoginStatus::Scanned, 0)
        );
        let done = block_on(poll(&p, Services::offline(), "ok")).unwrap();
        assert_eq!(done.status, LoginStatus::Done);
        assert_eq!(
            done.settings,
            [("COOKIE".to_owned(), "a=1".to_owned())].into()
        );
        let e = block_on(poll(&p, Services::offline(), "bad")).unwrap_err();
        assert!(e.to_string().contains("settings"), "{e}");
        // Nothing is called without a declared @login
        let e = block_on(start(&plugin(BODY, false), Services::offline())).unwrap_err();
        assert!(e.to_string().contains("@login"), "{e}");
    }
}
