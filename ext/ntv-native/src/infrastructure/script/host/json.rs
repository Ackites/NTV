
use boa_engine::{
    Context, JsArgs, JsNativeError, JsObject, JsResult, JsValue, NativeFunction, js_string,
    property::PropertyDescriptor,
};

pub(super) fn install(context: &mut Context) -> JsResult<()> {
    let missing = || JsNativeError::typ().with_message("脚本环境没有 JSON.parse");
    let json = context
        .global_object()
        .get(js_string!("JSON"), context)?
        .as_object()
        .ok_or_else(missing)?;
    let original = json
        .get(js_string!("parse"), context)?
        .as_object()
        .ok_or_else(missing)?;
    let parse = NativeFunction::from_copy_closure_with_captures(parse, original)
        .to_js_function(context.realm());
    json.define_property_or_throw(
        js_string!("parse"),
        PropertyDescriptor::builder()
            .value(parse)
            .writable(true)
            .enumerable(false)
            .configurable(true),
        context,
    )?;
    Ok(())
}

fn parse(
    this: &JsValue,
    args: &[JsValue],
    original: &JsObject,
    context: &mut Context,
) -> JsResult<JsValue> {
    if args.get_or_undefined(1).is_callable() {
        return original.call(this, args, context);
    }
    let text = args
        .get_or_undefined(0)
        .to_string(context)?
        .to_std_string_escaped();
    let mut value: serde_json::Value = serde_json::from_str(&text)
        .map_err(|e| JsNativeError::syntax().with_message(format!("JSON 格式错误：{e}")))?;
    integral(&mut value);
    JsValue::from_json(&value, context)
}

fn integral(value: &mut serde_json::Value) {
    const MAX_SAFE: f64 = 9_007_199_254_740_992.0;
    match value {
        serde_json::Value::Number(n) if !n.is_i64() && !n.is_u64() => {
            if let Some(f) = n.as_f64()
                && f.fract() == 0.0
                && f.abs() <= MAX_SAFE
            {
                *value = serde_json::Value::from(f as i64);
            }
        }
        serde_json::Value::Array(items) => items.iter_mut().for_each(integral),
        serde_json::Value::Object(map) => map.values_mut().for_each(integral),
        _ => {}
    }
}
