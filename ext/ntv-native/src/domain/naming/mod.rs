//! Title recognition: recognizing videos from file and folder names (shared by storage-like playback sources — cloud drives, WebDAV, SMB — when finding videos, scanning the library and loading details).
//!
//! - [`parse_name`]: one name → title, aliases, year, season and episode, part, version ("4K 杜比视界") and whether it is an extra;
//!
//! Plugins call it through the host globals `media.parseName` and `media.classify` (infrastructure/script/host/media.rs),
//! so the rules are written once, here, and tested here.

mod classify;
mod parse;
mod words;

pub use classify::{ShelfEntry, classify};
pub use parse::parse_name;

#[cfg(test)]
mod classify_tests;
#[cfg(test)]
mod parse_tests;
