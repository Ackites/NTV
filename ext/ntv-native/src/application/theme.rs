//! The theme use cases (the `theme` extension point): fetching the colors, radii and native glass material a plugin gives,
//! normalizing them and handing them to the framework to apply.

use super::runtime::{self, PluginError, PluginRef};
use crate::{
    domain::{Capability, ThemeSpec},
    infrastructure::script::Services,
};

/// The theme `theme.get()` gave, normalized for the framework.
pub async fn theme(plugin: &PluginRef, services: Services) -> Result<ThemeSpec, PluginError> {
    Ok(
        runtime::call_typed::<ThemeSpec>(plugin, Capability::Theme, "get", &[], services)
            .await?
            .normalize(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        domain::{Appearance, GlassEffect},
        infrastructure::script::block_on,
        test_support::plugin,
    };

    #[test]
    fn fetches_and_normalizes_theme() {
        let p = plugin(
            "// ==NTVPlugin==\n// @id t\n// @name 橙\n// @version 1\n// @api 2\n// @provides theme\n// ==/NTVPlugin==\n\
             export const theme = { get() { return { colors: { highlight: \"#FF9500\", ring: \"red\" }, glass: { effect: \"regular\", interactive: false, tint: \"#FF950033\", blur: 12 } }; } };",
            &[],
        );
        let t = block_on(theme(&p, Services::offline())).unwrap();
        assert_eq!(t.colors.len(), 1);
        assert_eq!(t.colors["highlight"], "#ff9500");
        assert_eq!(t.glass.effect, GlassEffect::Regular);
        assert!(!t.glass.interactive);
        assert_eq!(t.glass.tint.as_deref(), Some("#ff950033"));
        assert_eq!(t.glass.blur, 12.0);
    }

    #[test]
    fn light_mode_and_radius_follow_config() {
        const SRC: &str = "// ==NTVPlugin==\n// @id light\n// @name 浅色\n// @version 1\n// @api 2\n// @provides theme\n// @setting ROUND bool 更圆的卡片\n// ==/NTVPlugin==\n\
            export const theme = { get() { return { appearance: \"light\", colors: { highlight: \"#007AFF\" }, shape: config.ROUND ? { radius: 18, artworkRadius: 14 } : {}, glass: { effect: \"none\", blur: 28 } }; } };";
        let t = block_on(theme(
            &plugin(SRC, &[("ROUND", "false")]),
            Services::offline(),
        ))
        .unwrap();
        assert_eq!(t.appearance, Appearance::Light);
        assert_eq!((t.shape.radius, t.shape.artwork_radius), (None, None));
        assert_eq!(t.glass.effect, GlassEffect::None);
        assert_eq!(t.glass.blur, 28.0);
        let t = block_on(theme(
            &plugin(SRC, &[("ROUND", "true")]),
            Services::offline(),
        ))
        .unwrap();
        assert_eq!(
            (t.shape.radius, t.shape.artwork_radius),
            (Some(18.0), Some(14.0))
        );
    }
}
