//! `<rss><list page pagecount pagesize recordcount><video>…</video></list><class><ty id>名称</ty></class></rss>`。

use roxmltree::{Document, Node};

use super::{ParseError, Response, head, play};
use crate::domain::{SourceDetail, SourceItem};

pub(super) fn parse(text: &str) -> Result<Response, ParseError> {
    let doc = Document::parse(text).map_err(|e| ParseError::Malformed(e.to_string()))?;
    let root = doc.root_element();
    if !root.has_tag_name("rss") {
        // Most likely a web page or an error page
        return Err(ParseError::Unrecognized(head(text)));
    }
    let list = child(root, "list");
    let items: Vec<SourceDetail> = list
        .into_iter()
        .flat_map(|list| list.children())
        .filter(|n| n.has_tag_name("video"))
        .filter_map(video)
        .collect();
    let attr = |name: &str| {
        list.and_then(|l| l.attribute(name))
            .and_then(|v| v.trim().parse::<u32>().ok())
    };
    Ok(Response {
        page: attr("page").unwrap_or(1),
        page_count: attr("pagecount").unwrap_or(1),
        total: attr("recordcount").unwrap_or(items.len() as u32),
        items,
    })
}

fn video(node: Node<'_, '_>) -> Option<SourceDetail> {
    let item = SourceItem {
        id: text(node, "id")?,
        title: text(node, "name")?,
        poster: text(node, "pic"),
        remarks: text(node, "note"),
        year: text(node, "year").filter(|year| year != "0"),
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
    Some(SourceDetail {
        item,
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
