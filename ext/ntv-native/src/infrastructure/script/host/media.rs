//! The global `media`: recognizing videos from file and folder names (the rules are in [`crate::domain::naming`]), for storage-like playback sources
//! such as cloud drives, WebDAV and SMB when finding videos, scanning the library and loading details, with one set of rules shared by all plugins.
//!
//! Reads input entries and builds `ParsedName` / `Shelf` JS objects directly with pre-interned QuickJS `Atom`s,
//! eliminating JSON serialization and parsing in both directions.

use rquickjs::{Array, Atom, Coerced, Ctx, Function, Object, Type, Value as JsValue};

use super::js_error;
use crate::domain::naming::{
    ParsedName, Shelf, ShelfEntry, SubtitleFormat, Work, WorkFile, WorkKind, WorkLine,
    WorkSubtitle, classify, parse_name,
};
use crate::i18n::tr;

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
    parsed_to_js(&ctx, parse_name(&name.0))
}

/// `media.classify(folder, entries)`.
fn shelve<'js>(
    ctx: Ctx<'js>,
    folder: Coerced<String>,
    entries: JsValue<'js>,
) -> rquickjs::Result<JsValue<'js>> {
    let Some(items) = entries.into_array() else {
        return Err(js_error(&ctx, tr!("host.classify_usage")));
    };
    let len = items.len();
    if len > MAX_ENTRIES {
        return Err(js_error(
            &ctx,
            tr!("host.classify_count", count = len, max = MAX_ENTRIES),
        ));
    }
    let a_name = Atom::from_str(ctx.clone(), "name")?;
    let a_dir = Atom::from_str(ctx.clone(), "dir")?;
    let a_size = Atom::from_str(ctx.clone(), "size")?;
    let a_folder = Atom::from_str(ctx.clone(), "folder")?;
    let mut parsed_entries = Vec::with_capacity(len);
    for i in 0..len {
        let item: JsValue<'js> = items.get(i)?;
        parsed_entries.push(entry_of(item, &a_name, &a_dir, &a_size, &a_folder));
    }
    let shelf = classify(&folder.0, &parsed_entries);
    shelf_to_js(&ctx, shelf)
}

/// Reads one `{ name, dir?, size?, folder? }` JS object directly without JSON conversion.
fn entry_of<'js>(
    value: JsValue<'js>,
    a_name: &Atom<'js>,
    a_dir: &Atom<'js>,
    a_size: &Atom<'js>,
    a_folder: &Atom<'js>,
) -> ShelfEntry {
    let Some(obj) = value.into_object().filter(|o| !o.is_array()) else {
        return ShelfEntry::default();
    };
    let name = match obj.get::<_, JsValue>(a_name.clone()) {
        Ok(v) => match v.type_of() {
            Type::String => v
                .into_string()
                .and_then(|s| s.to_cstring().ok())
                .map(|c| c.as_str().to_owned())
                .unwrap_or_default(),
            Type::Int => v.as_int().unwrap_or(0).to_string(),
            Type::Float => {
                let f = v.as_float().unwrap_or(0.0);
                if f.is_finite() {
                    if f.fract() == 0.0 && f.abs() <= ((1u64 << 53) - 1) as f64 {
                        (f as i64).to_string()
                    } else {
                        f.to_string()
                    }
                } else {
                    String::new()
                }
            }
            _ => String::new(),
        },
        Err(_) => String::new(),
    };
    let dir = match obj.get::<_, JsValue>(a_dir.clone()) {
        Ok(v) => match v.type_of() {
            Type::Bool => v.as_bool().unwrap_or(false),
            Type::Null | Type::Undefined | Type::Uninitialized => false,
            Type::Int => v.as_int().unwrap_or(0) != 0,
            Type::Float => v.as_float().is_some_and(|f| f != 0.0 && !f.is_nan()),
            Type::String => v
                .into_string()
                .and_then(|s| s.to_cstring().ok())
                .is_some_and(|c| !c.is_empty()),
            _ => true,
        },
        Err(_) => false,
    };
    let size = match obj.get::<_, JsValue>(a_size.clone()) {
        Ok(v) => match v.type_of() {
            Type::Int => v.as_int().filter(|&n| n > 0).map_or(0, |n| n as u64),
            Type::Float => v
                .as_float()
                .filter(|f| f.is_finite() && *f > 0.0)
                .map_or(0, |f| f as u64),
            Type::String => v
                .into_string()
                .and_then(|s| s.to_cstring().ok())
                .and_then(|c| c.as_str().trim().parse::<u64>().ok())
                .unwrap_or(0),
            _ => 0,
        },
        Err(_) => 0,
    };
    let folder = match obj.get::<_, JsValue>(a_folder.clone()) {
        Ok(v) => match v.type_of() {
            Type::Int => v.as_int().and_then(|n| usize::try_from(n).ok()),
            Type::Float => v
                .as_float()
                .filter(|f| f.is_finite() && *f >= 0.0 && f.fract() == 0.0)
                .and_then(|f| usize::try_from(f as u64).ok()),
            _ => None,
        },
        Err(_) => None,
    };
    ShelfEntry {
        name,
        dir,
        size,
        folder,
    }
}

