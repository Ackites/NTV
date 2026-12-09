//! In-app updates: the `Update` module exported to TSX.
//!
//! TSX finds a new release on its own (lib/app-update reads the manifest published beside the APKs); this is the part only the platform can
//! do: which ABI's APK fits the device, downloading it with its checksum checked, and handing it to the system installer.
//!
//! On Android it calls Java's `com.ntv.player.Updater` over JNI, which downloads on a background thread and keeps a progress snapshot
//! TSX polls with [`Update::status`]. Other platforms update through whatever installed the app: [`Update::abi`] is empty there, which is
//! how TSX knows not to offer an in-app update at all.

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

/// How far the update download has got (the name Java's snapshot writes; an unrecognized one counts as idle).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum UpdateState {
    /// Nothing has been downloaded (or it was forgotten).
    #[default]
    Idle,
    Downloading,
    /// Downloaded and its checksum checked: ready for [`Update::install`].
    Ready,
    Failed,
}

impl<'de> Deserialize<'de> for UpdateState {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl serde::de::Visitor<'_> for Visitor {
            type Value = UpdateState;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("an update state string")
            }
            fn visit_str<E: serde::de::Error>(self, name: &str) -> Result<Self::Value, E> {
                Ok(match name {
                    "downloading" => UpdateState::Downloading,
                    "ready" => UpdateState::Ready,
                    "failed" => UpdateState::Failed,
                    _ => UpdateState::Idle,
                })
            }
        }
        deserializer.deserialize_str(Visitor)
    }
}

/// How far the update download has got.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateStatus {
    pub state: UpdateState,
    /// 0 to 100.
    pub percent: f64,
    /// Why it failed; null when it did not.
    pub error: Option<String>,
}

/// Downloading a new release's APK and handing it to the system installer (Android only).
#[module]
pub struct Update;

#[module]
impl Update {
    /// The one of the app's ABIs this device prefers (`arm64-v8a`, `armeabi-v7a` or `x86_64`), picking the APK to download. Empty where
    /// the app does not update itself (every platform but Android), so TSX offers no in-app update.
    pub fn abi() -> String {
        platform::abi()
    }

    /// Starts downloading the APK at `url`, which must be `size` bytes with SHA-256 `sha256` (lowercase hex): anything else fails the
    /// download instead of being installed. It replaces a download in progress or finished. The progress comes from `status`.
    pub fn download(url: String, sha256: String, size: f64) -> Result<(), String> {
        platform::download(&url, &sha256, size)
    }

    /// How far the download has got.
    pub fn status() -> UpdateStatus {
        platform::status()
    }

    /// Hands the downloaded APK to the system installer, which asks the user to confirm (and the first time to allow installing apps from
    /// NTV). Errors when no checked download is ready. The app keeps running: the system installs it and the user starts the new version.
    pub fn install() -> Result<(), String> {
        platform::install()
    }

    /// Forgets the download and deletes its file.
    pub fn cancel() -> Result<(), String> {
        platform::cancel()
    }
}

/// The snapshot Java wrote; a malformed one counts as idle, so a broken answer does not take the page down.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn parse_status(json: &str) -> UpdateStatus {
    serde_json::from_str(json).unwrap_or_else(|e| {
        log::warn!("ntv.update: the update status is malformed: {e}");
        UpdateStatus::default()
    })
}

#[cfg(target_os = "android")]
mod platform {
    use super::UpdateStatus;
    use crate::jvm::{Arg, call_static};

    const CLASS: &str = "com.ntv.player.Updater";

    pub(super) fn abi() -> String {
        match call_static(CLASS, "abi", "()Ljava/lang/String;", &[]) {
            Ok(Some(abi)) => abi,
            Ok(None) => String::new(),
            Err(e) => {
                log::warn!("ntv.update: reading the device's ABI failed: {e}");
                String::new()
            }
        }
    }

    pub(super) fn download(url: &str, sha256: &str, size: f64) -> Result<(), String> {
        // The size goes as text: the glue only takes strings and booleans, and a long is what Java parses it back into
        call_static(
            CLASS,
            "download",
            "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V",
            &[
                Arg::Str(url),
                Arg::Str(sha256),
                Arg::Str(&format!("{}", size as i64)),
            ],
        )
        .map(drop)
    }

    pub(super) fn status() -> UpdateStatus {
        match call_static(CLASS, "status", "()Ljava/lang/String;", &[]) {
            Ok(Some(json)) => super::parse_status(&json),
            Ok(None) => UpdateStatus::default(),
            Err(e) => {
                log::warn!("ntv.update: reading the update status failed: {e}");
                UpdateStatus::default()
            }
        }
    }

    pub(super) fn install() -> Result<(), String> {
        call_static(CLASS, "install", "()V", &[]).map(drop)
    }

    pub(super) fn cancel() -> Result<(), String> {
        call_static(CLASS, "cancel", "()V", &[]).map(drop)
    }
}

#[cfg(not(target_os = "android"))]
mod platform {
    use super::UpdateStatus;

    /// The error every call but `abi` and `status` gives: an app not installed by NTV itself is updated by whatever installed it.
    const UNSUPPORTED: &str = "the app does not update itself on this platform";

    pub(super) fn abi() -> String {
        String::new()
    }

    pub(super) fn download(_url: &str, _sha256: &str, _size: f64) -> Result<(), String> {
        Err(UNSUPPORTED.to_owned())
    }

    pub(super) fn status() -> UpdateStatus {
        UpdateStatus::default()
    }

    pub(super) fn install() -> Result<(), String> {
        Err(UNSUPPORTED.to_owned())
    }

    pub(super) fn cancel() -> Result<(), String> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{UpdateState, parse_status};

    #[test]
    fn reads_the_snapshot_java_writes() {
        let status = parse_status(r#"{"state":"downloading","percent":42}"#);
        assert_eq!(status.state, UpdateState::Downloading);
        assert_eq!(status.percent, 42.0);
        assert_eq!(status.error, None);
    }

    #[test]
    fn a_failure_carries_its_reason() {
        let status = parse_status(r#"{"state":"failed","percent":0,"error":"HTTP 404"}"#);
        assert_eq!(status.state, UpdateState::Failed);
        assert_eq!(status.error.as_deref(), Some("HTTP 404"));
    }

    #[test]
    fn an_unknown_state_and_a_malformed_snapshot_count_as_idle() {
        assert_eq!(
            parse_status(r#"{"state":"paused"}"#).state,
            UpdateState::Idle
        );
        assert_eq!(parse_status("not json").state, UpdateState::Idle);
    }
}
