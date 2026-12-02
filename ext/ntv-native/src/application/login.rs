//! The login use cases (the manifest's `@login`): starting a scan login and polling its result. The flow is described in `domain::login`, where [`crate::domain::LoginKind`] lives.

use serde_json::{Value, json};

use super::runtime::{self, PluginError, PluginRef, decode};
use crate::{
    domain::{ConfigLevel, LoginPoll, LoginStatus, QrLogin},
    infrastructure::script::Services,
};

/// Starts a scan login (`login.start()`): the QR content and the session.
pub async fn start(plugin: &PluginRef, services: Services) -> Result<QrLogin, PluginError> {
    let (_, value) = runtime::call_login(plugin, "start", &[], services).await?;
    decode::<QrLogin>(value, "login.start")?
        .normalize()
        .ok_or_else(|| PluginError::Invalid("login.start 应返回 { qrcode, session }".to_owned()))
}

/// Polls the scan result (`login.poll(session)`); on success the config items handed back are normalized for the level the login declares, and not handing back the declared one is an error.
pub async fn poll(
    plugin: &PluginRef,
    services: Services,
    session: &str,
) -> Result<LoginPoll, PluginError> {
    let (manifest, value) =
        runtime::call_login(plugin, "poll", &[json!(session)], services).await?;
    let Value::Object(map) = value else {
        return Err(PluginError::Invalid(
            "login.poll 应返回 { status, values? }".to_owned(),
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
    // call_login already confirmed @login is declared
    let Some(spec) = &manifest.login else {
        unreachable!()
    };
    let fields = match spec.level {
        ConfigLevel::Plugin => &manifest.settings,
        ConfigLevel::Instance => &manifest.fields,
    };
    let values = match map.get("values") {
        Some(Value::Object(v)) => runtime::adopt(fields, v),
        _ => Default::default(),
    };
    if !values.contains_key(&spec.field) {
        return Err(PluginError::Invalid(format!(
            "login.poll 登录成功时应在 values 里交回「{}」",
            spec.field
        )));
    }
    Ok(LoginPoll { status, values })
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;
    use crate::infrastructure::script::block_on;

    /// `head` is the config item and @login lines of the declaration block.
    fn plugin(head: &str, body: &str, config: &[(&str, &str)]) -> PluginRef {
        PluginRef {
            source: format!(
                "// ==NTVPlugin==\n// @id l\n// @name 登录\n// @version 1\n// @api 2\n// @provides source\n{head}// ==/NTVPlugin==\n{body}"
            ),
            config: config
                .iter()
                .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
                .collect::<BTreeMap<_, _>>(),
            cancel: None,
        }
    }

    const PLUGIN_LEVEL: &str = "// @setting COOKIE secret Cookie\n// @login qrcode COOKIE\n";

    const BODY: &str = r#"export const source = { search() { return { items: [] }; }, detail() { return null; } };
export const login = {
  start() { return { qrcode: "https://login.example/q?t=7", session: "7", expiresIn: 300 }; },
  poll(s) {
    if (s === "7") return { status: "scanned" };
    if (s === "bad") return { status: "done", values: { OTHER: "x" } };
    return { status: "done", values: { COOKIE: " a=1 ", OTHER: "x" } };
  },
};"#;

    #[test]
    fn qr_login_at_plugin_level_starts_and_polls() {
        let p = plugin(PLUGIN_LEVEL, BODY, &[]);
        let s = block_on(start(&p, Services::offline())).unwrap();
        assert_eq!(
            (s.qrcode.as_str(), s.session.as_str(), s.expires_in),
            ("https://login.example/q?t=7", "7", Some(300))
        );
        let waiting = block_on(poll(&p, Services::offline(), "7")).unwrap();
        assert_eq!(
            (waiting.status, waiting.values.len()),
            (LoginStatus::Scanned, 0)
        );
        // Only declared config items are adopted
        let done = block_on(poll(&p, Services::offline(), "ok")).unwrap();
        assert_eq!(done.status, LoginStatus::Done);
        assert_eq!(
            done.values,
            [("COOKIE".to_owned(), "a=1".to_owned())].into()
        );
        // The config item the login declares was not handed back
        let e = block_on(poll(&p, Services::offline(), "bad")).unwrap_err();
        assert!(e.to_string().contains("「COOKIE」"), "{e}");
        // Nothing is called without a declared @login
        let none = plugin("// @setting COOKIE secret Cookie\n", BODY, &[]);
        let e = block_on(start(&none, Services::offline())).unwrap_err();
        assert!(e.to_string().contains("@login"), "{e}");
    }

    #[test]
    fn qr_login_at_instance_level_uses_instance_config() {
        // One plugin reaching several cloud drives: the QR code of the chosen one is taken and the config items handed back are instance level
        let head = "// @field DRIVE select 网盘\n// @option DRIVE quark 夸克\n// @option DRIVE ali 阿里\n// @field COOKIE secret Cookie\n// @login qrcode COOKIE\n";
        let body = r#"export const source = { search() { return { items: [] }; }, detail() { return null; } };
export const login = {
  start() { return { qrcode: `https://${config.DRIVE}.example/q`, session: config.DRIVE }; },
  poll(s) { return { status: "done", values: { COOKIE: `${s}-cookie`, DRIVE: "ali" } }; },
};"#;
        let p = plugin(head, body, &[("DRIVE", "ali")]);
        let s = block_on(start(&p, Services::offline())).unwrap();
        assert_eq!(s.qrcode, "https://ali.example/q");
        let done = block_on(poll(&p, Services::offline(), &s.session)).unwrap();
        assert_eq!(
            done.values,
            [
                ("COOKIE".to_owned(), "ali-cookie".to_owned()),
                ("DRIVE".to_owned(), "ali".to_owned())
            ]
            .into()
        );
    }
}
