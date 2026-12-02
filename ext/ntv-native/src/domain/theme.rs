//! Theme (the `theme` extension point): the plugin gives the appearance, colors, radii and glass material and the framework applies them to its design system.
//!
//! - `appearance`: dark (the default) or light: it decides which palette of `theme.json` is the base and how light or dark the status bar and system controls are;
//! - `colors`: the colors of the design tokens, overriding the same-named entries of that palette, such as `highlight` and `glass`;
//! - `shape`: the radii (points): `radius` for cards, inputs, landscape cards and category tiles, `artworkRadius` for posters and stills;
//! - `glass`: the material behind the controls floating over content (the bottom navigation, the back button, the play button):
//!   `blur` is the backdrop blur radius (frosted glass by default) and `shader` a WGSL shader (defining `fn shade(uv: vec2f) -> vec4f`,
//!   able to read the backdrop with `sample_backdrop(uv)` for Liquid Glass refraction and highlights), `uniforms` being the values of its `struct Uniforms`.
//!   When the shader does not compile (it is checked when the theme is taken) or the device does not support shaders the framework falls back to the blur.

use std::collections::BTreeMap;

use nsh_core::{JsonValue, prelude::*};
use serde::{Deserialize, Serialize};

/// The shader source limit (the same as nsh's).
const MAX_SHADER_BYTES: usize = 64 * 1024;
/// The blur radius limit (points).
const MAX_BLUR: f64 = 64.0;
/// The default blur radius (points): the same as the framework's own frosted glass.
const DEFAULT_BLUR: f64 = 24.0;
/// The radius limit (points).
const MAX_RADIUS: f64 = 24.0;

/// Dark or light.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Appearance {
    /// Dark (the default).
    #[default]
    Dark,
    /// Light.
    Light,
}

/// The radii (points); the app's own are used when omitted.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShapeSpec {
    /// The radius of cards, inputs, landscape still cards and category tiles, 0 to 24.
    #[serde(default)]
    pub radius: Option<f64>,
    /// The radius of posters and stills, 0 to 24.
    #[serde(default)]
    pub artwork_radius: Option<f64>,
}

/// One theme.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemeSpec {
    /// Dark or light; dark when omitted or unrecognized.
    #[serde(default, deserialize_with = "appearance")]
    pub appearance: Appearance,
    /// Token name → color (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`).
    #[serde(default)]
    pub colors: BTreeMap<String, String>,
    /// The radii.
    #[serde(default)]
    pub shape: ShapeSpec,
    /// The glass material.
    #[serde(default)]
    pub glass: GlassSpec,
}

/// The glass material.
#[derive(Debug, Clone, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GlassSpec {
    /// The backdrop blur radius (points), 0 to 64; also the fallback when a shader is unavailable.
    #[serde(default = "default_blur")]
    pub blur: f64,
    /// The WGSL shader source; only the blur is used without it.
    #[serde(default)]
    pub shader: Option<String>,
    /// The values of the shader's `struct Uniforms` (numbers, color strings, number arrays) by name.
    #[serde(default)]
    pub uniforms: JsonValue,
}

impl Default for GlassSpec {
    fn default() -> Self {
        Self {
            blur: DEFAULT_BLUR,
            shader: None,
            uniforms: JsonValue::Null,
        }
    }
}

fn default_blur() -> f64 {
    DEFAULT_BLUR
}

impl ThemeSpec {
    /// Normalizes the theme a plugin returned: unrecognized color entries are dropped on their own, the blur radius and radii are clamped, an oversized shader is dropped and `uniforms` must be an object.
    pub fn normalize(mut self) -> Self {
        let radius = |r: Option<f64>| {
            r.filter(|r| r.is_finite())
                .map(|r| r.clamp(0.0, MAX_RADIUS))
        };
        self.shape.radius = radius(self.shape.radius);
        self.shape.artwork_radius = radius(self.shape.artwork_radius);
        self.colors = std::mem::take(&mut self.colors)
            .into_iter()
            .filter_map(|(name, value)| {
                let (name, value) = (name.trim().to_owned(), value.trim().to_ascii_lowercase());
                (token_name(&name) && hex_color(&value)).then_some((name, value))
            })
            .collect();
        let glass = &mut self.glass;
        glass.blur = if glass.blur.is_finite() {
            glass.blur.clamp(0.0, MAX_BLUR)
        } else {
            DEFAULT_BLUR
        };
        glass.shader = glass
            .shader
            .take()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty() && s.len() <= MAX_SHADER_BYTES);
        if !glass.uniforms.is_object() {
            glass.uniforms = JsonValue::Null;
        }
        self
    }
}

/// The appearance: only `"light"` counts, anything else (omitted, misspelled) is dark, so a theme is never invalidated by it.
fn appearance<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Appearance, D::Error> {
    Ok(match serde_json::Value::deserialize(d)? {
        serde_json::Value::String(s) if s.trim() == "light" => Appearance::Light,
        _ => Appearance::Dark,
    })
}

/// A token name: starts with a lowercase letter, then lowercase letters, digits and `-`.
fn token_name(name: &str) -> bool {
    name.chars().next().is_some_and(|c| c.is_ascii_lowercase())
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn hex_color(value: &str) -> bool {
    value.strip_prefix('#').is_some_and(|hex| {
        matches!(hex.len(), 3 | 4 | 6 | 8) && hex.chars().all(|c| c.is_ascii_hexdigit())
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn normalizes_theme() {
        let raw = json!({
            "colors": { "highlight": " #FF9500 ", "Bad": "#fff", "glass": "rgba(0,0,0,.5)", "tile-red": "#f00a" },
            "glass": { "blur": 999, "shader": " fn shade(uv: vec2f) -> vec4f { return vec4f(1.0); } ", "uniforms": [1, 2] },
            "appearance": "light",
            "shape": { "radius": 40, "artworkRadius": -3 },
        });
        let t = serde_json::from_value::<ThemeSpec>(raw)
            .unwrap()
            .normalize();
        assert_eq!(
            t.colors,
            BTreeMap::from([
                ("highlight".to_owned(), "#ff9500".to_owned()),
                ("tile-red".to_owned(), "#f00a".to_owned())
            ])
        );
        assert_eq!(t.glass.blur, 64.0);
        assert!(t.glass.shader.as_deref().unwrap().starts_with("fn shade"));
        assert_eq!(t.glass.uniforms, JsonValue::Null);
        assert_eq!(t.appearance, Appearance::Light);
        assert_eq!(
            (t.shape.radius, t.shape.artwork_radius),
            (Some(24.0), Some(0.0))
        );
        // Nothing written: frosted glass by default
        let empty = serde_json::from_value::<ThemeSpec>(json!({}))
            .unwrap()
            .normalize();
        assert_eq!(empty.glass, GlassSpec::default());
        assert_eq!(
            (empty.appearance, empty.shape),
            (Appearance::Dark, ShapeSpec::default())
        );
        let odd = serde_json::from_value::<ThemeSpec>(json!({ "appearance": "Sepia" })).unwrap();
        assert_eq!(odd.appearance, Appearance::Dark);
    }
}
