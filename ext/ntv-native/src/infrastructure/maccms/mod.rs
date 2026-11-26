//!

pub mod endpoint;
mod json;
mod play;
pub mod plugin;
mod xml;

#[cfg(test)]
mod tests;

use std::fmt;

use crate::domain::SourceDetail;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Response {
    pub page: u32,
    pub page_count: u32,
    pub total: u32,
    pub items: Vec<SourceDetail>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParseError {
    Unrecognized(String),
    Malformed(String),
    Api(String),
}

impl fmt::Display for ParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unrecognized(head) => write!(f, "不是苹果 CMS 接口的响应：{head}"),
            Self::Malformed(message) => write!(f, "响应格式错误：{message}"),
            Self::Api(message) => write!(f, "资源站返回错误：{message}"),
        }
    }
}

pub fn parse(text: &str) -> Result<Response, ParseError> {
    let body = text.trim_start_matches('\u{feff}').trim_start();
    match body.as_bytes().first() {
        Some(b'{') => json::parse(body),
        // A web page (a site's home page, a firewall check page, a 404 page) is not an API response and is not treated as broken XML
        Some(b'<') if is_html(body) => Err(ParseError::Unrecognized(head(body))),
        Some(b'<') => xml::parse(body),
        _ => Err(ParseError::Unrecognized(head(body))),
    }
}

fn is_html(body: &str) -> bool {
    let start: String = body
        .chars()
        .take(64)
        .collect::<String>()
        .to_ascii_lowercase();
    start.starts_with("<!doctype html") || start.starts_with("<html")
}

fn head(body: &str) -> String {
    const LEN: usize = 40;
    let mut head: String = body.chars().take(LEN).collect();
    if body.chars().nth(LEN).is_some() {
        head.push('…');
    }
    head
}
