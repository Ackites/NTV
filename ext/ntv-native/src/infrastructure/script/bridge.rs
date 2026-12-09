//! Direct QuickJS `rquickjs::Value` <-> Rust bridge (`to_js`, `from_js`, and 1-pass `serde::Deserializer`).
//!
//! Eliminates `JSON.stringify` / `ctx.json_parse` / intermediate `serde_json::Value` DOM roundtrips
//! on plugin arguments, return values, and host API payloads.

use std::fmt;

use rquickjs::{Array, Atom, CaughtError, Ctx, Object, Type, Value as JsValue, function::This};
use serde::de::{
    self, DeserializeOwned, DeserializeSeed, Deserializer, EnumAccess, IntoDeserializer, MapAccess,
    SeqAccess, VariantAccess, Visitor,
};
use serde_json::{Map, Number, Value};

/// Maximum recursion depth for JS -> Rust conversion (guards against circular object graphs).
const MAX_DEPTH: usize = 128;

/// Maximum integer represented exactly as an IEEE-754 f64 (`Number.MAX_SAFE_INTEGER`).
const MAX_SAFE_INT_F64: f64 = ((1u64 << 53) - 1) as f64;

/// Converts a `serde_json::Value` directly into a QuickJS `Value` without JSON text serialization.
pub(crate) fn to_js<'js>(ctx: &Ctx<'js>, value: &Value) -> rquickjs::Result<JsValue<'js>> {
    match value {
        Value::Null => Ok(JsValue::new_null(ctx.clone())),
        Value::Bool(b) => Ok(JsValue::new_bool(ctx.clone(), *b)),
        Value::Number(n) => {
            if let Some(i) = n.as_i64()
                && let Ok(small) = i32::try_from(i)
            {
                return Ok(JsValue::new_int(ctx.clone(), small));
            }
            match n.as_f64() {
                Some(f) => Ok(JsValue::new_float(ctx.clone(), f)),
                None => Ok(JsValue::new_null(ctx.clone())),
            }
        }
        Value::String(s) => Ok(rquickjs::String::from_str(ctx.clone(), s)?.into_value()),
        Value::Array(items) => {
            let arr = Array::new(ctx.clone())?;
            for (i, item) in items.iter().enumerate() {
                arr.set(i, to_js(ctx, item)?)?;
            }
            Ok(arr.into_value())
        }
        Value::Object(map) => {
            let obj = Object::new(ctx.clone())?;
            for (k, v) in map {
                obj.set(k.as_str(), to_js(ctx, v)?)?;
            }
            Ok(obj.into_value())
        }
    }
}

/// Formats a QuickJS error, preserving the real JS exception message (e.g. from throwing getters).
fn format_js_err(ctx: &Ctx<'_>, err: rquickjs::Error) -> String {
    match CaughtError::from_error(ctx, err) {
        CaughtError::Exception(exc) => {
            let msg = exc.message().unwrap_or_default();
            match exc.get::<_, String>("name").ok().as_deref() {
                Some("Error") | None => msg,
                Some(name) => format!("{name}: {msg}"),
            }
        }
        CaughtError::Value(val) => val
            .as_string()
            .and_then(|s| s.to_string().ok())
            .unwrap_or_else(|| format!("{val:?}")),
        CaughtError::Error(e) => e.to_string(),
    }
}

/// If `obj` defines a callable `toJSON` method (such as `Date`), invokes `obj.toJSON("")` to match `JSON.stringify`.
fn invoke_to_json<'js>(
    ctx: &Ctx<'js>,
    obj: &Object<'js>,
    to_json_atom: &Atom<'js>,
) -> Result<Option<JsValue<'js>>, String> {
    let prop: JsValue<'js> = obj
        .get(to_json_atom.clone())
        .map_err(|e| format_js_err(ctx, e))?;
    if let Some(func) = prop.into_function() {
        let converted: JsValue<'js> = func
            .call((This(obj.clone()), ""))
            .map_err(|e| format_js_err(ctx, e))?;
        return Ok(Some(converted));
    }
    Ok(None)
}

