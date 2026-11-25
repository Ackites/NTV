//!

use nsh_core::prelude::*;

#[native_module("ntv-player")]
fn native(_registry: &mut Registry) {}

#[cfg(target_os = "android")]
mod android;

#[cfg(any(target_os = "android", test))]
mod ads;

/// The native components on Android: the host NSH builds for the app registers them on every view.
#[native_components(android)]
fn components(components: &nsh::Components) {
    android::register(components);
}
