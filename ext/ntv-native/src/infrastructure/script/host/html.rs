//! The global `html`: it parses HTML by the browser rules (html5ever tolerates broken tags and unclosed paragraphs) and finds elements with CSS selectors.
//! Playback sources that scrape web pages and resolver plugins use it instead of regular expressions.
//!
//! `html.parse(text)` gives a document, and a document and an element are the same kind of node:
//!
//! | Member | Description |
//! |---|---|
//! | `select(css)` / `selectOne(css)` | The descendants matching the selector (an array / the first one or `null`); on an element `:scope` refers to itself |
//! | `attr(name)` | The attribute value or `null` (`null` for a document) |
//! | `tag` | The lowercase tag name (`null` for a document) |
//! | `attrs` | All attributes (an object) |
//! | `text` | All the text with runs of spaces collapsed into one and the ends trimmed |
//! | `rawText` | All the text as it is (use it to take the code inside `<script>`) |
//! | `html` / `outerHtml` | The inner HTML / the HTML including itself |
//! | `children` / `parent` | The child elements / the parent node (a root element's parent is the document and a document's is `null`) |
//!
//! The tree lives in Rust and a node in JS is only a handle: the members sit on a shared prototype (computed when read, so `JSON.stringify(node)` is `{}`)
//! and the node itself only carries a hidden index. The tree is outside QuickJS's memory accounting, so besides [`MAX_INPUT`] every live document is counted
//! against [`MAX_HELD`] per call and the plugins' total ([`memory::TOTAL`]) until no node of it is referenced: by its tags before it is parsed (a tag flood
//! is refused before it takes the memory) and by its nodes, attributes and text once parsed ([`measure`]).
//!
//! Parsing is handed the input a piece at a time ([`parse_in_pieces`]) so it can be given up: crafted markup makes html5ever's work grow with the square
//! of the input and a Rust function is not reached by the interrupt that stops a running script.

use std::{
    cell::{Cell, RefCell},
    rc::Rc,
    time::{Duration, Instant},
};

use ego_tree::{NodeId, NodeRef};
use html5ever::tendril::{StrTendril, TendrilSink};
use rquickjs::{
    Array, Coerced, Ctx, Function, Object, Value as JsValue,
    function::This,
    object::{Accessor, Property},
};
use scraper::{ElementRef, Html, HtmlTreeSink, Node, Selector};

use super::{Stop, js_error, stop_error};
use crate::infrastructure::script::memory::{self, Reservation};

/// At most this much HTML (bytes) is parsed at once.
const MAX_INPUT: usize = 8 * 1024 * 1024;
/// The memory one node of a parsed document is taken to hold, besides the bytes of its text. Measured with scraper 0.29: a listing page holds
/// about 320 bytes per node with its attributes (9 times its size) and 8 MB of tiny tags 190 to 420 per node (up to 64 times its size, about 500 MB).
const NODE_BYTES: usize = 256;
/// The memory one attribute is taken to hold, besides the bytes of its name and value.
const ATTRIBUTE_BYTES: usize = 192;
/// The estimated memory of the documents one call holds at once.
const MAX_HELD: usize = 128 * 1024 * 1024;
/// The longest one `html.parse` may take. An ordinary page takes milliseconds, while in crafted markup (thousands of attributes in one tag, tens of
/// thousands of nested blocks) html5ever compares each new attribute with the others and each new block with every open one: measured on the desktop,
/// 80000 nested `<div>` (390 KB) take 6.6 seconds and 8 MB of them about 45 minutes.
const PARSE_TIME: Duration = Duration::from_secs(5);
/// The input goes to the parser in pieces of this many bytes, with the call's stop and [`PARSE_TIME`] checked in between.
const CHUNK: usize = 16 * 1024;
/// A document hands out at most this many node handles (so a plugin cannot take nodes without limit in a loop).
const MAX_HANDLES: usize = 1_000_000;
/// The hidden property holding a node's handle index (not enumerable, not writable).
const HANDLE: &str = "__node";

pub(super) fn install<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<()> {
    let html = Object::new(ctx.clone())?;
    // The documents this call holds (an environment serves one call)
    let held = Rc::new(Cell::new(0));
    let parse_here = move |ctx: Ctx<'js>, text: Coerced<String>| parse(ctx, &held, text);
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
    Err(format!(
        "HTML 解析后太大：这份约 {} MB，这次调用里已有 {} MB，最多 {} MB",
        mb(bytes),
        mb(others),
        mb(MAX_HELD)
    ))
}