/// Converts a QuickJS `Value` directly into a `serde_json::Value` without `JSON.stringify` or `serde_json::from_str`.
/// Follows JSON serialization semantics: invokes `toJSON()` (including `Date`), turns `undefined`, functions, and symbols
/// into `null` at top level / in arrays and omits them as object properties, maps `NaN` / `±Infinity` to `null`, and rejects `BigInt` / cycles.
pub(crate) fn from_js<'js>(ctx: &Ctx<'js>, value: JsValue<'js>) -> Result<Value, String> {
    let to_json_atom = Atom::from_str(ctx.clone(), "toJSON").map_err(|e| format_js_err(ctx, e))?;
    from_js_depth(ctx, value, &to_json_atom, 0)
}

fn from_js_depth<'js>(
    ctx: &Ctx<'js>,
    value: JsValue<'js>,
    to_json_atom: &Atom<'js>,
    depth: usize,
) -> Result<Value, String> {
    if depth > MAX_DEPTH {
        return Err("value exceeds maximum nesting depth".to_owned());
    }
    match value.type_of() {
        Type::Uninitialized
        | Type::Undefined
        | Type::Null
        | Type::Symbol
        | Type::Function
        | Type::Constructor
        | Type::Module => Ok(Value::Null),
        Type::BigInt => Err("cannot serialize BigInt to JSON".to_owned()),
        Type::Bool => Ok(Value::Bool(value.as_bool().unwrap_or(false))),
        Type::Int => Ok(Value::Number(Number::from(value.as_int().unwrap_or(0)))),
        Type::Float => Ok(float_to_json(value.as_float().unwrap_or(0.0))),
        Type::String => {
            let s = value
                .into_string()
                .ok_or_else(|| "expected string".to_owned())?
                .to_cstring()
                .map_err(|e| format_js_err(ctx, e))?;
            Ok(Value::String(s.as_str().to_owned()))
        }
        Type::Array => {
            let arr = value
                .into_array()
                .ok_or_else(|| "expected array".to_owned())?;
            let len = arr.len();
            let mut out = Vec::with_capacity(len);
            for i in 0..len {
                let item: JsValue<'js> = arr.get(i).map_err(|e| format_js_err(ctx, e))?;
                out.push(from_js_depth(ctx, item, to_json_atom, depth + 1)?);
            }
            Ok(Value::Array(out))
        }
        Type::Object | Type::Exception | Type::Promise | Type::Proxy | Type::Unknown => {
            let Some(obj) = value.into_object() else {
                return Ok(Value::Null);
            };
            if let Some(converted) = invoke_to_json(ctx, &obj, to_json_atom)? {
                return from_js_depth(ctx, converted, to_json_atom, depth + 1);
            }
            let mut map = Map::new();
            for prop in obj.props::<rquickjs::String<'js>, JsValue<'js>>() {
                let (key, val) = prop.map_err(|e| format_js_err(ctx, e))?;
                if is_omitted_in_object(val.type_of()) {
                    continue;
                }
                let k = key.to_cstring().map_err(|e| format_js_err(ctx, e))?;
                map.insert(
                    k.as_str().to_owned(),
                    from_js_depth(ctx, val, to_json_atom, depth + 1)?,
                );
            }
            Ok(Value::Object(map))
        }
    }
}

#[inline]
fn is_omitted_in_object(ty: Type) -> bool {
    matches!(
        ty,
        Type::Uninitialized | Type::Undefined | Type::Symbol | Type::Function | Type::Constructor
    )
}

#[inline]
fn float_to_json(f: f64) -> Value {
    if !f.is_finite() {
        return Value::Null;
    }
    if f.fract() == 0.0 && (-MAX_SAFE_INT_F64..=MAX_SAFE_INT_F64).contains(&f) {
        if f >= 0.0 {
            return Value::Number(Number::from(f as u64));
        }
        return Value::Number(Number::from(f as i64));
    }
    Number::from_f64(f).map_or(Value::Null, Value::Number)
}

// ---------- Direct 1-pass serde::Deserializer over rquickjs::Value ----------

/// Error produced while deserializing a QuickJS `Value` directly into a Rust type.
#[derive(Debug, Clone)]
pub(crate) struct DeError(String);

