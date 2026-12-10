//! The texts of NTV's Rust crates in the language the app shows.
//!
//! The texts live with the app's other texts in `locales/<area>.json` (rust-i18n's `_version: 2` form: a key followed by its English
//! and Chinese, checked by `tools/locales.mjs`, which also checks each crate's `tr!` calls against them). A crate builds the areas it
//! reads in with `include_str!` ([`Texts::parse`]) and reads them with its own `tr!`, a thin wrapper over [`tr!`] naming its
//! [`Texts`]. nsh's `t!` reads the same files but only on the engine's thread, while most of these texts are made on plugin, download
//! and casting threads.
//!
//! The language is one for the process: the app sets it ([`set_language`]) to the one it shows, at start before any plugin runs and
//! on every change. Until then it is Chinese, the language the crates' tests are written against. A plugin call carries the language of
//! the page that made it and runs in it ([`in_language`]), so a switch the process's language has not caught up with yet cannot reach
//! it; a test that checks another language runs its code in [`with_language`], which holds for its own thread only (tests run in
//! parallel).

use std::{
    cell::Cell,
    collections::HashMap,
    fmt::{Display, Write},
    pin::Pin,
    sync::atomic::{AtomicBool, Ordering},
    task::{Context, Poll},
};

/// A language of the app's texts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Language {
    En = 0,
    Zh = 1,
}

impl Language {
    /// The tag the app's TS side and plugins (`i18n.language`) use for it.
    pub fn code(self) -> &'static str {
        match self {
            Self::En => "en",
            Self::Zh => "zh",
        }
    }

    /// The language of a tag such as `en`, `zh` or `zh-CN`: English for a language the app does not have.
    pub fn from_tag(tag: &str) -> Self {
        if tag == "zh" || tag.starts_with("zh-") {
            Self::Zh
        } else {
            Self::En
        }
    }
}

/// Whether the texts show in English (in Chinese otherwise).
static ENGLISH: AtomicBool = AtomicBool::new(false);

/// Shows the texts in `language` from now on.
pub fn set_language(language: Language) {
    ENGLISH.store(language == Language::En, Ordering::Relaxed);
}

thread_local! {
    /// A language this thread's code uses instead of the process's ([`with_language`]).
    static THREAD: Cell<Option<Language>> = const { Cell::new(None) };
}

/// Runs `f` with this thread's texts in `language`, the process's language untouched: for one poll of a call ([`in_language`]) and for
/// tests of another language, which run in parallel with the rest (a sandbox call in a test runs on the test's thread).
pub fn with_language<T>(language: Language, f: impl FnOnce() -> T) -> T {
    /// Puts the previous language back, also when `f` panics.
    struct Restore(Option<Language>);
    impl Drop for Restore {
        fn drop(&mut self) {
            THREAD.with(|t| t.set(self.0));
        }
    }
    let _restore = Restore(THREAD.with(|t| t.replace(Some(language))));
    f()
}

/// Zero-allocation future adapter pinning `future` in place and binding `language` around each poll.
struct InLanguage<F> {
    language: Language,
    future: F,
}

impl<F: Future> Future for InLanguage<F> {
    type Output = F::Output;

    #[inline]
    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let language = self.language;
        // SAFETY: `future` is structurally pinned: `InLanguage` does not implement `Drop` or
        // `Unpin` override and never moves `future` out once pinned.
        let future = unsafe { self.map_unchecked_mut(|this| &mut this.future) };
        with_language(language, || future.poll(cx))
    }
}

/// `future` running in `language` on whichever thread polls it: the language is put in place for each poll and the thread's own put
/// back after, so calls in different languages can share a thread.
#[inline]
pub fn in_language<F: Future>(language: Language, future: F) -> impl Future<Output = F::Output> {
    InLanguage { language, future }
}

/// The language the texts show in now.
#[inline]
pub fn language() -> Language {
    if let Some(language) = THREAD.with(Cell::get) {
        return language;
    }
    if ENGLISH.load(Ordering::Relaxed) {
        Language::En
    } else {
        Language::Zh
    }
}

/// Texts by key, each in English and Chinese.
#[derive(Debug, Default)]
pub struct Texts(HashMap<String, [String; 2]>);