fn beyond_total() -> String {
    format!(
        "内存不够用：同时运行的插件合计最多 {} MB",
        memory::TOTAL / 1024 / 1024
    )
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
            return Err(format!("取的节点太多（一份文档最多 {MAX_HANDLES} 个）"));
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
    text: Coerced<String>,
) -> rquickjs::Result<Object<'js>> {
    if text.0.len() > MAX_INPUT {
        return Err(js_error(
            &ctx,
            format!("HTML 太大（最多 {} MB）", MAX_INPUT / 1024 / 1024),
        ));
    }
    // Every tag makes at least one node: a page whose tags alone go beyond the limits is refused before parsing, where the memory goes
    let tags = text.0.bytes().filter(|&b| b == b'<').count();
    let floor = tags.saturating_mul(NODE_BYTES).saturating_add(text.0.len());
    let mut charge = Charge::take(held, floor).map_err(|e| js_error(&ctx, e))?;
    let host = super::host(&ctx)?;
    let html =
        parse_in_pieces(&text.0, PARSE_TIME, || host.stopped()).map_err(|halt| match halt {
            Halt::Stopped(stop) => stop_error(&ctx, stop),
            Halt::TooSlow => js_error(
                &ctx,
                format!("HTML 太复杂：{} 秒没解析完，已放弃", PARSE_TIME.as_secs()),
            ),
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
    let proto = prototype(&ctx, &doc)?;
    let root = doc.html.tree.root().id();
    wrap(&ctx, &proto, &doc, root)
}

/// The JS handle of one node, whose prototype is this document's shared one.
fn wrap<'js>(
    ctx: &Ctx<'js>,
    proto: &Object<'js>,
    doc: &Doc,
    id: NodeId,
) -> rquickjs::Result<Object<'js>> {
    let handle = doc.handle(id).map_err(|e| js_error(ctx, e))?;
    let object = Object::new(ctx.clone())?;
    object.set_prototype(Some(proto))?;
    object.prop(HANDLE, Property::from(handle))?;
    Ok(object)
}

/// The handle array of a group of nodes.
fn wrap_all<'js>(
    ctx: &Ctx<'js>,
    this: &Object<'js>,
    doc: &Doc,
    ids: impl IntoIterator<Item = NodeId>,
) -> rquickjs::Result<JsValue<'js>> {
    let proto = this
        .get_prototype()
        .ok_or_else(|| js_error(ctx, NOT_A_NODE))?;
    let array = Array::new(ctx.clone())?;
    for (i, id) in ids.into_iter().enumerate() {
        array.set(i, wrap(ctx, &proto, doc, id)?)?;
    }
    Ok(array.into_value())
}

/// The handle of a single node, `null` when there is none.
fn wrap_one<'js>(
    ctx: &Ctx<'js>,
    this: &Object<'js>,
    doc: &Doc,
    id: Option<NodeId>,
) -> rquickjs::Result<JsValue<'js>> {
    let Some(id) = id else {
        return Ok(JsValue::new_null(ctx.clone()));
    };
    let proto = this
        .get_prototype()
        .ok_or_else(|| js_error(ctx, NOT_A_NODE))?;
    Ok(wrap(ctx, &proto, doc, id)?.into_value())
}

const NOT_A_NODE: &str = "不是 html.parse 得到的节点";

/// The tree node `this` refers to.
fn node_of<'a>(
    ctx: &Ctx<'_>,
    doc: &'a Doc,
    this: &Object<'_>,
) -> rquickjs::Result<NodeRef<'a, Node>> {
    this.get::<_, Option<u32>>(HANDLE)
        .ok()
        .flatten()
        .and_then(|handle| doc.node(handle))
        .ok_or_else(|| js_error(ctx, NOT_A_NODE))
}

fn selector(ctx: &Ctx<'_>, css: &str) -> rquickjs::Result<Selector> {
    Selector::parse(css).map_err(|e| js_error(ctx, format!("CSS 选择器无效：{css}（{e}）")))
}

