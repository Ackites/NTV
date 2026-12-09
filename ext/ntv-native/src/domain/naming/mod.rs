//! Title recognition: recognizing videos from file and folder names (shared by storage-like playback sources — cloud drives, WebDAV, SMB — when finding videos, scanning the library and loading details).
//!
//! - [`parse_name`]: one name → title, aliases, year, season and episode, part, version ("4K 杜比视界") and whether it is an extra;
//! - [`classify`]: one directory level → the recognized videos (several versions of a movie, a series' episodes, season folders, Blu-ray discs) and the subdirectories to descend into,
//!   with the subtitle files in the directory paired with each video (subtitles, their names and languages coming from subtitle_label).
//!
//! Plugins call it through the host globals `media.parseName` and `media.classify` (infrastructure/script/host/media.rs),
//! so the rules are written once, here, and tested here.

mod classify;
mod parse;
mod subtitle_label;
mod subtitles;
mod words;

pub use classify::{Shelf, ShelfEntry, Work, WorkFile, WorkKind, WorkLine, classify};
pub use parse::{ParsedName, parse_name};
pub use subtitles::{SubtitleFormat, WorkSubtitle};

#[cfg(test)]
mod classify_tests;
#[cfg(test)]
mod parse_tests;
#[cfg(test)]
mod subtitles_tests;
