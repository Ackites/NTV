//! Global `html`: parses HTML with browser rules (`html5ever` tolerates broken/unclosed tags) and
//! queries elements via CSS selectors (`scraper`), replacing fragile regex scraping in plugins.
//!
//! Safety & performance invariants:
//! - Pre-charges a lower bound (`floor`) before parsing so pathological tag floods fail up front.
//! - Feeds input to `html5ever` in [`CHUNK`] slices so cancellation and [`PARSE_TIME`] take effect
//!   even on deeply nested pathological HTML.
//! - Caches compiled [`Selector`]s per worker thread and allocates node handles via `Object::new_proto`
//!   with a pre-interned `__node` atom.
//! - Prototype closures capture only `Rc<Doc>` (Rust data, zero JS references) so no GC cycles form.

use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::Rc,
    time::{Duration, Instant},
};

use ego_tree::{NodeId, NodeRef};
use html5ever::tendril::{StrTendril, TendrilSink};
use rquickjs::{
    Array, Atom, Ctx, Function, Object, Value as JsValue,
    function::This,
    object::{Accessor, Property},
};
use scraper::{ElementRef, Html, HtmlTreeSink, Node, Selector};

use super::{JsStr, Stop, js_error, stop_error};
use crate::i18n::tr;
use crate::infrastructure::script::memory::{self, Reservation};

/// Maximum HTML input size accepted by `html.parse`.
const MAX_INPUT: usize = 8 * 1024 * 1024;
/// Estimated memory per parsed DOM node (excluding text payload).
const NODE_BYTES: usize = 256;
/// Estimated memory per attribute (excluding name/value strings).
const ATTRIBUTE_BYTES: usize = 192;
/// Estimated memory cap for all HTML documents simultaneously alive in one call.
const MAX_HELD: usize = 128 * 1024 * 1024;
/// Wall-clock limit for a single `html.parse` call.
const PARSE_TIME: Duration = Duration::from_secs(5);
/// Slice size fed to `html5ever` between cancellation and timeout checks.
const CHUNK: usize = 16 * 1024;
/// Maximum JS node handles handed out per document.
const MAX_HANDLES: usize = 1_000_000;
/// Hidden non-enumerable property storing a node's handle index.
const HANDLE: &str = "__node";
/// Maximum compiled CSS selectors kept in the thread-local cache.
const SELECTOR_CACHE_CAP: usize = 128;

thread_local! {
    static SELECTOR_CACHE: RefCell<HashMap<String, Rc<Selector>>> = RefCell::new(HashMap::new());
}

fn compile_selector(ctx: &Ctx<'_>, css: &str) -> rquickjs::Result<Rc<Selector>> {
    if let Some(cached) = SELECTOR_CACHE.with_borrow(|c| c.get(css).cloned()) {
        return Ok(cached);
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
    Ok(parsed)
}

pub(super) fn install<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<()> {
    let html = Object::new(ctx.clone())?;
    let held = Rc::new(Cell::new(0));
    html.set(
        "parse",
        Function::new(ctx.clone(), move |ctx, text| parse(ctx, &held, text))?,
    )?;
    ctx.globals().set("html", html)
}

struct Doc {
    html: Html,
    handles: RefCell<Vec<NodeId>>,
    _charge: Charge,
}

struct Charge {
    held: Rc<Cell<usize>>,
    bytes: usize,
    total: Reservation,
}

impl Charge {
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

    fn raise(&mut self, bytes: usize) -> Result<(), String> {
        let Some(more) = bytes.checked_sub(self.bytes).filter(|&m| m > 0) else {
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

impl Drop for Charge {
    fn drop(&mut self) {
        self.held.set(self.held.get() - self.bytes);
    }
}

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

#[derive(Debug)]
enum Halt {
    Stopped(Stop),
    TooSlow,
}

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

fn measure(html: &Html) -> usize {
    html.tree
        .nodes()
        .map(|node| {
            NODE_BYTES
                + match node.value() {
                    Node::Element(el) => el
                        .attrs()
                        .map(|(k, v)| ATTRIBUTE_BYTES + k.len() + v.len())
                        .sum(),
                    Node::Text(t) => t.len(),
                    Node::Comment(c) => c.len(),
                    _ => 0,
                }
        })
        .sum()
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
    // Every `<` makes at least one node: refuse pages whose tags alone blow the memory budget
    // before `html5ever` allocates the DOM tree.
    let floor = raw
        .bytes()
        .filter(|&b| b == b'<')
        .count()
        .saturating_mul(NODE_BYTES)
        .saturating_add(raw.len());
    let mut charge = Charge::take(held, floor).map_err(|e| js_error(&ctx, e))?;
    let host = super::host(&ctx)?;
    let html = parse_in_pieces(raw, PARSE_TIME, || host.stopped()).map_err(|halt| match halt {
        Halt::Stopped(stop) => stop_error(&ctx, stop),
        Halt::TooSlow => js_error(&ctx, tr!("host.html_time", seconds = PARSE_TIME.as_secs())),
    })?;
    // Raise the reservation to the actual measured DOM size (attributes + text), or drop on OOM.
    charge
        .raise(measure(&html))
        .map_err(|e| js_error(&ctx, e))?;
    let doc = Rc::new(Doc {
        html,
        handles: RefCell::default(),
        _charge: charge,
    });
    let atom = Atom::from_str(ctx.clone(), HANDLE)?;
    let proto = prototype(&ctx, &doc, &atom)?;
    let root = doc.html.tree.root().id();
    wrap(&ctx, &proto, &atom, &doc, root)
}

#[inline]
fn wrap<'js>(
    ctx: &Ctx<'js>,
    proto: &Object<'js>,
    atom: &Atom<'js>,
    doc: &Doc,
    id: NodeId,
) -> rquickjs::Result<Object<'js>> {
    let handle = doc.handle(id).map_err(|e| js_error(ctx, e))?;
    let obj = Object::new_proto(ctx.clone(), Some(proto))?;
    obj.prop(atom.clone(), Property::from(handle))?;
    Ok(obj)
}

fn wrap_iter<'js>(
    ctx: &Ctx<'js>,
    this: &Object<'js>,
    atom: &Atom<'js>,
    doc: &Doc,
    ids: impl Iterator<Item = NodeId>,
) -> rquickjs::Result<JsValue<'js>> {
    let proto = this
        .get_prototype()
        .ok_or_else(|| js_error(ctx, tr!("host.not_a_node")))?;
    let array = Array::new(ctx.clone())?;
    for (i, id) in ids.enumerate() {
        array.set(i, wrap(ctx, &proto, atom, doc, id)?)?;
    }
    Ok(array.into_value())
}

