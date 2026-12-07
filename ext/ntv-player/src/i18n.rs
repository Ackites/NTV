//! This crate's texts in the language the app shows (see ntv-i18n): the areas of `locales/` it reads, its own and the Java side's
//! (`codec`, `disc`, `notice`, `update`), which `Texts.setLanguage` hands over.

use std::sync::LazyLock;

use ntv_i18n::Texts;

pub(crate) static TEXTS: LazyLock<Texts> = LazyLock::new(|| {
    Texts::parse(&[
        include_str!("../../../locales/cast.json"),
        include_str!("../../../locales/codec.json"),
        include_str!("../../../locales/disc.json"),
        include_str!("../../../locales/downloads.json"),
        include_str!("../../../locales/notice.json"),
        include_str!("../../../locales/smb.json"),
        include_str!("../../../locales/update.json"),
    ])
});

/// `tr!("area.key", name = value)`: the text of a key of [`TEXTS`] in the language the app shows.
macro_rules! tr {
    ($($arg:tt)*) => {
        ::ntv_i18n::tr!($crate::i18n::TEXTS, $($arg)*)
    };
}
pub(crate) use tr;