impl fmt::Display for DeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for DeError {}

impl de::Error for DeError {
    fn custom<T: fmt::Display>(msg: T) -> Self {
        Self(msg.to_string())
    }
}

/// Deserializes a QuickJS `Value` directly into `T` in a single pass without building a `serde_json::Value` DOM.
pub(crate) fn deserialize_js<'js, T: DeserializeOwned>(
    ctx: &Ctx<'js>,
    value: JsValue<'js>,
) -> Result<T, String> {
    let to_json_atom = Atom::from_str(ctx.clone(), "toJSON").map_err(|e| format_js_err(ctx, e))?;
    T::deserialize(JsDeserializer {
        ctx: ctx.clone(),
        to_json_atom,
        value,
        depth: 0,
    })
    .map_err(|e| e.0)
}

struct JsDeserializer<'js> {
    ctx: Ctx<'js>,
    to_json_atom: Atom<'js>,
    value: JsValue<'js>,
    depth: usize,
}

impl<'js> JsDeserializer<'js> {
    fn check_depth(&self) -> Result<(), DeError> {
        if self.depth > MAX_DEPTH {
            return Err(DeError("value exceeds maximum nesting depth".to_owned()));
        }
        Ok(())
    }

    /// Unwraps `toJSON()` methods (such as `Date`) before inspecting the value, bounded by `MAX_DEPTH`.
    fn resolve_to_json(mut self) -> Result<Self, DeError> {
        while matches!(
            self.value.type_of(),
            Type::Object | Type::Exception | Type::Promise | Type::Proxy | Type::Unknown
        ) {
            self.check_depth()?;
            let Some(obj) = self.value.as_object() else {
                break;
            };
            match invoke_to_json(&self.ctx, obj, &self.to_json_atom).map_err(DeError)? {
                Some(converted) => {
                    self.value = converted;
                    self.depth += 1;
                }
                None => break,
            }
        }
        Ok(self)
    }

    fn visit_number<'de, V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, DeError> {
        match self.value.type_of() {
            Type::Int => visitor.visit_i32(self.value.as_int().unwrap_or(0)),
            Type::Float => {
                let f = self.value.as_float().unwrap_or(0.0);
                if !f.is_finite() {
                    return visitor.visit_unit();
                }
                if f.fract() == 0.0 && (-MAX_SAFE_INT_F64..=MAX_SAFE_INT_F64).contains(&f) {
                    if f >= 0.0 {
                        return visitor.visit_u64(f as u64);
                    }
                    return visitor.visit_i64(f as i64);
                }
                visitor.visit_f64(f)
            }
            other => Err(DeError(format!("expected number, got {}", other.as_str()))),
        }
    }
}

impl<'de, 'js> Deserializer<'de> for JsDeserializer<'js> {
    type Error = DeError;

    fn deserialize_any<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Self::Error> {
        let this = self.resolve_to_json()?;
        this.check_depth()?;
        match this.value.type_of() {
            Type::Uninitialized
            | Type::Undefined
            | Type::Null
            | Type::Symbol
            | Type::Function
            | Type::Constructor
            | Type::Module => visitor.visit_unit(),
            Type::BigInt => Err(DeError("cannot deserialize BigInt".to_owned())),
            Type::Bool => visitor.visit_bool(this.value.as_bool().unwrap_or(false)),
            Type::Int | Type::Float => this.visit_number(visitor),
            Type::String => {
                let s = this
                    .value
                    .into_string()
                    .ok_or_else(|| DeError("expected string".to_owned()))?
                    .to_cstring()
                    .map_err(|e| DeError(format_js_err(&this.ctx, e)))?;
                visitor.visit_str(s.as_str())
            }
            Type::Array => {
                let arr = this
                    .value
                    .into_array()
                    .ok_or_else(|| DeError("expected array".to_owned()))?;
                let len = arr.len();
                visitor.visit_seq(JsSeqAccess {
                    ctx: this.ctx,
                    to_json_atom: this.to_json_atom,
                    arr,
                    index: 0,
                    len,
                    depth: this.depth + 1,
                })
            }
            Type::Object | Type::Exception | Type::Promise | Type::Proxy | Type::Unknown => {
                let Some(obj) = this.value.into_object() else {
                    return visitor.visit_unit();
                };
                visitor.visit_map(JsMapAccess::new(
                    this.ctx,
                    this.to_json_atom,
                    obj,
                    this.depth + 1,
                ))
            }
        }
    }