fn wrap_one<'js>(
    ctx: &Ctx<'js>,
    this: &Object<'js>,
    atom: &Atom<'js>,
    doc: &Doc,
    id: Option<NodeId>,
) -> rquickjs::Result<JsValue<'js>> {
    match id {
        None => Ok(JsValue::new_null(ctx.clone())),
        Some(id) => {
            let proto = this
                .get_prototype()
                .ok_or_else(|| js_error(ctx, tr!("host.not_a_node")))?;
            Ok(wrap(ctx, &proto, atom, doc, id)?.into_value())
        }
    }
}

#[inline]
fn node_of<'a, 'js>(
    ctx: &Ctx<'js>,
    atom: &Atom<'js>,
    doc: &'a Doc,
    this: &Object<'js>,
) -> rquickjs::Result<NodeRef<'a, Node>> {
    this.get::<_, Option<u32>>(atom.clone())
        .ok()
        .flatten()
        .and_then(|h| doc.node(h))
        .ok_or_else(|| js_error(ctx, tr!("host.not_a_node")))
}

fn matches<'a>(node: NodeRef<'a, Node>, sel: &'a Selector) -> impl Iterator<Item = NodeId> + 'a {
    let scope = ElementRef::wrap(node);
    node.descendants()
        .skip(1)
        .filter_map(ElementRef::wrap)
        .filter(move |el| sel.matches_with_scope(el, scope))
        .map(|el| el.id())
}

fn collapsed_text(node: NodeRef<'_, Node>) -> String {
    let mut out = String::new();
    let mut space = false;
    for t in node.descendants().filter_map(|n| n.value().as_text()) {
        for ch in t.chars() {
            if ch.is_whitespace() {
                space = !out.is_empty();
            } else {
                if space {
                    out.push(' ');
                    space = false;
                }
                out.push(ch);
            }
        }
    }
    out
}

