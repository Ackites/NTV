//! The language of the app's texts outside TS: the Rust crates' (ntv-i18n) and, on Android, the player's Java side's.

use nsh_core::prelude::*;

/// What TS calls at start and whenever the language it shows changes.
#[module]
pub struct Texts;

#[module]
impl Texts {
    /// Makes the texts in `language` from now on (`en`, `zh` or a tag of either; English for any other): the Rust crates' and, on
    /// Android, the Java side's, which gets this crate's texts in that language (notifications, codec and track names, the reasons of
    /// disc and decoder failures) and keeps them for processes started without the UI.
    pub fn set_language(language: String) {
        ntv_i18n::set_language(ntv_i18n::Language::from_tag(&language));
        #[cfg(target_os = "windows")]
        crate::windows::record_engine_dirs(nsh_core::cache_dir(), nsh_core::data_dir());
        #[cfg(target_os = "android")]
        hand_over();
    }
}

/// Hands this crate's texts in the current language to Java (`NtvInit.texts`).
#[cfg(target_os = "android")]
fn hand_over() {
    use crate::jvm::{Arg, call_static};

    let texts: serde_json::Map<String, serde_json::Value> = crate::i18n::TEXTS
        .entries(ntv_i18n::language())
        .map(|(key, text)| (key.to_owned(), serde_json::Value::from(text)))
        .collect();
    let json = serde_json::Value::Object(texts).to_string();
    if let Err(e) = call_static(
        "com.ntv.player.NtvInit",
        "texts",
        "(Ljava/lang/String;)V",
        &[Arg::Str(&json)],
    ) {
        log::warn!("ntv.player: handing the texts to Java failed: {e}");
    }
}
