//! The NTV player nshm: registers the native component `ntv.player` (unified LGPL `libmpv` on
//! Android and Windows) and exports the offline download, casting, cover, backup-export, text, and
//! update modules.
//!
//! TSX declares the player with `nativeComponent("ntv.player")` (an empty view on platforms without
//! a backend) and uses casting and downloads through `import { Cast, Downloads } from "ntv-player"`;
//! `Update` downloads a new release and hands it to the system installer; `Texts` sets the language
//! of the texts the Rust crates and the player's Java side make.

use nsh_core::prelude::*;

mod backup_export;
mod cast;
mod covers;
mod downloads;
#[cfg(not(target_os = "android"))]
mod gateway;
mod i18n;
mod media;
/// Unified LGPL `libmpv` playback engine (platform-neutral core + per-platform FFI loader).
#[cfg_attr(
    not(any(target_os = "android", target_os = "windows")),
    allow(dead_code)
)]
mod mpv;
/// Reads files in an SMB share: over JNI to Java's `SmbDataSource` on Android (playback, downloads and the casting relay).
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
mod smb;
mod texts;
mod update;

pub use backup_export::{BackupExport, BackupExportResult};
pub use cast::{Cast, CastDevice, CastDevices, CastRequest, CastState, CastStatus};
pub use covers::{
    CoverExtractResult, CoverFetchResult, CoverHas, CoverLayer, CoverRequest, CoverSaveResult,
    Covers,
};
pub use downloads::{DownloadItem, DownloadState, DownloadTask, Downloads};
pub use media::PlayMedia;
pub use texts::Texts;
pub use update::{Update, UpdateState, UpdateStatus};

/// What is exported to TSX: `import { BackupExport, Cast, Covers, Downloads, Texts, Update } from "ntv-player"`.
#[native_module("ntv-player")]
fn native(registry: &mut Registry) {
    registry.module::<BackupExport>();
    registry.module::<Covers>();
    registry.module::<Downloads>();
    registry.module::<Cast>();
    registry.module::<Texts>();
    registry.module::<Update>();
}

/// Calls the static methods of the Java glue classes (used by downloads and casting).
#[cfg(target_os = "android")]
mod jvm;

#[cfg(target_os = "android")]
mod android;

#[cfg(target_os = "windows")]
mod windows;

/// The ad stripping rules (pure text processing): over JNI on Android for the player, downloads and the casting proxy.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
mod ads;

/// The native components on Android: the host NSH builds for the app registers them on every view.
#[native_components(android)]
fn components(components: &nsh::Components) {
    android::register(components);
}

/// The native components on Windows: the host NSH builds for the app registers them on every view.
#[native_components(windows)]
fn windows_components(components: &nsh_platform_windows::Components) {
    windows::register(components);
}
