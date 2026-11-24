//! `<rss><list page pagecount pagesize recordcount><video>…</video></list><class><ty id>名称</ty></class></rss>`。

use roxmltree::{Document, Node};

use super::{ParseError, Response, head, html, play};
use crate::domain::{Category, VodDetail, VodSummary};

pub(super) fn parse(text: &str) -> Result<Response, ParseError> {
    let doc = Document::parse(text).map_err(|e| ParseError::Malformed(e.to_string()))?;
    let root = doc.root_element();
    if !root.has_tag_name("rss") {
        // Most likely a web page or an error page
        return Err(ParseError::Unrecognized(head(text)));
    }
    let list = child(root, "list");
    let items: Vec<VodDetail> = list
        .into_iter()
        .flat_map(|list| list.children())
        .filter(|n| n.has_tag_name("video"))
        .filter_map(video)
        .collect();
    let categories = root
        .descendants()
        .find(|n| n.has_tag_name("class"))
        .into_iter()
        .flat_map(|class| class.children())
        .filter(|n| n.has_tag_name("ty"))
        .filter_map(category)
        .collect();
    let attr = |name: &str| {
        list.and_then(|l| l.attribute(name))
            .and_then(|v| v.trim().parse::<u32>().ok())
    };
    Ok(Response {
        page: attr("page").unwrap_or(1),
        page_count: attr("pagecount").unwrap_or(1),
        total: attr("recordcount").unwrap_or(items.len() as u32),
        categories,
        items,
    })
}

fn category(ty: Node<'_, '_>) -> Option<Category> {
    let id = ty.attribute("id")?.trim();
    let name = ty.text()?.trim();
    (!id.is_empty() && !name.is_empty()).then(|| Category {
        id: id.to_owned(),
        name: name.to_owned(),
        parent_id: None,
    })
}

fn video(node: Node<'_, '_>) -> Option<VodDetail> {
    let summary = VodSummary {
        id: text(node, "id")?,
        name: text(node, "name")?,
        pic: text(node, "pic"),
        remarks: text(node, "note"),
        year: text(node, "year").filter(|year| year != "0"),
        area: text(node, "area"),
        type_name: text(node, "type"),
        category_id: text(node, "tid"),
        updated_at: text(node, "last"),
    };
    let lines = child(node, "dl")
        .into_iter()
        .flat_map(|dl| dl.children())
        .filter(|n| n.has_tag_name("dd"))
        .enumerate()
        .filter_map(|(i, dd)| {
            play::line(
                dd.attribute("flag").unwrap_or(""),
                dd.text().unwrap_or(""),
                i,
            )
        })
        .collect();
    Some(VodDetail {
        summary,
        actor: text(node, "actor"),
        director: text(node, "director"),
        content: text(node, "des").and_then(|c| html::plain_text(&c)),
        lines: play::sorted(lines),
    })
}

fn child<'a, 'input>(node: Node<'a, 'input>, tag: &str) -> Option<Node<'a, 'input>> {
    node.children().find(|n| n.has_tag_name(tag))
}

fn text(node: Node<'_, '_>, tag: &str) -> Option<String> {
    let text = child(node, tag)?.text()?.trim();
    (!text.is_empty()).then(|| text.to_owned())
}
