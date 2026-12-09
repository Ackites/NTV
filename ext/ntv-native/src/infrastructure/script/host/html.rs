//! The global `html`: it parses HTML by the browser rules (html5ever tolerates broken tags and unclosed paragraphs) and finds elements with CSS selectors.
//! Playback sources that scrape web pages and resolver plugins use it instead of regular expressions.
//!
//! Optimized for scraping hot loops:
//! - Fast-path matching for simple tag / `.class` / `#id` / `tag.class` selectors without invoking the full CSS engine;
//! - Thread-local parsed `Selector` LRU cache for compound selectors;
//! - Direct `Object::new_proto` node allocation with a cached `"__node"` `Atom` and streamed `Array` results;
//! - Zero-allocation JS string argument borrowing (`JsStr`) and single-pass whitespace-collapsing `.text`.

use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::Rc,
    time::{Duration, Instant},
};

use ego_tree::{NodeId, NodeRef};
use html5ever::tendril::{StrTendril, TendrilSink};
use rquickjs::{
    Array, Atom, CString, Coerced, Ctx, FromJs, Function, Object, Value as JsValue,
    function::This,
    object::{Accessor, Property},
};
use scraper::{ElementRef, Html, HtmlTreeSink, Node, Selector};

use super::{Stop, js_error, stop_error};
use crate::i18n::tr;
use crate::infrastructure::script::memory::{self, Reservation};

/// At most this much HTML (bytes) is parsed at once.
const MAX_INPUT: usize = 8 * 1024 * 1024;
/// Estimated memory per parsed node (besides text bytes).
const NODE_BYTES: usize = 256;
/// Estimated memory per attribute (besides name/value bytes).
const ATTRIBUTE_BYTES: usize = 192;
/// Estimated memory limit of documents held simultaneously by one call.
const MAX_HELD: usize = 128 * 1024 * 1024;
/// Maximum wall-clock duration for one `html.parse`.
const PARSE_TIME: Duration = Duration::from_secs(5);
/// Chunk size fed to html5ever between cancellation / timeout checks.
const CHUNK: usize = 16 * 1024;
/// Maximum node handles handed out per document.
const MAX_HANDLES: usize = 1_000_000;
/// Hidden property holding a node's handle index (not enumerable, not writable).
const HANDLE: &str = "__node";
/// Maximum compiled CSS selectors kept in the thread-local cache.
const SELECTOR_CACHE_CAP: usize = 128;

/// Borrows a JS string's UTF-8 buffer directly without heap allocation, falling back to JS string coercion.
enum JsStr<'js> {
    Borrowed(CString<'js>),
    Owned(String),
}

impl<'js> JsStr<'js> {
    fn from_value(ctx: &Ctx<'js>, val: JsValue<'js>) -> rquickjs::Result<Self> {
        if let Some(s) = val.as_string() {
            return Ok(Self::Borrowed(s.clone().to_cstring()?));
        }
        Ok(Self::Owned(Coerced::<String>::from_js(ctx, val)?.0))
    }

    #[inline]
    fn as_str(&self) -> &str {
        match self {
            Self::Borrowed(c) => c.as_str(),
            Self::Owned(s) => s.as_str(),
        }
    }
}

/// Fast-path classification for common CSS selectors; complex selectors fall back to a cached `scraper::Selector`.
enum CompiledSelector {
    /// Simple ASCII tag name (`a`, `li`, `span`, ...).
    Tag(String),
    /// Simple class selector (`.tag`, `.item`, ...).
    Class(String),
    /// Simple id selector (`#main`, ...).
    Id(String),
    /// Simple `tag.class` selector (`li.item`, `span.tag`, ...).
    TagClass(String, String),
    /// General CSS selector parsed once by `scraper::Selector`.
    Complex(Rc<Selector>),
}

