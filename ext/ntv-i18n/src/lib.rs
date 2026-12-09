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
    borrow::Cow,
    cell::Cell,
    collections::HashMap,
    fmt::{Display, Write},
    hash::{BuildHasherDefault, Hasher},
    ops::Range,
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

/// Fast non-cryptographic hasher for compile-time trusted locale keys.
#[derive(Default)]
struct FastHasher(u64);

impl Hasher for FastHasher {
    #[inline]
    fn write(&mut self, bytes: &[u8]) {
        // FNV-1a 64-bit over short ASCII locale keys (8-32 bytes).
        let mut h = if self.0 == 0 {
            0xcbf2_9ce4_8422_2325
        } else {
            self.0
        };
        for &b in bytes {
            h ^= u64::from(b);
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
        self.0 = h;
    }

    #[inline]
    fn finish(&self) -> u64 {
        self.0
    }
}

type FastMap<K, V> = HashMap<K, V, BuildHasherDefault<FastHasher>>;

/// One pre-parsed segment of a localized template string.
#[derive(Debug)]
enum Segment {
    /// Literal slice inside `Template::raw`.
    Literal(Range<usize>),
    /// Placeholder `%{name}`: `name` range inside `Template::raw` (the full `%{name}` token is `start-2..end+1`).
    Arg(Range<usize>),
}

/// One localized text with optional pre-parsed `%{name}` placeholder segments.
#[derive(Debug)]
struct Template {
    raw: Box<str>,
    /// `None` when `raw` has no `%{...}` placeholders (the fast path).
    segments: Option<Box<[Segment]>>,
}

impl Template {
    fn new(raw: String) -> Self {
        let segments = parse_segments(&raw);
        Self {
            raw: raw.into_boxed_str(),
            segments,
        }
    }
}

/// Pre-splits `%{name}` placeholders once at parse time so `Texts::text` never scans for `%{` at runtime.
fn parse_segments(raw: &str) -> Option<Box<[Segment]>> {
    let first = raw.find("%{")?;
    let mut parts = Vec::with_capacity(4);
    let mut pos = 0;
    let mut search = first;
    while let Some(rel_end) = raw[search..].find('}') {
        if search > pos {
            parts.push(Segment::Literal(pos..search));
        }
        parts.push(Segment::Arg((search + 2)..(search + rel_end)));
        pos = search + rel_end + 1;
        match raw[pos..].find("%{") {
            Some(next) => search = pos + next,
            None => break,
        }
    }
    if parts.is_empty() {
        return None;
    }
    if pos < raw.len() {
        parts.push(Segment::Literal(pos..raw.len()));
    }
    Some(parts.into_boxed_slice())
}

/// Texts by key, each in English and Chinese.
#[derive(Debug, Default)]
pub struct Texts(FastMap<Box<str>, [Template; 2]>);

impl Texts {
    /// The texts of `files`, each the content of a `locales/<area>.json`. Panics on a file not in that form, which the crate's tests
    /// find at once since the files are built in.
    pub fn parse(files: &[&str]) -> Self {
        let estimated_keys: usize = files.iter().map(|f| f.len() / 64).sum();
        let mut texts: FastMap<Box<str>, [Template; 2]> =
            FastMap::with_capacity_and_hasher(estimated_keys, BuildHasherDefault::default());
        for file in files {
            parse_locale_file(file, &mut texts);
        }
        Self(texts)
    }

    /// Every key with its text in `language`, `%{name}`s unfilled (handed to code that fills them itself, such as the player's Java side).
    pub fn entries(&self, language: Language) -> impl Iterator<Item = (&str, &str)> {
        self.0
            .iter()
            .map(move |(key, texts)| (key.as_ref(), texts[language as usize].raw.as_ref()))
    }

    /// Zero-allocation lookup of `key` in `language` (unfilled); returns `key` itself when missing.
    #[inline]
    pub fn get<'a>(&'a self, language: Language, key: &'a str) -> &'a str {
        match self.0.get(key) {
            Some(texts) => texts[language as usize].raw.as_ref(),
            None => key,
        }
    }

