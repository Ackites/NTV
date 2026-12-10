//! In-app updates: the `Update` module exported to TSX.
//!
//! TSX finds a new release on its own (lib/app-update reads the manifest published beside the APKs); this is the part only the platform can
//! do: which ABI's APK fits the device, downloading it with its checksum checked, and handing it to the system installer.
//!
//! On Android it calls Java's `com.ntv.player.Updater` over JNI; other platforms leave [`Update::abi`] empty so TSX offers no in-app update.

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

#[cfg(target_os = "android")]
const CLASS: &str = "com.ntv.player.Updater";

#[cfg(not(target_os = "android"))]
const UNSUPPORTED: &str = "the app does not update itself on this platform";

/// How far the update download has got (the name Java's snapshot writes; an unrecognized one counts as idle).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum UpdateState {
    Downloading,
    /// Downloaded and its checksum checked: ready for [`Update::install`].
    Ready,
    Failed,
    /// Nothing has been downloaded (or it was forgotten, or any unrecognized state).
    #[default]
    #[serde(other)]
    Idle,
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
    /// The app ABI this device prefers (`arm64-v8a`, `armeabi-v7a` or `x86_64`), or empty off Android.
    pub fn abi() -> String {
        #[cfg(target_os = "android")]
        match crate::jvm::call_static(CLASS, "abi", "()Ljava/lang/String;", &[]) {
            Ok(Some(abi)) => abi,
            Ok(None) => String::new(),
            Err(e) => {
                log::warn!("ntv.update: reading the device's ABI failed: {e}");
                String::new()
            }
        }
        #[cfg(not(target_os = "android"))]
        String::new()
    }

    /// Starts downloading the APK at `url` (`size` bytes, SHA-256 `sha256`).
    pub fn download(url: String, sha256: String, size: f64) -> Result<(), String> {
        #[cfg(target_os = "android")]
        {
            let size = format!("{}", size as i64);
            crate::jvm::call_static(
                CLASS,
                "download",
                "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V",
                &[
                    crate::jvm::Arg::Str(&url),
                    crate::jvm::Arg::Str(&sha256),
                    crate::jvm::Arg::Str(&size),
                ],
            )
            .map(drop)
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = (url, sha256, size);
            Err(UNSUPPORTED.to_owned())
        }
    }

    /// How far the download has got.
    pub fn status() -> UpdateStatus {
        #[cfg(target_os = "android")]
        match crate::jvm::call_static(CLASS, "status", "()Ljava/lang/String;", &[]) {
            Ok(Some(json)) => parse_status(&json),
            Ok(None) => UpdateStatus::default(),
            Err(e) => {
                log::warn!("ntv.update: reading the update status failed: {e}");
                UpdateStatus::default()
            }
        }
        #[cfg(not(target_os = "android"))]
        UpdateStatus::default()
    }

    /// Hands the downloaded APK to the system installer.
    pub fn install() -> Result<(), String> {
        #[cfg(target_os = "android")]
        {
            crate::jvm::call_static(CLASS, "install", "()V", &[]).map(drop)
        }
        #[cfg(not(target_os = "android"))]
        Err(UNSUPPORTED.to_owned())
    }

    /// Forgets the download and deletes its file.
    pub fn cancel() -> Result<(), String> {
        #[cfg(target_os = "android")]
        {
            crate::jvm::call_static(CLASS, "cancel", "()V", &[]).map(drop)
        }
        #[cfg(not(target_os = "android"))]
        Ok(())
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