fn opt_u32<'js>(ctx: &Ctx<'js>, v: Option<u32>) -> JsValue<'js> {
    match v {
        Some(n) => JsValue::new_int(ctx.clone(), n as i32),
        None => JsValue::new_null(ctx.clone()),
    }
}

fn opt_str_val<'js>(ctx: &Ctx<'js>, v: Option<&str>) -> rquickjs::Result<JsValue<'js>> {
    match v {
        Some(s) => Ok(rquickjs::String::from_str(ctx.clone(), s)?.into_value()),
        None => Ok(JsValue::new_null(ctx.clone())),
    }
}

fn parsed_to_js<'js>(ctx: &Ctx<'js>, p: ParsedName) -> rquickjs::Result<JsValue<'js>> {
    let obj = Object::new(ctx.clone())?;
    obj.set("title", p.title)?;
    let aliases = Array::new(ctx.clone())?;
    for (i, a) in p.aliases.into_iter().enumerate() {
        aliases.set(i, a)?;
    }
    obj.set("aliases", aliases)?;
    obj.set("year", opt_str_val(ctx, p.year.as_deref())?)?;
    obj.set("season", opt_u32(ctx, p.season))?;
    obj.set("episode", opt_u32(ctx, p.episode))?;
    obj.set("part", opt_u32(ctx, p.part))?;
    obj.set("version", p.version)?;
    obj.set("extra", p.extra)?;
    obj.set("video", p.video)?;
    Ok(obj.into_value())
}

struct ShelfAtoms<'js> {
    key: Atom<'js>,
    kind: Atom<'js>,
    title: Atom<'js>,
    aliases: Atom<'js>,
    year: Atom<'js>,
    season: Atom<'js>,
    folder: Atom<'js>,
    context: Atom<'js>,
    disc: Atom<'js>,
    lines: Atom<'js>,
    name: Atom<'js>,
    files: Atom<'js>,
    index: Atom<'js>,
    subtitles: Atom<'js>,
    format: Atom<'js>,
    language: Atom<'js>,
}

impl<'js> ShelfAtoms<'js> {
    fn new(ctx: &Ctx<'js>) -> rquickjs::Result<Self> {
        Ok(Self {
            key: Atom::from_str(ctx.clone(), "key")?,
            kind: Atom::from_str(ctx.clone(), "kind")?,
            title: Atom::from_str(ctx.clone(), "title")?,
            aliases: Atom::from_str(ctx.clone(), "aliases")?,
            year: Atom::from_str(ctx.clone(), "year")?,
            season: Atom::from_str(ctx.clone(), "season")?,
            folder: Atom::from_str(ctx.clone(), "folder")?,
            context: Atom::from_str(ctx.clone(), "context")?,
            disc: Atom::from_str(ctx.clone(), "disc")?,
            lines: Atom::from_str(ctx.clone(), "lines")?,
            name: Atom::from_str(ctx.clone(), "name")?,
            files: Atom::from_str(ctx.clone(), "files")?,
            index: Atom::from_str(ctx.clone(), "index")?,
            subtitles: Atom::from_str(ctx.clone(), "subtitles")?,
            format: Atom::from_str(ctx.clone(), "format")?,
            language: Atom::from_str(ctx.clone(), "language")?,
        })
    }
}

