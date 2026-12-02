//! Login (the manifest's `@login qrcode config item`): "scan to sign in", writing the credential the //! login yields into the config item declared.
//!
//! Login happens at whichever level the config item lives on ([`LoginSpec::level`]):
//! - Plugin level (`@setting`): scan on the plugin page, one credential per plugin (such as a Quark //!   cloud drive that only takes one account);
//! - Instance level (`@field`): scan while adding or editing a playback source, one credential per //!   playback source (one plugin reaching several cloud drives, or several accounts of one).
//!   The `config` that `login.start` / `login.poll` then receive holds the config items already //!   filled in for this playback source (such as which cloud drive was chosen).
//!
//! Scanning is the only method so far. The flow:
//! 1. The host calls `login.start()`, the plugin returns the text to encode as a QR code and this //!    login's session ([`QrLogin`]);
//! 2. The host draws the text as a QR code ([`QrMatrix`]) and calls `login.poll(session)` //!    ([`LoginPoll`]) every 2 seconds until it is scanned and confirmed, expires or the user closes it;
//! 3. Once confirmed the plugin hands back that level's config items in `values` (such as //!    `{ COOKIE: "..." }`) and the host adopts them by the same rules as `validate`, saves them and //!    tests the connection.

use std::collections::BTreeMap;

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

use super::media::lenient;

/// The login methods a plugin supports (the `@login` notation).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LoginKind {
    /// Scan: confirm the login with the app on the phone scanning the QR code the plugin gives.
    Qrcode,
}

/// Which level a config item belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ConfigLevel {
    /// Plugin level (`@setting`): filled in once by the user.
    Plugin,
    /// Instance level (`@field`): one filled in per playback source.
    Instance,
}

/// The login a manifest declares: `@login qrcode COOKIE`.
#[derive(Debug, Clone, PartialEq, JsObject, Serialize)]
pub struct LoginSpec {
    pub kind: LoginKind,
    /// The config item (text-like) the credential the login yields is stored in.
    pub field: String,
    /// Which level this config item is on: it decides whether "scan to sign in" appears on the plugin     /// page or on the add / edit playback source page.
    pub level: ConfigLevel,
}

impl LoginKind {
    pub(super) fn parse(value: &str) -> Option<Self> {
        match value {
            "qrcode" => Some(Self::Qrcode),
            _ => None,
        }
    }
}

/// One scan login: the return value of `login.start()`.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QrLogin {
    /// The text to encode as a QR code (usually a URL).
    pub qrcode: String,
    /// This login's session, handed back to `login.poll(session)` unchanged (in whatever form the     /// plugin defines, such as a token the server gives).
    #[serde(deserialize_with = "lenient::string")]
    pub session: String,
    /// How many seconds until the QR code expires; when omitted the host decides by the expired state     /// (`expired`).
    #[serde(default)]
    pub expires_in: Option<u32>,
}

impl QrLogin {
    /// Normalization: trims; `None` without QR content or a session.
    pub fn normalize(mut self) -> Option<Self> {
        self.qrcode = self.qrcode.trim().to_owned();
        self.session = self.session.trim().to_owned();
        self.expires_in = self.expires_in.filter(|s| *s > 0);
        (!self.qrcode.is_empty() && !self.session.is_empty()).then_some(self)
    }
}

/// How far a scan login has got. The plugin's spelling is case insensitive; an unrecognized one /// counts as still waiting.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LoginStatus {
    /// Waiting for the user to scan.
    #[default]
    Waiting,
    /// Scanned, waiting for the user to confirm on the phone.
    Scanned,
    /// The QR code expired (a new one has to be started).
    Expired,
    /// Logged in: `settings` holds the plugin-level config items to write.
    Done,
}

impl LoginStatus {
    pub(crate) fn parse(text: &str) -> Self {
        match text.trim().to_ascii_lowercase().as_str() {
            "scanned" => Self::Scanned,
            "expired" => Self::Expired,
            "done" => Self::Done,
            _ => Self::Waiting,
        }
    }
}

/// The result of `login.poll(session)` (normalized: `values` only holds the config items declared on /// that level whose types match, stored as strings).
#[derive(Debug, Clone, Default, PartialEq, JsObject, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginPoll {
    pub status: LoginStatus,
    /// The config items to write once logged in (on the same level as the declared one); empty in the     /// other states.
    pub values: BTreeMap<String, String>,
}

/// An encoded QR code: `size` × `size` modules, `modules` holding one character per module row by row /// (`1` dark, `0` light), without the quiet zone around it.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Serialize)]
pub struct QrMatrix {
    pub size: u32,
    pub modules: String,
}

impl QrMatrix {
    /// Encodes `text` as a QR code (error correction level M: no icon goes in the middle, so it is     /// enough); `None` when it does not fit.
    pub fn encode(text: &str) -> Option<Self> {
        let code = qrcode::QrCode::with_error_correction_level(text, qrcode::EcLevel::M).ok()?;
        let size = code.width() as u32;
        let modules = code
            .to_colors()
            .into_iter()
            .map(|c| if c == qrcode::Color::Dark { '1' } else { '0' })
            .collect();
        Some(Self { size, modules })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn normalizes_qr_login() {
        let start = |v| {
            serde_json::from_value::<QrLogin>(v)
                .ok()
                .and_then(QrLogin::normalize)
        };
        let ok =
            start(json!({ "qrcode": " https://a.com/q?t=1 ", "session": 123, "expiresIn": 120 }))
                .unwrap();
        assert_eq!(
            (ok.qrcode.as_str(), ok.session.as_str(), ok.expires_in),
            ("https://a.com/q?t=1", "123", Some(120))
        );
        assert!(start(json!({ "qrcode": "", "session": "s" })).is_none());
        assert!(start(json!({ "qrcode": "x" })).is_none());
        assert_eq!(LoginStatus::parse(" DONE "), LoginStatus::Done);
        assert_eq!(LoginStatus::parse("别的"), LoginStatus::Waiting);
    }

    #[test]
    fn encodes_qr_code() {
        let m = QrMatrix::encode("https://su.quark.cn/4_eMHBJ?token=abc&client_id=532").unwrap();
        assert_eq!(m.modules.len(), (m.size * m.size) as usize);
        assert!(m.size >= 21 && m.modules.chars().all(|c| c == '0' || c == '1'));
        // The top left finder pattern: the first 7 modules of the first row are all dark
        assert_eq!(&m.modules[..7], "1111111");
    }
}
