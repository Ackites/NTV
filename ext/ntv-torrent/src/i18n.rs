//! Localized texts for `ntv-torrent` backed by `locales/torrent.json` via `ntv-i18n`.

use std::sync::LazyLock;

use ntv_i18n::Texts;

pub(crate) static TEXTS: LazyLock<Texts> =
    LazyLock::new(|| Texts::parse(&[include_str!("../../../locales/torrent.json")]));

/// Looks up a localized string in `locales/torrent.json` for the active UI language.
macro_rules! tr {
    ($($arg:tt)*) => {
        ::ntv_i18n::tr!($crate::i18n::TEXTS, $($arg)*)
    };
}
pub(crate) use tr;