/// Builds the shared prototype for all node handles of `doc`: closures capture only Rust `Rc<Doc>`
/// and `Atom` (no JS object references), avoiding reference cycles with QuickJS GC.
fn prototype<'js>(
    ctx: &Ctx<'js>,
    doc: &Rc<Doc>,
    atom: &Atom<'js>,
) -> rquickjs::Result<Object<'js>> {
    let proto = Object::new(ctx.clone())?;

    let (d, a) = (doc.clone(), atom.clone());
    proto.set(
        "select",
        Function::new(
            ctx.clone(),
            move |ctx: Ctx<'js>, this: This<Object<'js>>, css: JsValue<'js>| {
                let node = node_of(&ctx, &a, &d, &this.0)?;
                let css = JsStr::from_value(&ctx, css)?;
                let sel = compile_selector(&ctx, css.as_str())?;
                wrap_iter(&ctx, &this.0, &a, &d, matches(node, &sel))
            },
        )?,
    )?;

    let (d, a) = (doc.clone(), atom.clone());
    proto.set(
        "selectOne",
        Function::new(
            ctx.clone(),
            move |ctx: Ctx<'js>, this: This<Object<'js>>, css: JsValue<'js>| {
                let node = node_of(&ctx, &a, &d, &this.0)?;
                let css = JsStr::from_value(&ctx, css)?;
                let sel = compile_selector(&ctx, css.as_str())?;
                wrap_one(&ctx, &this.0, &a, &d, matches(node, &sel).next())
            },
        )?,
    )?;

    let (d, a) = (doc.clone(), atom.clone());
    proto.set(
        "attr",
        Function::new(
            ctx.clone(),
            move |ctx: Ctx<'js>, this: This<Object<'js>>, name: JsValue<'js>| {
                let node = node_of(&ctx, &a, &d, &this.0)?;
                let name = JsStr::from_value(&ctx, name)?;
                let val = ElementRef::wrap(node).and_then(|el| el.value().attr(name.as_str()));
                super::string_or_null(&ctx, val)
            },
        )?,
    )?;

    macro_rules! prop_get {
        ($name:literal, |$ctx:ident, $this:ident, $doc:ident, $atom:ident, $node:ident| $body:expr) => {{
            let ($doc, $atom) = (doc.clone(), atom.clone());
            proto.prop(
                $name,
                Accessor::from(
                    move |$ctx: Ctx<'js>,
                          $this: This<Object<'js>>|
                          -> rquickjs::Result<JsValue<'js>> {
                        let $this = $this.0;
                        let $node = node_of(&$ctx, &$atom, &$doc, &$this)?;
                        $body
                    },
                )
                .enumerable(),
            )?;
        }};
    }

    prop_get!("tag", |ctx, _this, _d, _a, node| {
        super::string_or_null(&ctx, ElementRef::wrap(node).map(|el| el.value().name()))
    });
    prop_get!("attrs", |ctx, _this, _d, _a, node| {
        let attrs = Object::new(ctx.clone())?;
        if let Some(el) = ElementRef::wrap(node) {
            for (k, v) in el.value().attrs() {
                attrs.set(k, v)?;
            }
        }
        Ok(attrs.into_value())
    });
    prop_get!("text", |ctx, _this, _d, _a, node| {
        Ok(rquickjs::String::from_str(ctx, &collapsed_text(node))?.into_value())
    });
    prop_get!("rawText", |ctx, _this, _d, _a, node| {
        let raw: String = node
            .descendants()
            .filter_map(|n| n.value().as_text().map(|t| &**t))
            .collect();
        Ok(rquickjs::String::from_str(ctx, &raw)?.into_value())
    });
    prop_get!("html", |ctx, _this, d, _a, node| {
        let s = ElementRef::wrap(node).map_or_else(|| d.html.html(), |el| el.inner_html());
        Ok(rquickjs::String::from_str(ctx, &s)?.into_value())
    });
    prop_get!("outerHtml", |ctx, _this, d, _a, node| {
        let s = ElementRef::wrap(node).map_or_else(|| d.html.html(), |el| el.html());
        Ok(rquickjs::String::from_str(ctx, &s)?.into_value())
    });
    prop_get!("children", |ctx, this, d, a, node| {
        wrap_iter(
            &ctx,
            &this,
            &a,
            &d,
            node.children().filter_map(ElementRef::wrap).map(|e| e.id()),
        )
    });
    prop_get!("parent", |ctx, this, d, a, node| {
        wrap_one(&ctx, &this, &a, &d, node.parent().map(|p| p.id()))
    });

    Ok(proto)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn measure_counts_attributes_and_text() {
        let bare = measure(&Html::parse_document("<p>hi</p>"));
        let rich = measure(&Html::parse_document(r#"<p id="a" class="bb">hi</p>"#));
        assert_eq!(rich - bare, 2 * ATTRIBUTE_BYTES + 2 + 1 + 5 + 2);
        let longer = measure(&Html::parse_document("<p>hello</p>"));
        assert_eq!(longer - bare, 3);
    }

    #[test]
    fn parsing_in_pieces_gives_the_same_document() {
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
        let page = "<div>".repeat(30_000);
        let started = Instant::now();
        let halted = parse_in_pieces(&page, Duration::from_millis(100), || None);
        assert!(matches!(halted, Err(Halt::TooSlow)), "{halted:?}");
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "{:?}",
            started.elapsed()
        );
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
        assert!(charge.raise(200).is_err());
        assert_eq!(held.get(), MAX_HELD - 50);
        charge.raise(10).unwrap();
        assert_eq!(held.get(), MAX_HELD - 50);
        charge.raise(100).unwrap();
        assert_eq!(held.get(), MAX_HELD);
        assert!(Charge::take(&held, 1).is_err());
        drop(charge);
        assert_eq!(held.get(), MAX_HELD - 100);
    }
}
