//! The global `i18n`: the language the app shows, for a plugin's own texts and requests.
//!
//! | Name | Description |
//! |---|---|
//! | `i18n.language` | `"en"` or `"zh"`: the language the call runs in, the one the page that made it shows (`PluginRef.language`) |
//! | `i18n.pick(texts)` | The text for it out of `{ en, zh }`, else the English one, else the first given: `i18n.pick({ en: "Not found", zh: "没有找到" })` |

use rquickjs::{Ctx, Exception, Function, Object, Value as JsValue};

use crate::i18n::tr;

pub(super) fn install<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<()> {
    // One language for the whole call, so i18n.language and pick never disagree
    let language = ntv_i18n::language().code();
    let i18n = Object::new(ctx.clone())?;
    i18n.set("language", language)?;
    i18n.set(
        "pick",
        Function::new(ctx.clone(), move |ctx, texts| pick(ctx, texts, language))?,
    )?;
    ctx.globals().set("i18n", i18n)
}

/// `i18n.pick(texts)`: `texts[language]`, else `texts.en`, else the first value; a TypeError for anything but an object.
fn pick<'js>(ctx: Ctx<'js>, texts: JsValue<'js>, language: &str) -> rquickjs::Result<JsValue<'js>> {
    let Some(texts) = texts.as_object() else {
        return Err(Exception::throw_type(&ctx, &tr!("host.pick_usage")));
    };
    for key in [language, "en"] {
        let value: JsValue = texts.get(key)?;
        if !value.is_undefined() {
            return Ok(value);
        }
    }
    match texts.props::<String, JsValue>().next() {
        Some(entry) => Ok(entry?.1),
        None => Ok(JsValue::new_undefined(ctx)),
    }
}
