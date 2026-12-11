//! This crate's texts in the language the app shows (see ntv-i18n): the areas of `locales/` it reads. `plugins` gives the capability
//! names the app's TS side uses too.

use std::sync::LazyLock;

use ntv_i18n::Texts;

pub(crate) static TEXTS: LazyLock<Texts> = LazyLock::new(|| {
    Texts::parse(&[
        include_str!("../../../locales/backup.json"),
        include_str!("../../../locales/host.json"),
        include_str!("../../../locales/library.json"),
        include_str!("../../../locales/login.json"),
        include_str!("../../../locales/manifest.json"),
        include_str!("../../../locales/media.json"),
        include_str!("../../../locales/plugin_error.json"),
        include_str!("../../../locales/plugins.json"),
        include_str!("../../../locales/stremio.json"),
        include_str!("../../../locales/subtitles.json"),
    ])
});

/// `tr!("area.key", name = value)`: the text of a key of [`TEXTS`] in the language the app shows.
macro_rules! tr {
    ($($arg:tt)*) => {
        ::ntv_i18n::tr!($crate::i18n::TEXTS, $($arg)*)
    };
}
pub(crate) use tr;