#[inline]
fn is_simple_ident(s: &str) -> bool {
    let bytes = s.as_bytes();
    let Some(&first) = bytes.first() else {
        return false;
    };
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Attempts to recognize simple tag / `.class` / `#id` / `tag.class` selectors with zero CSS parser overhead.
fn try_simple_selector(css: &str) -> Option<CompiledSelector> {
    let trimmed = css.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(class) = trimmed.strip_prefix('.') {
        return is_simple_ident(class).then(|| CompiledSelector::Class(class.to_owned()));
    }
    if let Some(id) = trimmed.strip_prefix('#') {
        return is_simple_ident(id).then(|| CompiledSelector::Id(id.to_owned()));
    }
    if let Some((tag, class)) = trimmed.split_once('.') {
        return (is_simple_ident(tag) && is_simple_ident(class))
            .then(|| CompiledSelector::TagClass(tag.to_ascii_lowercase(), class.to_owned()));
    }
    is_simple_ident(trimmed).then(|| CompiledSelector::Tag(trimmed.to_ascii_lowercase()))
}

thread_local! {
    /// Thread-local cache of parsed complex CSS selectors shared across calls on the same worker thread.
    static SELECTOR_CACHE: RefCell<HashMap<String, Rc<Selector>>> = RefCell::new(HashMap::new());
}

fn compile_selector(ctx: &Ctx<'_>, css: &str) -> rquickjs::Result<CompiledSelector> {
    if let Some(simple) = try_simple_selector(css) {
        return Ok(simple);
    }
    if let Some(cached) = SELECTOR_CACHE.with_borrow(|c| c.get(css).cloned()) {
        return Ok(CompiledSelector::Complex(cached));
    }
    let parsed = Selector::parse(css)
        .map(Rc::new)
        .map_err(|e| js_error(ctx, tr!("host.css", css = css, reason = e)))?;
    SELECTOR_CACHE.with_borrow_mut(|cache| {
        if cache.len() >= SELECTOR_CACHE_CAP {
            cache.clear();
        }
        cache.insert(css.to_owned(), parsed.clone());
    });
    Ok(CompiledSelector::Complex(parsed))
}

#[inline]
fn element_has_class(el: &scraper::node::Element, class: &str) -> bool {
    el.classes().any(|c| c == class)
}

#[inline]
fn matches_compiled(
    el: &ElementRef<'_>,
    scope: Option<ElementRef<'_>>,
    sel: &CompiledSelector,
) -> bool {
    match sel {
        CompiledSelector::Tag(tag) => el.value().name().eq_ignore_ascii_case(tag),
        CompiledSelector::Class(class) => element_has_class(el.value(), class),
        CompiledSelector::Id(id) => el.value().id() == Some(id.as_str()),
        CompiledSelector::TagClass(tag, class) => {
            el.value().name().eq_ignore_ascii_case(tag) && element_has_class(el.value(), class)
        }
        CompiledSelector::Complex(selector) => selector.matches_with_scope(el, scope),
    }
}

pub(super) fn install<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<()> {
    let html = Object::new(ctx.clone())?;
    // The documents this call holds (an environment serves one call)
    let held = Rc::new(Cell::new(0));
    let parse_here = move |ctx: Ctx<'js>, text: JsValue<'js>| parse(ctx, &held, text);
    html.set("parse", Function::new(ctx.clone(), parse_here)?)?;
    ctx.globals().set("html", html)
}

/// The parsed document and the handles handed out (handle index → the node in the tree).
struct Doc {
    html: Html,
    handles: RefCell<Vec<NodeId>>,
    /// Its estimated memory in the accounts, given back when the document is dropped.
    _charge: Charge,
}

/// A document's estimated memory, recorded in the call's share and in the plugins' total for as long as it lives.
struct Charge {
    held: Rc<Cell<usize>>,
    bytes: usize,
    total: Reservation,
}

impl Charge {
    /// Records `bytes` for a document; refused beyond the call's share ([`MAX_HELD`]) or the plugins' total.
    fn take(held: &Rc<Cell<usize>>, bytes: usize) -> Result<Self, String> {
        within_share(held.get(), bytes)?;
        let total = Reservation::new(bytes).ok_or_else(beyond_total)?;
        held.set(held.get() + bytes);
        Ok(Self {
            held: held.clone(),
            bytes,
            total,
        })
    }

    /// Raises the charge to `bytes` when that is more; on refusal nothing changes.
    fn raise(&mut self, bytes: usize) -> Result<(), String> {
        let Some(more) = bytes.checked_sub(self.bytes).filter(|&more| more > 0) else {
            return Ok(());
        };
        within_share(self.held.get() - self.bytes, bytes)?;
        if !self.total.grow(more) {
            return Err(beyond_total());
        }
        self.held.set(self.held.get() + more);
        self.bytes = bytes;
        Ok(())
    }
}

/// Whether a document of `bytes` fits in the call's share next to the `others` it holds.
fn within_share(others: usize, bytes: usize) -> Result<(), String> {
    if others.saturating_add(bytes) <= MAX_HELD {
        return Ok(());
    }
    let mb = |b: usize| b.div_ceil(1024 * 1024);
    Err(tr!(
        "host.html_held",
        size = mb(bytes),
        held = mb(others),
        max = mb(MAX_HELD)
    ))
}

fn beyond_total() -> String {
    tr!("host.memory_total", max = memory::TOTAL / 1024 / 1024)
}

/// Why parsing was given up.
#[derive(Debug)]
enum Halt {
    /// The call was cancelled or ran past its deadline.
    Stopped(Stop),
    /// The page took longer than the limit.
    TooSlow,
}

/// Parses `text` a piece at a time (the same document as parsing it whole), giving up before the next piece once `stopped` says so or `limit` has passed.
fn parse_in_pieces(
    text: &str,
    limit: Duration,
    stopped: impl Fn() -> Option<Stop>,
) -> Result<Html, Halt> {
    let started = Instant::now();
    let mut parser =
        html5ever::parse_document(HtmlTreeSink::new(Html::new_document()), Default::default());
    let mut rest = text;
    while !rest.is_empty() {
        if let Some(stop) = stopped() {
            return Err(Halt::Stopped(stop));
        }
        if started.elapsed() > limit {
            return Err(Halt::TooSlow);
        }
        let mut end = rest.len().min(CHUNK);
        while !rest.is_char_boundary(end) {
            end += 1;
        }
        parser.process(StrTendril::from_slice(&rest[..end]));
        rest = &rest[end..];
    }
    Ok(parser.finish())
}

/// The memory a parsed document holds: [`NODE_BYTES`] per node and [`ATTRIBUTE_BYTES`] per attribute plus the bytes of the text,
/// names and values.
fn measure(html: &Html) -> usize {
    html.tree
        .nodes()
        .map(|node| {
            NODE_BYTES
                + match node.value() {
                    Node::Element(element) => element
                        .attrs()
                        .map(|(name, value)| ATTRIBUTE_BYTES + name.len() + value.len())
                        .sum(),
                    Node::Text(text) => text.len(),
                    Node::Comment(comment) => comment.len(),
                    _ => 0,
                }
        })
        .sum()
}

impl Drop for Charge {
    fn drop(&mut self) {
        self.held.set(self.held.get() - self.bytes);
    }
}

impl Doc {
    fn handle(&self, id: NodeId) -> Result<u32, String> {
        let mut handles = self.handles.borrow_mut();
        if handles.len() >= MAX_HANDLES {
            return Err(tr!("host.html_nodes", max = MAX_HANDLES));
        }
        handles.push(id);
        Ok((handles.len() - 1) as u32)
    }

    fn node(&self, handle: u32) -> Option<NodeRef<'_, Node>> {
        let id = *self.handles.borrow().get(handle as usize)?;
        self.html.tree.get(id)
    }
}

