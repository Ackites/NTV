//! QR code login use cases (`@login`): starting a scan session and polling its completion.

use serde_json::{Value, json};

use super::runtime::{self, PluginError, PluginRef, decode};
use crate::i18n::tr;
use crate::{
    domain::{ConfigLevel, LoginPoll, LoginStatus, QrLogin},
    infrastructure::script::Services,
};

pub async fn start(plugin: &PluginRef, services: Services) -> Result<QrLogin, PluginError> {
    let (_, value) = runtime::call_login(plugin, "start", &[], services).await?;
    decode::<QrLogin>(value, "login.start")?
        .normalize()
        .ok_or_else(|| PluginError::Invalid(tr!("plugin_error.login_start")))
}

pub async fn poll(
    plugin: &PluginRef,
    services: Services,
    session: &str,
) -> Result<LoginPoll, PluginError> {
    let (manifest, value) =
        runtime::call_login(plugin, "poll", &[json!(session)], services).await?;
    let Value::Object(map) = value else {
        return Err(PluginError::Invalid(tr!("plugin_error.login_poll")));
    };
    let status = map
        .get("status")
        .and_then(Value::as_str)
        .map_or(LoginStatus::Waiting, LoginStatus::parse);
    if status != LoginStatus::Done {
        return Ok(LoginPoll {
            status,
            ..Default::default()
        });
    }
    let spec = manifest.login.as_ref().expect("call_login verified @login");
    let fields = match spec.level {
        ConfigLevel::Plugin => &manifest.settings,
        ConfigLevel::Instance => &manifest.fields,
    };
    let values = match map.get("values") {
        Some(Value::Object(v)) => runtime::adopt(fields, v),
        _ => Default::default(),
    };
    if !values.contains_key(&spec.field) {
        return Err(PluginError::Invalid(tr!(
            "plugin_error.login_values",
            field = spec.field
        )));
    }
    Ok(LoginPoll { status, values })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{infrastructure::script::block_on, test_support};

    fn plugin(head: &str, body: &str, config: &[(&str, &str)]) -> PluginRef {
        test_support::plugin(
            format!(
                "// ==NTVPlugin==\n// @id l\n// @name 登录\n// @version 1\n// @api 2\n// @provides source\n{head}// ==/NTVPlugin==\n{body}"
            ),
            config,
        )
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
        let done = block_on(poll(&p, Services::offline(), "ok")).unwrap();
        assert_eq!(done.status, LoginStatus::Done);
        assert_eq!(
            done.values,
            [("COOKIE".to_owned(), "a=1".to_owned())].into()
        );
        let e = block_on(poll(&p, Services::offline(), "bad")).unwrap_err();
        assert!(e.to_string().contains("「COOKIE」"), "{e}");
        let none = plugin("// @setting COOKIE secret Cookie\n", BODY, &[]);
        let e = block_on(start(&none, Services::offline())).unwrap_err();
        assert!(e.to_string().contains("@login"), "{e}");
    }

    #[test]
    fn qr_login_at_instance_level_uses_instance_config() {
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
