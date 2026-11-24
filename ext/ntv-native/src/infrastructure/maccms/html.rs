
pub(super) fn plain_text(html: &str) -> Option<String> {
    let mut text = String::with_capacity(html.len());
    let mut in_tag = false;
    for c in html.chars() {
        match c {
            '<' => in_tag = true,
            '>' if in_tag => {
                in_tag = false;
                text.push(' ');
            }
            _ if !in_tag => text.push(c),
            _ => {}
        }
    }
    let text = text
        .replace("&nbsp;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&amp;", "&");
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    (!text.is_empty()).then_some(text)
}

#[cfg(test)]
mod tests {
    use super::plain_text;

    #[test]
    fn 去标签与实体() {
        assert_eq!(
            plain_text("<p>班级中的高岭之花，佐藤小春。&nbsp; &nbsp;</p><p>A&amp;B &lt;3</p>"),
            Some("班级中的高岭之花，佐藤小春。 A&B <3".to_owned())
        );
        assert_eq!(plain_text("<p>&nbsp;</p>"), None);
        assert_eq!(plain_text("&amp;lt;"), Some("&lt;".to_owned()));
    }
}