/// `html.parse(text)` → the document node.
fn parse<'js>(
    ctx: Ctx<'js>,
    held: &Rc<Cell<usize>>,
    text: JsValue<'js>,
) -> rquickjs::Result<Object<'js>> {
    let input = JsStr::from_value(&ctx, text)?;
    let raw = input.as_str();
    if raw.len() > MAX_INPUT {
        return Err(js_error(
            &ctx,
            tr!("host.html_size", max = MAX_INPUT / 1024 / 1024),
        ));
    }
    // Every tag makes at least one node: a page whose tags alone go beyond the limits is refused before parsing, where the memory goes
    let tags = raw.bytes().filter(|&b| b == b'<').count();
    let floor = tags.saturating_mul(NODE_BYTES).saturating_add(raw.len());
    let mut charge = Charge::take(held, floor).map_err(|e| js_error(&ctx, e))?;
    let host = super::host(&ctx)?;
    let html = parse_in_pieces(raw, PARSE_TIME, || host.stopped()).map_err(|halt| match halt {
        Halt::Stopped(stop) => stop_error(&ctx, stop),
        Halt::TooSlow => js_error(&ctx, tr!("host.html_time", seconds = PARSE_TIME.as_secs())),
    })?;
    // Attributes and text are only known once parsed: the charge rises to the measured size, or the document is dropped
    charge
        .raise(measure(&html))
        .map_err(|e| js_error(&ctx, e))?;
    let doc = Rc::new(Doc {
        html,
        handles: RefCell::default(),
        _charge: charge,
    });
    let handle_atom = Atom::from_str(ctx.clone(), HANDLE)?;
    let proto = prototype(&ctx, &doc, &handle_atom)?;
    let root = doc.html.tree.root().id();
    wrap(&ctx, &proto, &handle_atom, &doc, root)
}