impl Texts {
    /// The texts of `files`, each the content of a `locales/<area>.json`. Panics on a file not in that form, which the crate's tests
    /// find at once since the files are built in.
    pub fn parse(files: &[&str]) -> Self {
        let mut texts = HashMap::new();
        for file in files {
            let entries: serde_json::Map<String, serde_json::Value> =
                serde_json::from_str(file).expect("a locales/ file is a JSON object");
            for (key, value) in entries {
                if key == "_version" {
                    continue;
                }
                let en = value
                    .get("en")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_else(|| panic!("{key} has no en text"));
                let zh = value
                    .get("zh")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_else(|| panic!("{key} has no zh text"));
                texts.insert(key, [en.to_owned(), zh.to_owned()]);
            }
        }
        Self(texts)
    }

    /// Every key with its text in `language`, `%{name}`s unfilled (handed to code that fills them itself, such as the player's Java side).
    pub fn entries(&self, language: Language) -> impl Iterator<Item = (&str, &str)> {
        self.0
            .iter()
            .map(move |(key, texts)| (key.as_str(), texts[language as usize].as_str()))
    }

    /// Zero-allocation lookup of `key` in `language` (unfilled); returns `key` itself when missing.
    #[inline]
    pub fn get<'a>(&'a self, language: Language, key: &'a str) -> &'a str {
        self.0
            .get(key)
            .map_or(key, |texts| texts[language as usize].as_str())
    }

    /// The text of `key` in `language` with each `%{name}` replaced by the value of `name` in `args` (a name without a value stays as
    /// it is); the key itself for a key it does not have, which `tools/locales.mjs` rules out.
    pub fn text(&self, language: Language, key: &str, args: &[(&str, &dyn Display)]) -> String {
        let Some(texts) = self.0.get(key) else {
            return key.to_owned();
        };
        let raw = texts[language as usize].as_str();
        if args.is_empty() || !raw.contains("%{") {
            return raw.to_owned();
        }
        let mut out = String::with_capacity(raw.len() + args.len() * 16);
        let mut rest = raw;
        while let Some(start) = rest.find("%{") {
            out.push_str(&rest[..start]);
            let after = &rest[start + 2..];
            let Some(end) = after.find('}') else {
                out.push_str(&rest[start..]);
                return out;
            };
            let name = &after[..end];
            match args.iter().find(|(n, _)| *n == name) {
                Some((_, value)) => {
                    let _ = write!(out, "{value}");
                }
                None => out.push_str(&rest[start..start + 2 + end + 1]),
            }
            rest = &after[end + 1..];
        }
        out.push_str(rest);
        out
    }
}

/// `tr!(texts, "key", name = value, …)`: the text of `key` in [`language`] with each `%{name}` replaced by its value (anything
/// [`Display`]). A crate wraps it in its own `tr!` naming its [`Texts`]; keys are literals, so `tools/locales.mjs` can check them.
#[macro_export]
macro_rules! tr {
    ($texts:expr, $key:literal $(,)?) => {
        $texts.get($crate::language(), $key).to_owned()
    };
    ($texts:expr, $key:literal, $($name:ident = $value:expr),+ $(,)?) => {
        $texts.text(
            $crate::language(),
            $key,
            &[$((stringify!($name), &$value as &dyn ::std::fmt::Display)),+],
        )
    };
}

#[cfg(test)]
mod tests {
    use std::{
        pin::{Pin, pin},
        sync::{Mutex, MutexGuard},
        task::{Context, Poll, Waker},
    };

    use super::*;

    /// Taken by the tests that read or write the process's language, since tests run in parallel.
    fn process_language() -> MutexGuard<'static, ()> {
        static LOCK: Mutex<()> = Mutex::new(());
        LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Yields to the poller once.
    struct YieldOnce(bool);

    impl Future for YieldOnce {
        type Output = ();

        fn poll(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<()> {
            if self.0 {
                return Poll::Ready(());
            }
            self.0 = true;
            Poll::Pending
        }
    }

    /// A greeting in the language of the moment, before and after yielding to the poller.
    async fn greet_twice(texts: &Texts) -> (String, String) {
        let before = tr!(texts, "a.hello");
        YieldOnce(false).await;
        (before, tr!(texts, "a.hello"))
    }

    fn texts() -> Texts {
        Texts::parse(&[
            r#"{ "_version": 2, "a.hello": { "en": "Hello", "zh": "你好" } }"#,
            r#"{ "_version": 2, "b.greet": { "en": "Hello, %{name}! %{name} %{n} %{missing}", "zh": "%{name}，你好" } }"#,
        ])
    }