    /// The text of `key` in `language` with each `%{name}` replaced by the value of `name` in `args` (a name without a value stays as
    /// it is); the key itself for a key it does not have, which `tools/locales.mjs` rules out.
    pub fn text(&self, language: Language, key: &str, args: &[(&str, &dyn Display)]) -> String {
        let Some(texts) = self.0.get(key) else {
            return key.to_owned();
        };
        let template = &texts[language as usize];
        let raw = template.raw.as_ref();
        let Some(segments) = template.segments.as_deref() else {
            return raw.to_owned();
        };
        if args.is_empty() {
            return raw.to_owned();
        }
        let mut out = String::with_capacity(raw.len() + args.len() * 16);
        for seg in segments {
            match seg {
                Segment::Literal(r) => out.push_str(&raw[r.clone()]),
                Segment::Arg(r) => {
                    let name = &raw[r.clone()];
                    match args.iter().find(|(n, _)| *n == name) {
                        Some((_, value)) => {
                            let _ = write!(out, "{value}");
                        }
                        None => out.push_str(&raw[r.start - 2..=r.end]),
                    }
                }
            }
        }
        out
    }
}

/// Streaming zero-DOM parser for `locales/<area>.json` (`{"_version": 2, "key": {"en": "...", "zh": "..."}}`).
/// Avoids building an intermediate `serde_json::Value` tree and borrows unescaped strings directly.
fn parse_locale_file(src: &str, out: &mut FastMap<Box<str>, [Template; 2]>) {
    let mut p = JsonScanner::new(src);
    p.expect_byte(b'{');
    p.skip_ws();
    if p.peek() == Some(b'}') {
        return;
    }
    loop {
        let key = p.read_string();
        p.expect_byte(b':');
        if key == "_version" {
            p.skip_value();
        } else {
            p.expect_byte(b'{');
            let mut en: Option<String> = None;
            let mut zh: Option<String> = None;
            p.skip_ws();
            if p.peek() != Some(b'}') {
                loop {
                    let lang = p.read_string();
                    p.expect_byte(b':');
                    match lang.as_ref() {
                        "en" => en = Some(p.read_string().into_owned()),
                        "zh" => zh = Some(p.read_string().into_owned()),
                        _ => p.skip_value(),
                    }
                    p.skip_ws();
                    match p.peek() {
                        Some(b',') => {
                            p.pos += 1;
                        }
                        Some(b'}') => break,
                        _ => panic!("a locales/ file is a JSON object"),
                    }
                }
            }
            p.expect_byte(b'}');
            let en = en.unwrap_or_else(|| panic!("{key} has no en text"));
            let zh = zh.unwrap_or_else(|| panic!("{key} has no zh text"));
            out.insert(
                key.into_owned().into_boxed_str(),
                [Template::new(en), Template::new(zh)],
            );
        }
        p.skip_ws();
        match p.peek() {
            Some(b',') => {
                p.pos += 1;
            }
            Some(b'}') => break,
            _ => panic!("a locales/ file is a JSON object"),
        }
    }
}

/// Minimal byte-level JSON scanner tailored to flat locale objects, delegating escaped strings to `serde_json`.
struct JsonScanner<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonScanner<'a> {
    #[inline]
    fn new(src: &'a str) -> Self {
        Self {
            src,
            bytes: src.as_bytes(),
            pos: 0,
        }
    }

