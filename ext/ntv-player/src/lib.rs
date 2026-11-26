//!
//! TSX declares the player with `nativeComponent("ntv.player")` (an empty view on other platforms)

use nsh_core::prelude::*;

mod downloads;

pub use downloads::{DownloadItem, DownloadTask, Downloads};

#[native_module("ntv-player")]
fn native(registry: &mut Registry) {
    registry.module::<Downloads>();
}

/// Calls the static methods of the Java glue classes (used by downloads and casting).
#[cfg(target_os = "android")]
mod jvm;

#[cfg(target_os = "android")]
mod android;

#[cfg(any(target_os = "android", test))]
mod ads;

/// The native components on Android: the host NSH builds for the app registers them on every view.
#[native_components(android)]
fn components(components: &nsh::Components) {
    android::register(components);
}
