//! The global `media`: recognizing videos from file and folder names (the rules are in [`crate::domain::naming`]), for storage-like playback sources
//! such as cloud drives, WebDAV and SMB when finding videos, scanning the library and loading details, with one set of rules shared by all plugins.
//!
//! | Function | Description |
//! |---|---|
//! | `parseName(name)` | One name → `{ title, aliases, year, season, episode, part, version, extra, video }`; `title` is an empty string when none can be recognized |
//! | `classify(folder, entries)` | One directory level → `{ works, folders, subtitleFolders }`: `entries` is `[{ name, dir?, size?, folder? }]` where `folder` is this directory's name (an empty string for the root); `works` are the recognized videos (several versions as separate lines, episodes, season folders, Blu-ray discs, each video carrying its paired subtitles), `folders` are the subdirectories to descend into and `subtitleFolders` are the indices in `entries` of the subtitle folders; a file inside a subtitle folder writes `folder` (that folder's index) |
//!
//! It only computes: it goes online for nothing and touches no files.

use rquickjs::{Coerced, Ctx, Function, Object, Value as JsValue};
use serde_json::Value;

use super::js_error;
use crate::domain::naming::{ShelfEntry, classify, parse_name};
use crate::i18n::tr;
use crate::infrastructure::script::{from_js, to_js};

/// At most this many entries are classified at once (listings are capped too; this guards against a broken script passing in a huge array).
const MAX_ENTRIES: usize = 20_000;

pub(super) fn install<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<()> {
    let media = Object::new(ctx.clone())?;
    media.set("parseName", Function::new(ctx.clone(), parse)?)?;
    media.set("classify", Function::new(ctx.clone(), shelve)?)?;
    ctx.globals().set("media", media)
}

/// `media.parseName(name)`.
fn parse<'js>(ctx: Ctx<'js>, name: Coerced<String>) -> rquickjs::Result<JsValue<'js>> {
    let parsed =
        serde_json::to_value(parse_name(&name.0)).map_err(|e| js_error(&ctx, e.to_string()))?;
    to_js(&ctx, &parsed)
}

/// `media.classify(folder, entries)`.
fn shelve<'js>(
    ctx: Ctx<'js>,
    folder: Coerced<String>,
    entries: JsValue<'js>,
) -> rquickjs::Result<JsValue<'js>> {
    let Value::Array(items) = from_js(&ctx, entries).map_err(|e| js_error(&ctx, e))? else {
        return Err(js_error(&ctx, tr!("host.classify_usage")));
    };
    if items.len() > MAX_ENTRIES {
        return Err(js_error(
            &ctx,
            tr!(
                "host.classify_count",
                count = items.len(),
                max = MAX_ENTRIES
            ),
        ));
    }
    let entries: Vec<ShelfEntry> = items.iter().map(entry_of).collect();
    let shelf = serde_json::to_value(classify(&folder.0, &entries))
        .map_err(|e| js_error(&ctx, e.to_string()))?;
    to_js(&ctx, &shelf)
}

/// One entry: the name (an empty string when absent, so nothing is recognized), whether it is a directory (any truthy value), the size (a number or numeric string, 0 otherwise)
/// and the subtitle folder it is in (a non-negative integer index; anything else counts as not written).
fn entry_of(value: &Value) -> ShelfEntry {
    let name = match value.get("name") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    };
    let dir = match value.get("dir") {
        Some(Value::Bool(b)) => *b,
        Some(Value::Null) | None => false,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    };
    let size = match value.get("size") {
        Some(Value::Number(n)) => n
            .as_f64()
            .filter(|f| f.is_finite() && *f > 0.0)
            .map_or(0, |f| f as u64),
        Some(Value::String(s)) => s.trim().parse().unwrap_or(0),
        _ => 0,
    };
    let folder = value
        .get("folder")
        .and_then(Value::as_u64)
        .and_then(|n| usize::try_from(n).ok());
    ShelfEntry {
        name,
        dir,
        size,
        folder,
    }
}