    fn deserialize_option<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Self::Error> {
        let this = self.resolve_to_json()?;
        match this.value.type_of() {
            Type::Uninitialized
            | Type::Undefined
            | Type::Null
            | Type::Symbol
            | Type::Function
            | Type::Constructor
            | Type::Module => visitor.visit_none(),
            Type::Float if !this.value.as_float().unwrap_or(0.0).is_finite() => {
                visitor.visit_none()
            }
            _ => visitor.visit_some(this),
        }
    }

    fn deserialize_newtype_struct<V: Visitor<'de>>(
        self,
        _name: &'static str,
        visitor: V,
    ) -> Result<V::Value, Self::Error> {
        visitor.visit_newtype_struct(self)
    }

    fn deserialize_enum<V: Visitor<'de>>(
        self,
        _name: &'static str,
        _variants: &'static [&'static str],
        visitor: V,
    ) -> Result<V::Value, Self::Error> {
        let this = self.resolve_to_json()?;
        this.check_depth()?;
        match this.value.type_of() {
            Type::String => {
                let s = this
                    .value
                    .into_string()
                    .ok_or_else(|| DeError("expected string".to_owned()))?
                    .to_cstring()
                    .map_err(|e| DeError(format_js_err(&this.ctx, e)))?;
                visitor.visit_enum(s.as_str().into_deserializer())
            }
            Type::Object => {
                let obj = this
                    .value
                    .into_object()
                    .ok_or_else(|| DeError("expected object".to_owned()))?;
                let mut found = None;
                for prop in obj.props::<rquickjs::String<'js>, JsValue<'js>>() {
                    let (key, val) = prop.map_err(|e| DeError(format_js_err(&this.ctx, e)))?;
                    if !is_omitted_in_object(val.type_of()) {
                        found = Some((key, val));
                        break;
                    }
                }
                let Some((key, val)) = found else {
                    return Err(DeError("expected non-empty enum object".to_owned()));
                };
                visitor.visit_enum(JsEnumAccess {
                    ctx: this.ctx,
                    to_json_atom: this.to_json_atom,
                    key,
                    val,
                    depth: this.depth + 1,
                })
            }
            other => Err(DeError(format!(
                "expected string or object for enum, got {}",
                other.as_str()
            ))),
        }
    }

    /// Skips unknown struct fields in O(1) without touching or allocating their JS contents.
    fn deserialize_ignored_any<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Self::Error> {
        visitor.visit_unit()
    }

    serde::forward_to_deserialize_any! {
        bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string
        bytes byte_buf unit unit_struct seq tuple tuple_struct map struct identifier
    }
}

struct JsSeqAccess<'js> {
    ctx: Ctx<'js>,
    to_json_atom: Atom<'js>,
    arr: Array<'js>,
    index: usize,
    len: usize,
    depth: usize,
}

impl<'de, 'js> SeqAccess<'de> for JsSeqAccess<'js> {
    type Error = DeError;

    fn next_element_seed<T: DeserializeSeed<'de>>(
        &mut self,
        seed: T,
    ) -> Result<Option<T::Value>, Self::Error> {
        if self.index >= self.len {
            return Ok(None);
        }
        let val: JsValue<'js> = self
            .arr
            .get(self.index)
            .map_err(|e| DeError(format_js_err(&self.ctx, e)))?;
        self.index += 1;
        seed.deserialize(JsDeserializer {
            ctx: self.ctx.clone(),
            to_json_atom: self.to_json_atom.clone(),
            value: val,
            depth: self.depth,
        })
        .map(Some)
    }

    fn size_hint(&self) -> Option<usize> {
        Some(self.len.saturating_sub(self.index))
    }
}

