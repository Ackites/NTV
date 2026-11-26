//! Offline downloads: the `Downloads` module exported to TSX.
//!
//! On Android it calls Java's `com.ntv.player.Downloads` over JNI (the Media3 download framework, downloading in a foreground service
//! and sharing the cache with playback, with playlists stripped of ads); other platforms have no downloads: `list` is empty and everything else errors.
//! Java keeps the progress snapshot on the main thread and TSX polls it with `list`.

use std::collections::BTreeMap;

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

/// One episode to download.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadTask {
    /// The unique identity (TSX builds it from the media, the line and the episode) and the same one is never downloaded twice.
    pub id: String,
    pub url: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    /// The name shown in the notification.
    pub title: String,
    /// TSX's own metadata (JSON text: the media snapshot, the line, the episode and so on), stored and read back unchanged.
    pub meta: String,
}

/// The current state of one download.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DownloadItem {
    pub id: String,
    pub url: String,
    pub headers: BTreeMap<String, String>,
    pub meta: String,
    /// queued, downloading, paused, done, failed, removing.
    pub state: String,
    /// 0 to 100.
    pub percent: f64,
    /// The bytes downloaded.
    pub bytes: f64,
    /// When it was added (a millisecond timestamp).
    pub added_at: f64,
}

/// Offline downloads: adding, listing, pausing and resuming, deleting.
#[module]
pub struct Downloads;

#[module]
impl Downloads {
    /// Adds a download (the same id is not downloaded twice); the first download asks for notification permission (for the progress, and a refusal still downloads).
    pub async fn add(task: DownloadTask) -> Result<(), String> {
        platform::add(task).await
    }

    /// Every download, in the order added.
    pub fn list() -> Vec<DownloadItem> {
        platform::list()
    }

    /// Pauses a download (what was downloaded is kept).
    pub fn pause(id: String) -> Result<(), String> {
        platform::set_paused(&id, true)
    }

    /// Resumes a paused or failed download.
    pub fn resume(id: String) -> Result<(), String> {
        platform::set_paused(&id, false)
    }

    /// Deletes a download and its data.
    pub fn remove(id: String) -> Result<(), String> {
        platform::remove(&id)
    }
}

#[cfg(target_os = "android")]
mod platform {
    use super::{DownloadItem, DownloadTask};
    use crate::jvm::{Arg, call_static};

    const CLASS: &str = "com.ntv.player.Downloads";

    pub(super) async fn add(task: DownloadTask) -> Result<(), String> {
        // Without notification permission the progress is not shown in the notification bar and the download goes on: the result does not affect adding
        let _ = nsh::permissions::request(&["android.permission.POST_NOTIFICATIONS"]).await;
        let json = serde_json::to_string(&task).map_err(|e| e.to_string())?;
        call_static(CLASS, "add", "(Ljava/lang/String;)V", &[Arg::Str(&json)]).map(drop)
    }

    pub(super) fn list() -> Vec<DownloadItem> {
        match call_static(CLASS, "list", "()Ljava/lang/String;", &[]) {
            Ok(Some(json)) => serde_json::from_str(&json).unwrap_or_else(|e| {
                log::warn!("ntv.downloads: 下载列表格式不对：{e}");
                Vec::new()
            }),
            Ok(None) => Vec::new(),
            Err(e) => {
                log::warn!("ntv.downloads: 读取下载列表失败：{e}");
                Vec::new()
            }
        }
    }

    pub(super) fn set_paused(id: &str, paused: bool) -> Result<(), String> {
        call_static(
            CLASS,
            "setPaused",
            "(Ljava/lang/String;Z)V",
            &[Arg::Str(id), Arg::Bool(paused)],
        )
        .map(drop)
    }

    pub(super) fn remove(id: &str) -> Result<(), String> {
        call_static(CLASS, "remove", "(Ljava/lang/String;)V", &[Arg::Str(id)]).map(drop)
    }
}

#[cfg(not(target_os = "android"))]
mod platform {
    use super::{DownloadItem, DownloadTask};

    const UNSUPPORTED: &str = "下载只在 Android 上可用";

    pub(super) async fn add(_: DownloadTask) -> Result<(), String> {
        Err(UNSUPPORTED.to_owned())
    }

    pub(super) fn list() -> Vec<DownloadItem> {
        Vec::new()
    }

    pub(super) fn set_paused(_: &str, _: bool) -> Result<(), String> {
        Err(UNSUPPORTED.to_owned())
    }

    pub(super) fn remove(_: &str) -> Result<(), String> {
        Err(UNSUPPORTED.to_owned())
    }
}