fn shelf_to_js<'js>(ctx: &Ctx<'js>, shelf: Shelf) -> rquickjs::Result<JsValue<'js>> {
    let atoms = ShelfAtoms::new(ctx)?;
    let works = Array::new(ctx.clone())?;
    for (i, w) in shelf.works.into_iter().enumerate() {
        works.set(i, work_to_js(ctx, w, &atoms)?)?;
    }
    let folders = Array::new(ctx.clone())?;
    for (i, f) in shelf.folders.into_iter().enumerate() {
        folders.set(i, f as i32)?;
    }
    let sub_folders = Array::new(ctx.clone())?;
    for (i, f) in shelf.subtitle_folders.into_iter().enumerate() {
        sub_folders.set(i, f as i32)?;
    }
    let out = Object::new(ctx.clone())?;
    out.set("works", works)?;
    out.set("folders", folders)?;
    out.set("subtitleFolders", sub_folders)?;
    Ok(out.into_value())
}

fn work_to_js<'js>(ctx: &Ctx<'js>, w: Work, a: &ShelfAtoms<'js>) -> rquickjs::Result<Object<'js>> {
    let obj = Object::new(ctx.clone())?;
    obj.set(a.key.clone(), w.key)?;
    let kind_str = match w.kind {
        WorkKind::Movie => "movie",
        WorkKind::Tv => "tv",
    };
    obj.set(a.kind.clone(), kind_str)?;
    obj.set(a.title.clone(), w.title)?;
    let aliases = Array::new(ctx.clone())?;
    for (i, al) in w.aliases.into_iter().enumerate() {
        aliases.set(i, al)?;
    }
    obj.set(a.aliases.clone(), aliases)?;
    obj.set(a.year.clone(), opt_str_val(ctx, w.year.as_deref())?)?;
    obj.set(a.season.clone(), opt_u32(ctx, w.season))?;
    if let Some(folder) = w.folder {
        obj.set(a.folder.clone(), folder as i32)?;
    }
    if let Some(context) = w.context {
        obj.set(a.context.clone(), context)?;
    }
    if w.disc {
        obj.set(a.disc.clone(), true)?;
    }
    let lines = Array::new(ctx.clone())?;
    for (i, l) in w.lines.into_iter().enumerate() {
        lines.set(i, line_to_js(ctx, l, a)?)?;
    }
    obj.set(a.lines.clone(), lines)?;
    Ok(obj)
}

fn line_to_js<'js>(
    ctx: &Ctx<'js>,
    l: WorkLine,
    a: &ShelfAtoms<'js>,
) -> rquickjs::Result<Object<'js>> {
    let obj = Object::new(ctx.clone())?;
    obj.set(a.name.clone(), l.name)?;
    let files = Array::new(ctx.clone())?;
    for (i, f) in l.files.into_iter().enumerate() {
        files.set(i, file_to_js(ctx, f, a)?)?;
    }
    obj.set(a.files.clone(), files)?;
    Ok(obj)
}

fn file_to_js<'js>(
    ctx: &Ctx<'js>,
    f: WorkFile,
    a: &ShelfAtoms<'js>,
) -> rquickjs::Result<Object<'js>> {
    let obj = Object::new(ctx.clone())?;
    obj.set(a.index.clone(), f.index as i32)?;
    obj.set(a.name.clone(), f.name)?;
    let subs = Array::new(ctx.clone())?;
    for (i, s) in f.subtitles.into_iter().enumerate() {
        subs.set(i, sub_to_js(ctx, s, a)?)?;
    }
    obj.set(a.subtitles.clone(), subs)?;
    Ok(obj)
}

fn sub_to_js<'js>(
    ctx: &Ctx<'js>,
    s: WorkSubtitle,
    a: &ShelfAtoms<'js>,
) -> rquickjs::Result<Object<'js>> {
    let obj = Object::new(ctx.clone())?;
    obj.set(a.index.clone(), s.index as i32)?;
    let fmt_str = match s.format {
        SubtitleFormat::Srt => "srt",
        SubtitleFormat::Ass => "ass",
        SubtitleFormat::Vtt => "vtt",
    };
    obj.set(a.format.clone(), fmt_str)?;
    if let Some(name) = s.name {
        obj.set(a.name.clone(), name)?;
    }
    if let Some(lang) = s.language {
        obj.set(a.language.clone(), lang)?;
    }
    Ok(obj)
}
