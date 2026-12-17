//! Theme (the `theme` extension point): the plugin gives the appearance, colors, radii and glass material and the framework applies them to its design system.
//!
//! - `appearance`: dark (the default) or light: it decides which palette of `theme.json` is the base and how light or dark the status bar and system controls are;
//! - `colors`: the colors of the design tokens, overriding the same-named entries of that palette, such as `highlight` and `glass`;
//! - `shape`: the radii (points): `radius` for cards, inputs, landscape cards and category tiles, `artworkRadius` for posters and stills;
//! - `glass`: the native glass material behind floating controls (the bottom navigation, the back button, tablet search bar):
//!   `effect` selects native Liquid Glass (`"clear"` by default, `"regular"`, or `"none"` for plain frosted blur), `interactive` enables press response on
//!   Android 13+ / iOS 26+ / macOS 27+, `tint` optionally tints the native glass (`#rgb`/`#rgba`/`#rrggbb`/`#rrggbbaa`), and `blur` sets the paired
//!   `backdropFilter` blur radius used as fallback on earlier Android versions and desktop platforms.

use std::collections::BTreeMap;

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

/// The blur radius limit (points).
const MAX_BLUR: f64 = 64.0;
/// The default blur radius (points): the fallback blur radius for frosted glass and pre-API-33 / desktop platforms.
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

/// Native glass material drawn behind floating controls (maps directly to NSH `glassEffect`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum GlassEffect {
    /// Plain frosted `backdropFilter` blur only (no native Liquid Glass).
    None,
    /// Standard frosted Liquid Glass material.
    Regular,
    /// Clear translucent Liquid Glass material (the default).
    #[default]
    Clear,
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

/// The native glass material configuration.
#[derive(Debug, Clone, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GlassSpec {
    /// Native Liquid Glass variant (`"clear"` by default, `"regular"`, or `"none"` for plain frosted blur).
    #[serde(default, deserialize_with = "glass_effect")]
    pub effect: GlassEffect,
    /// Whether interactive controls react to presses on native Liquid Glass platforms (true by default).
    #[serde(default = "default_interactive")]
    pub interactive: bool,
    /// Optional hex tint color (`#rgb`/`#rgba`/`#rrggbb`/`#rrggbbaa`) passed to `glassTintColor`; omitted uses the native default.
    #[serde(default)]
    pub tint: Option<String>,
    /// The paired `backdropFilter` blur radius (points), 0 to 64; used when `effect` is `"none"` or as fallback on earlier Android versions and desktop.
    #[serde(default = "default_blur")]
    pub blur: f64,
}

impl Default for GlassSpec {
    fn default() -> Self {
        Self {
            effect: GlassEffect::Clear,
            interactive: true,
            tint: None,
            blur: DEFAULT_BLUR,
        }
    }
}

fn default_blur() -> f64 {
    DEFAULT_BLUR
}

fn default_interactive() -> bool {
    true
}

impl ThemeSpec {
    /// Normalizes the theme a plugin returned: unrecognized color entries and invalid glass tints are dropped individually,
    /// and the blur radius and corner radii are clamped to valid ranges.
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
        glass.tint = glass
            .tint
            .take()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| hex_color(s));
        self
    }
}

/// The appearance: only `"light"` counts, anything else (omitted, misspelled) is dark, so a theme is never invalidated by it.
fn appearance<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Appearance, D::Error> {
    Ok(match serde_json::Value::deserialize(d)? {
        serde_json::Value::String(s) if s.trim().eq_ignore_ascii_case("light") => Appearance::Light,
        _ => Appearance::Dark,
    })
}

/// Native glass effect: `"none"`, `"regular"`, or `"clear"` (default on omitted or unrecognized values).
fn glass_effect<'de, D: serde::Deserializer<'de>>(d: D) -> Result<GlassEffect, D::Error> {
    Ok(match serde_json::Value::deserialize(d)? {
        serde_json::Value::String(s) => match s.trim().to_ascii_lowercase().as_str() {
            "none" => GlassEffect::None,
            "regular" => GlassEffect::Regular,
            "clear" => GlassEffect::Clear,
            _ => GlassEffect::Clear,
        },
        _ => GlassEffect::Clear,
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
            "glass": { "effect": "regular", "interactive": false, "tint": " #30D15833 ", "blur": 999 },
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
        assert_eq!(t.glass.effect, GlassEffect::Regular);
        assert!(!t.glass.interactive);
        assert_eq!(t.glass.tint.as_deref(), Some("#30d15833"));
        assert_eq!(t.glass.blur, 64.0);
        assert_eq!(t.appearance, Appearance::Light);
        assert_eq!(
            (t.shape.radius, t.shape.artwork_radius),
            (Some(24.0), Some(0.0))
        );
        // Nothing written: native clear interactive Liquid Glass by default
        let empty = serde_json::from_value::<ThemeSpec>(json!({}))
            .unwrap()
            .normalize();
        assert_eq!(empty.glass, GlassSpec::default());
        assert_eq!(
            (empty.appearance, empty.shape),
            (Appearance::Dark, ShapeSpec::default())
        );
        // Invalid tint and unrecognized effect/appearance normalize cleanly
        let odd = serde_json::from_value::<ThemeSpec>(json!({
            "appearance": "Sepia",
            "glass": { "effect": "crystal", "tint": "rgb(1,2,3)" }
        }))
        .unwrap()
        .normalize();
        assert_eq!(odd.appearance, Appearance::Dark);
        assert_eq!(odd.glass.effect, GlassEffect::Clear);
        assert_eq!(odd.glass.tint, None);
    }
}