/// The JS handle of one node, created directly with `proto` and a pre-interned `__node` atom.
#[inline]
fn wrap<'js>(
    ctx: &Ctx<'js>,
    proto: &Object<'js>,
    handle_atom: &Atom<'js>,
    doc: &Doc,
    id: NodeId,
) -> rquickjs::Result<Object<'js>> {
    let handle = doc.handle(id).map_err(|e| js_error(ctx, e))?;
    let object = Object::new_proto(ctx.clone(), Some(proto))?;
    object.prop(handle_atom.clone(), Property::from(handle))?;
    Ok(object)
}

/// Streams a sequence of matched `NodeId`s directly into a JS `Array` without an intermediate `Vec`.
fn wrap_iter<'js>(
    ctx: &Ctx<'js>,
    this: &Object<'js>,
    handle_atom: &Atom<'js>,
    doc: &Doc,
    ids: impl Iterator<Item = NodeId>,
) -> rquickjs::Result<JsValue<'js>> {
    let proto = this
        .get_prototype()
        .ok_or_else(|| js_error(ctx, not_a_node()))?;
    let array = Array::new(ctx.clone())?;
    for (i, id) in ids.enumerate() {
        array.set(i, wrap(ctx, &proto, handle_atom, doc, id)?)?;
    }
    Ok(array.into_value())
}

/// The handle of a single node, `null` when there is none.
fn wrap_one<'js>(
    ctx: &Ctx<'js>,
    this: &Object<'js>,
    handle_atom: &Atom<'js>,
    doc: &Doc,
    id: Option<NodeId>,
) -> rquickjs::Result<JsValue<'js>> {
    let Some(id) = id else {
        return Ok(JsValue::new_null(ctx.clone()));
    };
    let proto = this
        .get_prototype()
        .ok_or_else(|| js_error(ctx, not_a_node()))?;
    Ok(wrap(ctx, &proto, handle_atom, doc, id)?.into_value())
}

fn not_a_node() -> String {
    tr!("host.not_a_node")
}

/// The tree node `this` refers to (reading `__node` via the cached `Atom`).
#[inline]
fn node_of<'a, 'js>(
    ctx: &Ctx<'js>,
    handle_atom: &Atom<'js>,
    doc: &'a Doc,
    this: &Object<'js>,
) -> rquickjs::Result<NodeRef<'a, Node>> {
    this.get::<_, Option<u32>>(handle_atom.clone())
        .ok()
        .flatten()
        .and_then(|handle| doc.node(handle))
        .ok_or_else(|| js_error(ctx, not_a_node()))
}

/// The descendants of `node` matching `sel` (in document order); when `node` is an element it is `:scope`.
fn matches<'a>(
    node: NodeRef<'a, Node>,
    sel: &'a CompiledSelector,
) -> impl Iterator<Item = NodeId> + 'a {
    let scope = ElementRef::wrap(node);
    node.descendants()
        .skip(1)
        .filter_map(ElementRef::wrap)
        .filter(move |el| matches_compiled(el, scope, sel))
        .map(|el| el.id())
}

/// All descendant text collapsed in a single allocation (runs of whitespace become one `' '`, ends trimmed).
fn collapsed_text(node: NodeRef<'_, Node>) -> String {
    let mut out = String::new();
    let mut pending_space = false;
    for n in node.descendants() {
        let Some(text) = n.value().as_text() else {
            continue;
        };
        for ch in text.chars() {
            if ch.is_whitespace() {
                if !out.is_empty() {
                    pending_space = true;
                }
            } else {
                if pending_space {
                    out.push(' ');
                    pending_space = false;
                }
                out.push(ch);
            }
        }
    }
    out
}