struct JsMapAccess<'js> {
    ctx: Ctx<'js>,
    to_json_atom: Atom<'js>,
    iter: rquickjs::object::ObjectIter<'js, rquickjs::String<'js>, JsValue<'js>>,
    next_val: Option<JsValue<'js>>,
    depth: usize,
}

impl<'js> JsMapAccess<'js> {
    fn new(ctx: Ctx<'js>, to_json_atom: Atom<'js>, obj: Object<'js>, depth: usize) -> Self {
        Self {
            ctx,
            to_json_atom,
            iter: obj.props::<rquickjs::String<'js>, JsValue<'js>>(),
            next_val: None,
            depth,
        }
    }
}

impl<'de, 'js> MapAccess<'de> for JsMapAccess<'js> {
    type Error = DeError;

    fn next_key_seed<K: DeserializeSeed<'de>>(
        &mut self,
        seed: K,
    ) -> Result<Option<K::Value>, Self::Error> {
        for prop in self.iter.by_ref() {
            let (key, val) = prop.map_err(|e| DeError(format_js_err(&self.ctx, e)))?;
            if is_omitted_in_object(val.type_of()) {
                continue;
            }
            self.next_val = Some(val);
            return seed
                .deserialize(JsKeyDeserializer(&self.ctx, key))
                .map(Some);
        }
        Ok(None)
    }

    fn next_value_seed<V: DeserializeSeed<'de>>(
        &mut self,
        seed: V,
    ) -> Result<V::Value, Self::Error> {
        let val = self
            .next_val
            .take()
            .ok_or_else(|| DeError("missing map value".to_owned()))?;
        seed.deserialize(JsDeserializer {
            ctx: self.ctx.clone(),
            to_json_atom: self.to_json_atom.clone(),
            value: val,
            depth: self.depth,
        })
    }
}

/// Zero-allocation field-name deserializer borrowing QuickJS's C string buffer directly.
struct JsKeyDeserializer<'a, 'js>(&'a Ctx<'js>, rquickjs::String<'js>);

impl<'de, 'js> Deserializer<'de> for JsKeyDeserializer<'_, 'js> {
    type Error = DeError;

    fn deserialize_any<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Self::Error> {
        let cstr = self
            .1
            .to_cstring()
            .map_err(|e| DeError(format_js_err(self.0, e)))?;
        visitor.visit_str(cstr.as_str())
    }

    serde::forward_to_deserialize_any! {
        bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string
        bytes byte_buf option unit unit_struct newtype_struct seq tuple
        tuple_struct map struct enum identifier ignored_any
    }
}

struct JsEnumAccess<'js> {
    ctx: Ctx<'js>,
    to_json_atom: Atom<'js>,
    key: rquickjs::String<'js>,
    val: JsValue<'js>,
    depth: usize,
}

impl<'de, 'js> EnumAccess<'de> for JsEnumAccess<'js> {
    type Error = DeError;
    type Variant = JsDeserializer<'js>;

    fn variant_seed<V: DeserializeSeed<'de>>(
        self,
        seed: V,
    ) -> Result<(V::Value, Self::Variant), Self::Error> {
        let variant = seed.deserialize(JsKeyDeserializer(&self.ctx, self.key))?;
        Ok((
            variant,
            JsDeserializer {
                ctx: self.ctx,
                to_json_atom: self.to_json_atom,
                value: self.val,
                depth: self.depth,
            },
        ))
    }
}

impl<'de, 'js> VariantAccess<'de> for JsDeserializer<'js> {
    type Error = DeError;

    fn unit_variant(self) -> Result<(), Self::Error> {
        Ok(())
    }

    fn newtype_variant_seed<T: DeserializeSeed<'de>>(
        self,
        seed: T,
    ) -> Result<T::Value, Self::Error> {
        seed.deserialize(self)
    }

    fn tuple_variant<V: Visitor<'de>>(
        self,
        _len: usize,
        visitor: V,
    ) -> Result<V::Value, Self::Error> {
        self.deserialize_seq(visitor)
    }

    fn struct_variant<V: Visitor<'de>>(
        self,
        _fields: &'static [&'static str],
        visitor: V,
    ) -> Result<V::Value, Self::Error> {
        self.deserialize_map(visitor)
    }
}
