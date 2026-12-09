//! Offline downloads: the `Downloads` module exported to TSX.
//!
//! On Android it calls Java's `com.ntv.player.Downloads` over JNI (the Media3 download framework, downloading in a foreground service
//! and sharing the cache with playback, with playlists stripped of ads); other platforms have no downloads: `list` is empty and everything else errors.
//! Java keeps the progress snapshot on the main thread and TSX polls it with `list`.
//!
//! A single file is cached by [`PlayMedia::key`] and one needing several connections or renewal goes through the concurrent range transfer; when a link expires the entry's `renew` becomes true
//! and after TSX resolves a new URL it calls [`Downloads::renew`] so the download carries on from where it stopped.

use std::collections::BTreeMap;

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

use crate::PlayMedia;

/// One episode to download.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadTask {
    /// The unique identity (TSX builds it from the media, the line and the episode) and the same one is never downloaded twice.
    pub id: String,
    /// This episode: the media URL (already resolved, either by the playback source itself or by a web resolver), the headers and the transfer settings.
    pub media: PlayMedia,
    /// The name shown in the notification.
    pub title: String,
    /// TSX's own metadata (JSON text: the media snapshot, the line, the episode and so on), stored and read back unchanged.
    pub meta: String,
}

/// How far one download has got (the name Java's `Downloads.stateName` writes; an unrecognized one counts as queued).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DownloadState {
    /// Queued (including one waiting to resume after a restart).
    #[default]
    Queued,
    Downloading,
    /// Paused: what was downloaded is kept.
    Paused,
    Done,
    Failed,
    /// Being deleted.
    Removing,
}

impl<'de> Deserialize<'de> for DownloadState {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl serde::de::Visitor<'_> for Visitor {
            type Value = DownloadState;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a download state string")
            }
            fn visit_str<E: serde::de::Error>(self, name: &str) -> Result<Self::Value, E> {
                Ok(match name {
                    "downloading" => DownloadState::Downloading,
                    "paused" => DownloadState::Paused,
                    "done" => DownloadState::Done,
                    "failed" => DownloadState::Failed,
                    "removing" => DownloadState::Removing,
                    _ => DownloadState::Queued,
                })
            }
        }
        deserializer.deserialize_str(Visitor)
    }
}

/// The current state of one download.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DownloadItem {
    pub id: String,
    pub media: PlayMedia,
    /// The link expired and renewal is awaited: TSX resolves a new URL and calls [`Downloads::renew`].
    pub renew: bool,
    pub meta: String,
    pub state: DownloadState,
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

    /// Renews: this download's file has a new URL and headers (freshly resolved; `expires_at` is the new URL's expiry, null when it has none). One in progress carries on from where it stopped and a failed one restarts with the new URL.
    pub fn renew(
        id: String,
        url: String,
        headers: BTreeMap<String, String>,
        expires_at: Option<f64>,
    ) -> Result<(), String> {
        let json = serde_json::json!({ "url": url, "headers": headers, "expiresAt": expires_at })
            .to_string();
        platform::renew(&id, &json)
    }
}

/// The download list Java wrote: fast single-pass direct deserialization when well-formed, falling back to per-entry
/// recovery so one unreadable entry (broken data) is skipped with a log line instead of losing the whole list.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn parse_list(json: &str) -> Vec<DownloadItem> {
    if let Ok(items) = serde_json::from_str::<Vec<DownloadItem>>(json) {
        return items;
    }
    let items: Vec<serde_json::Value> = serde_json::from_str(json).unwrap_or_else(|e| {
        log::warn!("ntv.downloads: the download list is malformed: {e}");
        Vec::new()
    });
    items
        .into_iter()
        .filter_map(|item| {
            serde_json::from_value(item)
                .map_err(|e| log::warn!("ntv.downloads: skipping an unreadable download: {e}"))
                .ok()
        })
        .collect()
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
            Ok(Some(json)) => super::parse_list(&json),
            Ok(None) => Vec::new(),
            Err(e) => {
                log::warn!("ntv.downloads: reading the download list failed: {e}");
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

    pub(super) fn renew(id: &str, json: &str) -> Result<(), String> {
        call_static(
            CLASS,
            "renew",
            "(Ljava/lang/String;Ljava/lang/String;)V",
            &[Arg::Str(id), Arg::Str(json)],
        )
        .map(drop)
    }
}

#[cfg(not(target_os = "android"))]
mod platform {
    use super::{DownloadItem, DownloadTask};

    use crate::i18n::tr;

    /// Why downloads fail off Android.
    fn unsupported() -> String {
        tr!("downloads.unsupported")
    }

    pub(super) async fn add(_: DownloadTask) -> Result<(), String> {
        Err(unsupported())
    }

    pub(super) fn list() -> Vec<DownloadItem> {
        Vec::new()
    }

    pub(super) fn set_paused(_: &str, _: bool) -> Result<(), String> {
        Err(unsupported())
    }

    pub(super) fn remove(_: &str) -> Result<(), String> {
        Err(unsupported())
    }

    pub(super) fn renew(_: &str, _: &str) -> Result<(), String> {
        Err(unsupported())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn download_state_from_name_unknown_is_queued() {
        let items: Vec<DownloadItem> = serde_json::from_str(
            r#"[{"id":"a","state":"done","percent":100},{"id":"b","state":"restarting"},{"id":"c"}]"#,
        )
        .unwrap();
        let states: Vec<_> = items.iter().map(|d| d.state).collect();
        assert_eq!(
            states,
            [
                DownloadState::Done,
                DownloadState::Queued,
                DownloadState::Queued
            ]
        );
        assert_eq!(
            serde_json::to_value(DownloadState::Removing).unwrap(),
            "removing"
        );
        // One entry written by Java: this episode and whether renewal is awaited
        let item: DownloadItem = serde_json::from_str(
            r#"{"id":"a","media":{"url":"https://a.com/x","headers":{},"key":"fid","connections":4,"renewable":true},"renew":true}"#,
        )
        .unwrap();
        assert!(item.renew && item.media.transfers() && item.media.key == "fid");
        // An unreadable entry is skipped on its own
        let items = parse_list(
            r#"[{"id":"old","media":{}},{"id":"b","media":{"url":"https://a.com/1.m3u8"}}]"#,
        );
        assert_eq!(
            items.iter().map(|d| d.id.as_str()).collect::<Vec<_>>(),
            ["b"]
        );
    }
}