/// All the text.
fn raw_text(node: NodeRef<'_, Node>) -> String {
    node.descendants()
        .filter_map(|n| n.value().as_text().map(|t| &**t))
        .collect()
}

/// The inner HTML: the child nodes serialized in order.
fn inner_html(doc: &Doc, node: NodeRef<'_, Node>) -> String {
    match ElementRef::wrap(node) {
        Some(el) => el.inner_html(),
        None => doc.html.html(),
    }
}

/// This document's shared prototype: its members close over the document (Rust data only, no JS values, so no reference cycle forms).
fn prototype<'js>(
    ctx: &Ctx<'js>,
    doc: &Rc<Doc>,
    handle_atom: &Atom<'js>,
) -> rquickjs::Result<Object<'js>> {
    let proto = Object::new(ctx.clone())?;

    let (d, a) = (doc.clone(), handle_atom.clone());
    let select = move |ctx: Ctx<'js>, this: This<Object<'js>>, css: JsValue<'js>| {
        let node = node_of(&ctx, &a, &d, &this.0)?;
        let css = JsStr::from_value(&ctx, css)?;
        let sel = compile_selector(&ctx, css.as_str())?;
        wrap_iter(&ctx, &this.0, &a, &d, matches(node, &sel))
    };
    proto.set("select", Function::new(ctx.clone(), select)?)?;

    let (d, a) = (doc.clone(), handle_atom.clone());
    let select_one = move |ctx: Ctx<'js>, this: This<Object<'js>>, css: JsValue<'js>| {
        let node = node_of(&ctx, &a, &d, &this.0)?;
        let css = JsStr::from_value(&ctx, css)?;
        let sel = compile_selector(&ctx, css.as_str())?;
        let first = matches(node, &sel).next();
        wrap_one(&ctx, &this.0, &a, &d, first)
    };
    proto.set("selectOne", Function::new(ctx.clone(), select_one)?)?;

    let (d, a) = (doc.clone(), handle_atom.clone());
    let attr = move |ctx: Ctx<'js>, this: This<Object<'js>>, name: JsValue<'js>| {
        let node = node_of(&ctx, &a, &d, &this.0)?;
        let name = JsStr::from_value(&ctx, name)?;
        let value = ElementRef::wrap(node).and_then(|el| el.value().attr(name.as_str()));
        super::string_or_null(&ctx, value)
    };
    proto.set("attr", Function::new(ctx.clone(), attr)?)?;

    // Read-only members (getters)
    let (d, a) = (doc.clone(), handle_atom.clone());
    getter(&proto, "tag", move |ctx, this| {
        let node = node_of(&ctx, &a, &d, &this)?;
        Ok(match ElementRef::wrap(node) {
            Some(el) => rquickjs::String::from_str(ctx, el.value().name())?.into_value(),
            None => JsValue::new_null(ctx),
        })
    })?;

    let (d, a) = (doc.clone(), handle_atom.clone());
    getter(&proto, "attrs", move |ctx, this| {
        let node = node_of(&ctx, &a, &d, &this)?;
        let attrs = Object::new(ctx.clone())?;
        if let Some(el) = ElementRef::wrap(node) {
            for (name, value) in el.value().attrs() {
                attrs.set(name, value)?;
            }
        }
        Ok(attrs.into_value())
    })?;

    let (d, a) = (doc.clone(), handle_atom.clone());
    getter(&proto, "text", move |ctx, this| {
        let node = node_of(&ctx, &a, &d, &this)?;
        let text = collapsed_text(node);
        Ok(rquickjs::String::from_str(ctx, &text)?.into_value())
    })?;

    let (d, a) = (doc.clone(), handle_atom.clone());
    getter(&proto, "rawText", move |ctx, this| {
        let node = node_of(&ctx, &a, &d, &this)?;
        Ok(rquickjs::String::from_str(ctx, &raw_text(node))?.into_value())
    })?;

    let (d, a) = (doc.clone(), handle_atom.clone());
    getter(&proto, "html", move |ctx, this| {
        let node = node_of(&ctx, &a, &d, &this)?;
        Ok(rquickjs::String::from_str(ctx, &inner_html(&d, node))?.into_value())
    })?;

    let (d, a) = (doc.clone(), handle_atom.clone());
    getter(&proto, "outerHtml", move |ctx, this| {
        let node = node_of(&ctx, &a, &d, &this)?;
        let html = match ElementRef::wrap(node) {
            Some(el) => el.html(),
            None => d.html.html(),
        };
        Ok(rquickjs::String::from_str(ctx, &html)?.into_value())
    })?;

    let (d, a) = (doc.clone(), handle_atom.clone());
    getter(&proto, "children", move |ctx, this| {
        let node = node_of(&ctx, &a, &d, &this)?;
        wrap_iter(
            &ctx,
            &this,
            &a,
            &d,
            node.children()
                .filter_map(ElementRef::wrap)
                .map(|el| el.id()),
        )
    })?;

    let (d, a) = (doc.clone(), handle_atom.clone());
    getter(&proto, "parent", move |ctx, this| {
        let node = node_of(&ctx, &a, &d, &this)?;
        let parent = node.parent().map(|p| p.id());
        wrap_one(&ctx, &this, &a, &d, parent)
    })?;

    Ok(proto)
}