/// The descendants of `node` matching `selector` (in document order); when `node` is an element it is `:scope`.
fn matches<'a>(
    node: NodeRef<'a, Node>,
    selector: &'a Selector,
) -> impl Iterator<Item = NodeId> + 'a {
    let scope = ElementRef::wrap(node);
    node.descendants()
        .skip(1)
        .filter_map(ElementRef::wrap)
        .filter(move |el| selector.matches_with_scope(el, scope))
        .map(|el| el.id())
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
fn prototype<'js>(ctx: &Ctx<'js>, doc: &Rc<Doc>) -> rquickjs::Result<Object<'js>> {
    let proto = Object::new(ctx.clone())?;

    let d = doc.clone();
    let select = move |ctx: Ctx<'js>, this: This<Object<'js>>, css: Coerced<String>| {
        let node = node_of(&ctx, &d, &this.0)?;
        let selector = selector(&ctx, &css.0)?;
        let ids: Vec<NodeId> = matches(node, &selector).collect();
        wrap_all(&ctx, &this.0, &d, ids)
    };
    proto.set("select", Function::new(ctx.clone(), select)?)?;

    let d = doc.clone();
    let select_one = move |ctx: Ctx<'js>, this: This<Object<'js>>, css: Coerced<String>| {
        let node = node_of(&ctx, &d, &this.0)?;
        let selector = selector(&ctx, &css.0)?;
        let first = matches(node, &selector).next();
        wrap_one(&ctx, &this.0, &d, first)
    };
    proto.set("selectOne", Function::new(ctx.clone(), select_one)?)?;

    let d = doc.clone();
    let attr = move |ctx: Ctx<'js>, this: This<Object<'js>>, name: Coerced<String>| {
        let node = node_of(&ctx, &d, &this.0)?;
        Ok::<_, rquickjs::Error>(
            ElementRef::wrap(node)
                .and_then(|el| el.value().attr(&name.0))
                .map(str::to_owned),
        )
    };
    proto.set("attr", Function::new(ctx.clone(), attr)?)?;

    // Read-only members (getters)
    let d = doc.clone();
    getter(&proto, "tag", move |ctx, this| {
        let node = node_of(&ctx, &d, &this)?;
        Ok(match ElementRef::wrap(node) {
            Some(el) => rquickjs::String::from_str(ctx, el.value().name())?.into_value(),
            None => JsValue::new_null(ctx),
        })
    })?;

    let d = doc.clone();
    getter(&proto, "attrs", move |ctx, this| {
        let node = node_of(&ctx, &d, &this)?;
        let attrs = Object::new(ctx.clone())?;
        if let Some(el) = ElementRef::wrap(node) {
            for (name, value) in el.value().attrs() {
                attrs.set(name, value)?;
            }
        }
        Ok(attrs.into_value())
    })?;

    let d = doc.clone();
    getter(&proto, "text", move |ctx, this| {
        let node = node_of(&ctx, &d, &this)?;
        let text = raw_text(node)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        Ok(rquickjs::String::from_str(ctx, &text)?.into_value())
    })?;

    let d = doc.clone();
    getter(&proto, "rawText", move |ctx, this| {
        let node = node_of(&ctx, &d, &this)?;
        Ok(rquickjs::String::from_str(ctx, &raw_text(node))?.into_value())
    })?;

    let d = doc.clone();
    getter(&proto, "html", move |ctx, this| {
        let node = node_of(&ctx, &d, &this)?;
        Ok(rquickjs::String::from_str(ctx, &inner_html(&d, node))?.into_value())
    })?;

    let d = doc.clone();
    getter(&proto, "outerHtml", move |ctx, this| {
        let node = node_of(&ctx, &d, &this)?;
        let html = match ElementRef::wrap(node) {
            Some(el) => el.html(),
            None => d.html.html(),
        };
        Ok(rquickjs::String::from_str(ctx, &html)?.into_value())
    })?;

    let d = doc.clone();
    getter(&proto, "children", move |ctx, this| {
        let node = node_of(&ctx, &d, &this)?;
        let ids: Vec<NodeId> = node
            .children()
            .filter_map(ElementRef::wrap)
            .map(|el| el.id())
            .collect();
        wrap_all(&ctx, &this, &d, ids)
    })?;

    let d = doc.clone();
    getter(&proto, "parent", move |ctx, this| {
        let node = node_of(&ctx, &d, &this)?;
        let parent = node.parent().map(|p| p.id());
        wrap_one(&ctx, &this, &d, parent)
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
