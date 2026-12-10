//! Global `media`: exposes [`crate::domain::naming::parse_name`] and [`crate::domain::naming::classify`]
//! to storage plugins (WebDAV, SMB, cloud drives).

use rquickjs::{Atom, Coerced, Ctx, Function, Object, Type, Value as JsValue};

use super::{js_error, plain_object};
use crate::domain::naming::{ShelfEntry, classify, parse_name};
use crate::i18n::tr;

const MAX_ENTRIES: usize = 20_000;

pub(super) fn install<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<()> {
    let media = Object::new(ctx.clone())?;
    media.set("parseName", Function::new(ctx.clone(), parse)?)?;
    media.set("classify", Function::new(ctx.clone(), shelve)?)?;
    ctx.globals().set("media", media)
}

fn parse<'js>(ctx: Ctx<'js>, name: Coerced<String>) -> rquickjs::Result<JsValue<'js>> {
    super::super::to_js(&ctx, &parse_name(&name.0))
}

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
    let keys = (
        Atom::from_str(ctx.clone(), "name")?,
        Atom::from_str(ctx.clone(), "dir")?,
        Atom::from_str(ctx.clone(), "size")?,
        Atom::from_str(ctx.clone(), "folder")?,
    );
    let mut parsed = Vec::with_capacity(len);
    for i in 0..len {
        parsed.push(entry_of(items.get(i)?, &keys));
    }
    super::super::to_js(&ctx, &classify(&folder.0, &parsed))
}

fn entry_of<'js>(
    value: JsValue<'js>,
    (a_name, a_dir, a_size, a_folder): &(Atom<'js>, Atom<'js>, Atom<'js>, Atom<'js>),
) -> ShelfEntry {
    let Some(obj) = plain_object(value) else {
        return ShelfEntry::default();
    };
    let str_of = |v: JsValue<'js>| {
        v.into_string()
            .and_then(|s| s.to_cstring().ok())
            .map(|c| c.as_str().to_owned())
    };
    let name = match obj.get::<_, JsValue>(a_name.clone()) {
        Ok(v) => match v.type_of() {
            Type::String => str_of(v).unwrap_or_default(),
            Type::Int => v.as_int().unwrap_or(0).to_string(),
            Type::Float => match v.as_float().filter(|f| f.is_finite()) {
                Some(f) if f.fract() == 0.0 && f.abs() <= ((1u64 << 53) - 1) as f64 => {
                    (f as i64).to_string()
                }
                Some(f) => f.to_string(),
                None => String::new(),
            },
            _ => String::new(),
        },
        Err(_) => String::new(),
    };
    let dir = obj
        .get::<_, JsValue>(a_dir.clone())
        .is_ok_and(|v| match v.type_of() {
            Type::Bool => v.as_bool().unwrap_or(false),
            Type::Null | Type::Undefined | Type::Uninitialized => false,
            Type::Int => v.as_int().unwrap_or(0) != 0,
            Type::Float => v.as_float().is_some_and(|f| f != 0.0 && !f.is_nan()),
            Type::String => str_of(v).is_some_and(|s| !s.is_empty()),
            _ => true,
        });
    let size = obj
        .get::<_, JsValue>(a_size.clone())
        .map_or(0, |v| match v.type_of() {
            Type::Int => v.as_int().filter(|&n| n > 0).map_or(0, |n| n as u64),
            Type::Float => v
                .as_float()
                .filter(|f| f.is_finite() && *f > 0.0)
                .map_or(0, |f| f as u64),
            Type::String => str_of(v)
                .and_then(|s| s.trim().parse::<u64>().ok())
                .unwrap_or(0),
            _ => 0,
        });
    let folder = obj
        .get::<_, JsValue>(a_folder.clone())
        .ok()
        .and_then(|v| match v.type_of() {
            Type::Int => v.as_int().and_then(|n| usize::try_from(n).ok()),
            Type::Float => v
                .as_float()
                .filter(|f| f.is_finite() && *f >= 0.0 && f.fract() == 0.0)
                .and_then(|f| usize::try_from(f as u64).ok()),
            _ => None,
        });
    ShelfEntry {
        name,
        dir,
        size,
        folder,
    }
}
