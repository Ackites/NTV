//! Android local backup export & Share Sheet bridge exported to TSX as `BackupExport`.
//!
//! On Android this delegates over JNI to `com.ntv.player.BackupFiles.exportFile`, saving UTF-8
//! backup files to `Downloads/NTV/<filename>` (via `MediaStore.Downloads` on API 29+ with zero
//! storage permissions) and optionally launching `Intent.ACTION_SEND` backed by `NtvExportProvider`.
//! On non-Android hosts it returns an explicit unsupported error code so `lib/backup.ts` falls back
//! cleanly to `Backup.exportLocalFile` on Desktop or clipboard on Web.

use std::path::{Component, Path};

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

#[cfg(target_os = "android")]
const CLASS: &str = "com.ntv.player.BackupFiles";

/// Maximum accepted backup payload size in bytes (16 MiB, matching native crypto/WebDAV cap).
pub const MAX_EXPORT_BYTES: usize = 16 * 1024 * 1024;
/// Maximum byte length allowed for a sanitized export filename.
const MAX_FILENAME_BYTES: usize = 180;
/// Stable error code returned on non-Android hosts so JS callers can fall back deterministically.
#[cfg(not(target_os = "android"))]
const ERR_UNSUPPORTED_PLATFORM: &str = "ERR_BACKUP_EXPORT_UNSUPPORTED";

/// Result returned by `BackupExport.exportFile`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupExportResult {
    /// Human-readable saved path (e.g. `Downloads/NTV/ntv-backup-20260101-1200.ntvbak`).
    pub path: String,
    /// UTF-8 byte length written.
    pub bytes: u64,
    /// Whether the Android Share Sheet chooser was launched.
    pub shared: bool,
}

/// Android local backup export (`Downloads/NTV/` + Share Sheet).
#[module]
pub struct BackupExport;

#[module]
impl BackupExport {
    /// Writes `content` to `Downloads/NTV/<filename>` and optionally launches the Android Share Sheet.
    ///
    /// Returns `ERR_BACKUP_EXPORT_UNSUPPORTED` on non-Android platforms so `lib/backup.ts` falls back
    /// to desktop local file export or clipboard.
    pub async fn export_file(
        filename: String,
        content: String,
        share: bool,
    ) -> Result<BackupExportResult, String> {
        let clean_name = sanitize_backup_filename(&filename)?;
        if content.len() > MAX_EXPORT_BYTES {
            return Err("Backup payload exceeds 16 MB size limit".to_owned());
        }

        #[cfg(target_os = "android")]
        {
            let json = crate::jvm::call_static(
                CLASS,
                "exportFile",
                "(Ljava/lang/String;Ljava/lang/String;Z)Ljava/lang/String;",
                &[
                    crate::jvm::Arg::Str(&clean_name),
                    crate::jvm::Arg::Str(&content),
                    crate::jvm::Arg::Bool(share),
                ],
            )?
            .ok_or_else(|| "BackupFiles.exportFile returned null".to_owned())?;
            parse_export_result(&json)
        }

        #[cfg(not(target_os = "android"))]
        {
            let _ = (clean_name, content, share);
            Err(ERR_UNSUPPORTED_PLATFORM.to_owned())
        }
    }
}

/// Validates and returns a single safe backup filename ending in `.json` or `.ntvbak`.
pub(crate) fn sanitize_backup_filename(raw: &str) -> Result<String, String> {
    if raw.chars().any(char::is_control) {
        return Err("Invalid export filename".to_owned());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_FILENAME_BYTES
        || trimmed.starts_with('.')
        || trimmed.ends_with('.')
        || trimmed.contains("..")
        || trimmed.contains(['/', '\\', ':', '<', '>', '"', '|', '?', '*', '%', ';'])
    {
        return Err("Invalid export filename".to_owned());
    }

    let lower = trimmed.to_ascii_lowercase();
    let ext_len = if lower.ends_with(".json") {
        5
    } else if lower.ends_with(".ntvbak") {
        7
    } else {
        return Err("Invalid export filename".to_owned());
    };
    if trimmed.len() <= ext_len {
        return Err("Invalid export filename".to_owned());
    }

    let stem = trimmed.split('.').next().unwrap_or(trimmed);
    if is_windows_reserved(stem) {
        return Err("Invalid export filename".to_owned());
    }

    let mut comps = Path::new(trimmed).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(_)), None) => Ok(trimmed.to_owned()),
        _ => Err("Invalid export filename".to_owned()),
    }
}

/// Parses the JSON result returned by `BackupFiles.exportFile`.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn parse_export_result(json: &str) -> Result<BackupExportResult, String> {
    serde_json::from_str(json).map_err(|e| format!("Invalid backup export response: {e}"))
}

fn is_windows_reserved(stem: &str) -> bool {
    matches!(
        stem.to_ascii_uppercase().as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_backup_filename_accepts_valid_json_and_ntvbak_names() {
        assert_eq!(
            sanitize_backup_filename("ntv-backup-20261211-1500.json").unwrap(),
            "ntv-backup-20261211-1500.json"
        );
        assert_eq!(
            sanitize_backup_filename(" ntv-backup-20261211-1500.ntvbak ").unwrap(),
            "ntv-backup-20261211-1500.ntvbak"
        );
        assert_eq!(
            sanitize_backup_filename("My_Backup.v1.NTVBAK").unwrap(),
            "My_Backup.v1.NTVBAK"
        );
    }

    #[test]
    fn sanitize_backup_filename_rejects_traversal_bad_ext_and_reserved_names() {
        for bad in [
            "",
            "   ",
            ".json",
            ".ntvbak",
            ".hidden.json",
            "../evil.json",
            "dir/file.json",
            "dir\\file.json",
            "a..b.json",
            "evil.txt",
            "evil.apk",
            "CON.json",
            "nul.ntvbak",
            "bad\nname.json",
            "bad%2fname.json",
        ] {
            assert!(
                sanitize_backup_filename(bad).is_err(),
                "expected rejection for {bad:?}"
            );
        }
    }

    #[test]
    fn parse_export_result_decodes_java_json_response() {
        let res = parse_export_result(
            r#"{"path":"Downloads/NTV/ntv-backup-20261211-1500.ntvbak","bytes":2048,"shared":true}"#,
        )
        .unwrap();
        assert_eq!(
            res,
            BackupExportResult {
                path: "Downloads/NTV/ntv-backup-20261211-1500.ntvbak".to_owned(),
                bytes: 2048,
                shared: true,
            }
        );
        assert!(parse_export_result("not-json").is_err());
    }
}