/// Defines a read-only, enumerable getter on the prototype.
fn getter<'js, F>(proto: &Object<'js>, name: &str, get: F) -> rquickjs::Result<()>
where
    F: Fn(Ctx<'js>, Object<'js>) -> rquickjs::Result<JsValue<'js>> + 'js,
{
    let get = move |ctx: Ctx<'js>, this: This<Object<'js>>| get(ctx, this.0);
    proto.prop(name, Accessor::from(get).enumerable())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn measure_counts_attributes_and_text() {
        let bare = measure(&Html::parse_document("<p>hi</p>"));
        let rich = measure(&Html::parse_document(r#"<p id="a" class="bb">hi</p>"#));
        // Two attributes: their fixed cost plus the bytes of "id" "a" "class" "bb"
        assert_eq!(rich - bare, 2 * ATTRIBUTE_BYTES + 2 + 1 + 5 + 2);
        let longer = measure(&Html::parse_document("<p>hello</p>"));
        assert_eq!(longer - bare, 3);
    }

    #[test]
    fn parsing_in_pieces_gives_the_same_document() {
        // Pieces end at arbitrary bytes: inside a tag, an attribute or a multi-byte character
        let items: String = (0..3000)
            .map(|i| {
                format!(
                    r#"<li class="item" data-i="{i}"><a href="/v/{i}">影片 {i} — 简介</a></li>"#
                )
            })
            .collect();
        let page = format!("<ul>{items}</ul>");
        assert!(page.len() > 4 * CHUNK);
        let pieces = parse_in_pieces(&page, Duration::from_secs(60), || None).unwrap();
        assert_eq!(pieces.html(), Html::parse_document(&page).html());
    }

    #[test]
    fn crafted_nesting_is_given_up_at_the_limit() {
        // Every nested block makes html5ever look through all the open ones: 30000 take seconds, the limit ends it after a piece or two
        let page = "<div>".repeat(30_000);
        let started = Instant::now();
        let halted = parse_in_pieces(&page, Duration::from_millis(100), || None);
        assert!(matches!(halted, Err(Halt::TooSlow)), "{halted:?}");
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "{:?}",
            started.elapsed()
        );
        // A cancelled call stops before the next piece
        let halted = parse_in_pieces(&"<p>a</p>".repeat(10_000), Duration::from_secs(60), || {
            Some(Stop::Cancelled)
        });
        assert!(matches!(halted, Err(Halt::Stopped(Stop::Cancelled))));
    }

    #[test]
    fn raising_beyond_the_call_share_is_refused_and_changes_nothing() {
        let held = Rc::new(Cell::new(MAX_HELD - 100));
        let mut charge = Charge::take(&held, 50).unwrap();
        assert_eq!(held.get(), MAX_HELD - 50);
        // Measured at 200 while 100 is left next to the others: refused
        assert!(charge.raise(200).is_err());
        assert_eq!(held.get(), MAX_HELD - 50);
        // A smaller measure keeps the charge as it is; a fitting one raises it
        charge.raise(10).unwrap();
        assert_eq!(held.get(), MAX_HELD - 50);
        charge.raise(100).unwrap();
        assert_eq!(held.get(), MAX_HELD);
        assert!(Charge::take(&held, 1).is_err());
        drop(charge);
        assert_eq!(held.get(), MAX_HELD - 100);
    }
}