    #[test]
    fn texts_of_several_files_in_both_languages() {
        let texts = texts();
        assert_eq!(texts.get(Language::En, "a.hello"), "Hello");
        assert_eq!(texts.get(Language::Zh, "a.hello"), "你好");
        assert_eq!(texts.text(Language::En, "a.hello", &[]), "Hello");
        assert_eq!(texts.text(Language::Zh, "a.hello", &[]), "你好");
        assert_eq!(
            texts.text(Language::Zh, "b.greet", &[("name", &"小明")]),
            "小明，你好"
        );
    }

    #[test]
    fn escaped_strings_parse_correctly() {
        let texts = Texts::parse(&[
            r#"{ "_version": 2, "a.q": { "en": "Line 1\n\"quoted\" \u4F60", "zh": "第一行\n\"引号\"" } }"#,
        ]);
        assert_eq!(texts.get(Language::En, "a.q"), "Line 1\n\"quoted\" 你");
        assert_eq!(texts.get(Language::Zh, "a.q"), "第一行\n\"引号\"");
    }

    #[test]
    fn arguments_fill_their_patterns_and_unknown_ones_stay() {
        assert_eq!(
            texts().text(Language::En, "b.greet", &[("name", &"Ann"), ("n", &3)]),
            "Hello, Ann! Ann 3 %{missing}"
        );
    }

    #[test]
    fn entries_list_every_key_in_one_language() {
        let texts = texts();
        let mut entries: Vec<_> = texts.entries(Language::Zh).collect();
        entries.sort();
        assert_eq!(entries, [("a.hello", "你好"), ("b.greet", "%{name}，你好")]);
    }

    #[test]
    fn a_missing_key_shows_itself() {
        assert_eq!(texts().get(Language::En, "c.nothing"), "c.nothing");
        assert_eq!(texts().text(Language::En, "c.nothing", &[]), "c.nothing");
    }

    #[test]
    fn tags_pick_the_language_and_the_setting_reads_back() {
        let _process = process_language();
        assert_eq!(Language::from_tag("zh-CN"), Language::Zh);
        assert_eq!(Language::from_tag("zh"), Language::Zh);
        assert_eq!(Language::from_tag("en-US"), Language::En);
        assert_eq!(Language::from_tag("fr"), Language::En);
        let texts = texts();
        assert_eq!(tr!(texts, "a.hello"), "你好");
        set_language(Language::En);
        assert_eq!(language(), Language::En);
        assert_eq!(
            tr!(texts, "b.greet", name = "Bo", n = 1),
            "Hello, Bo! Bo 1 %{missing}"
        );
        set_language(Language::Zh);
        assert_eq!(language(), Language::Zh);
    }

    #[test]
    fn a_thread_can_use_another_language_for_a_while() {
        let _process = process_language();
        let texts = texts();
        let english = with_language(Language::En, || {
            // Nested and restored in order
            let inner = with_language(Language::Zh, || tr!(texts, "a.hello"));
            (tr!(texts, "a.hello"), inner)
        });
        assert_eq!(english, ("Hello".to_owned(), "你好".to_owned()));
        assert_eq!(std::thread::spawn(language).join().unwrap(), language());
    }

    #[test]
    fn calls_in_different_languages_can_share_a_thread() {
        let texts = texts();
        let mut english = pin!(in_language(Language::En, greet_twice(&texts)));
        let mut chinese = pin!(in_language(Language::Zh, greet_twice(&texts)));
        let mut cx = Context::from_waker(Waker::noop());
        // Each call's language holds for its polls only: in between the thread is back to its own
        with_language(Language::En, || {
            assert!(chinese.as_mut().poll(&mut cx).is_pending());
            assert_eq!(language(), Language::En);
            assert!(english.as_mut().poll(&mut cx).is_pending());
        });
        with_language(Language::Zh, || {
            assert_eq!(
                english.as_mut().poll(&mut cx),
                Poll::Ready((String::from("Hello"), String::from("Hello")))
            );
            assert_eq!(language(), Language::Zh);
        });
        assert_eq!(
            chinese.as_mut().poll(&mut cx),
            Poll::Ready((String::from("你好"), String::from("你好")))
        );
    }
}