    #[inline]
    fn skip_ws(&mut self) {
        while let Some(&b) = self.bytes.get(self.pos) {
            if matches!(b, b' ' | b'\t' | b'\n' | b'\r') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    #[inline]
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    #[inline]
    fn expect_byte(&mut self, expected: u8) {
        self.skip_ws();
        if self.peek() != Some(expected) {
            panic!("a locales/ file is a JSON object");
        }
        self.pos += 1;
    }

    /// Reads a JSON string literal: zero-copy when unescaped, falling back to `serde_json` on `\`.
    fn read_string(&mut self) -> Cow<'a, str> {
        self.skip_ws();
        if self.peek() != Some(b'"') {
            panic!("a locales/ file is a JSON object");
        }
        let start = self.pos;
        self.pos += 1;
        let mut escaped = false;
        while let Some(&b) = self.bytes.get(self.pos) {
            match b {
                b'"' => {
                    let end = self.pos;
                    self.pos += 1;
                    return if escaped {
                        let s: String = serde_json::from_str(&self.src[start..=end])
                            .expect("a locales/ file is a JSON object");
                        Cow::Owned(s)
                    } else {
                        Cow::Borrowed(&self.src[start + 1..end])
                    };
                }
                b'\\' => {
                    escaped = true;
                    self.pos += 2;
                }
                _ => self.pos += 1,
            }
        }
        panic!("a locales/ file is a JSON object");
    }

    /// Skips an arbitrary JSON value (used for `_version` or unused fields).
    fn skip_value(&mut self) {
        self.skip_ws();
        match self.peek() {
            Some(b'"') => {
                let _ = self.read_string();
            }
            Some(b'{') => {
                self.pos += 1;
                self.skip_ws();
                if self.peek() == Some(b'}') {
                    self.pos += 1;
                    return;
                }
                loop {
                    let _ = self.read_string();
                    self.expect_byte(b':');
                    self.skip_value();
                    self.skip_ws();
                    match self.peek() {
                        Some(b',') => self.pos += 1,
                        Some(b'}') => {
                            self.pos += 1;
                            return;
                        }
                        _ => panic!("a locales/ file is a JSON object"),
                    }
                }
            }
            Some(b'[') => {
                self.pos += 1;
                self.skip_ws();
                if self.peek() == Some(b']') {
                    self.pos += 1;
                    return;
                }
                loop {
                    self.skip_value();
                    self.skip_ws();
                    match self.peek() {
                        Some(b',') => self.pos += 1,
                        Some(b']') => {
                            self.pos += 1;
                            return;
                        }
                        _ => panic!("a locales/ file is a JSON object"),
                    }
                }
            }
            Some(_) => {
                while let Some(&b) = self.bytes.get(self.pos) {
                    if matches!(b, b',' | b'}' | b']' | b' ' | b'\t' | b'\n' | b'\r') {
                        break;
                    }
                    self.pos += 1;
                }
            }
            None => panic!("a locales/ file is a JSON object"),
        }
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

    #[test]
    #[ignore = "timing measurements, run by hand"]
    fn bench_i18n() {
        use std::hint::black_box;
        use std::time::Instant;

        // Build a realistic 250-key locale JSON matching NTV's locales/*.json shape.
        let mut json = String::from(r#"{"_version":2"#);
        for i in 0..250 {
            if i % 3 == 0 {
                let _ = write!(
                    json,
                    r#","area.key_{i}":{{"en":"Episode %{{n}} of %{{title}}","zh":"%{{title}} 第%{{n}}集"}}"#
                );
            } else {
                let _ = write!(
                    json,
                    r#","area.key_{i}":{{"en":"Standard label text {i}","zh":"标准文本标签 {i}"}}"#
                );
            }
        }
        json.push('}');

        // 1. Texts::parse
        let parse_rounds = 200u32;
        let _ = black_box(Texts::parse(&[&json]));
        let start = Instant::now();
        for _ in 0..parse_rounds {
            black_box(Texts::parse(&[&json]));
        }
        println!(
            "{:<36} {:>8.3} ms",
            "i18n Texts::parse (250 keys)",
            (start.elapsed() / parse_rounds).as_secs_f64() * 1000.0
        );

        let texts = Texts::parse(&[&json]);
        let rounds = 100_000u32;

        // 2. 0-arg tr! lookup
        let start = Instant::now();
        for _ in 0..rounds {
            black_box(tr!(texts, "area.key_1"));
        }
        println!(
            "{:<36} {:>8.3} ms",
            "i18n 100k x 0-arg tr! lookup",
            start.elapsed().as_secs_f64() * 1000.0
        );

        // 2b. Zero-alloc Texts::get lookup
        let start = Instant::now();
        for _ in 0..rounds {
            black_box(texts.get(language(), "area.key_1"));
        }
        println!(
            "{:<36} {:>8.3} ms",
            "i18n 100k x Texts::get (zero-alloc)",
            start.elapsed().as_secs_f64() * 1000.0
        );

        // 3. 2-arg tr! lookup
        let start = Instant::now();
        for i in 0..rounds {
            black_box(tr!(texts, "area.key_0", title = "长剧", n = i));
        }
        println!(
            "{:<36} {:>8.3} ms",
            "i18n 100k x 2-arg tr! lookup",
            start.elapsed().as_secs_f64() * 1000.0
        );

        // 4. in_language future creation + poll (with realistic non-ZST state)
        let mut cx = Context::from_waker(Waker::noop());
        let start = Instant::now();
        for i in 0..rounds {
            let state = [i as u64, 1, 2, 3];
            let mut fut = pin!(in_language(Language::En, async move {
                black_box(state[0] + state[1])
            }));
            let _ = black_box(fut.as_mut().poll(&mut cx));
        }
        println!(
            "{:<36} {:>8.3} ms",
            "i18n 100k x in_language poll",
            start.elapsed().as_secs_f64() * 1000.0
        );
    }
}
