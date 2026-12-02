//! This crate's texts in the language the app shows (see ntv-i18n): the `smb` area of `locales/`.

use std::sync::LazyLock;

use ntv_i18n::Texts;

pub(crate) static TEXTS: LazyLock<Texts> =
    LazyLock::new(|| Texts::parse(&[include_str!("../../../locales/smb.json")]));

/// `tr!("smb.key", name = value)`: the text of a key of [`TEXTS`] in the language the app shows.
macro_rules! tr {
    ($($arg:tt)*) => {
        ::ntv_i18n::tr!($crate::i18n::TEXTS, $($arg)*)
    };
}
pub(crate) use tr;
