//!

pub mod endpoint;
mod html;
mod json;
mod play;
mod xml;

#[cfg(test)]
mod tests;

use std::fmt;

use crate::domain::{Category, VodDetail, VodPage};

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Response {
    pub page: u32,
    pub page_count: u32,
    pub total: u32,
    pub categories: Vec<Category>,
    pub items: Vec<VodDetail>,
}

impl Response {
    pub fn into_page(self) -> VodPage {
        VodPage {
            page: self.page,
            page_count: self.page_count.max(self.page),
            total: self.total,
            items: self.items.into_iter().map(|v| v.summary).collect(),
        }
    }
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
        Some(b'<') => xml::parse(body),
        _ => Err(ParseError::Unrecognized(head(body))),
    }
}

fn head(body: &str) -> String {
    const LEN: usize = 40;
    let mut head: String = body.chars().take(LEN).collect();
    if body.chars().nth(LEN).is_some() {
        head.push('…');
    }
    head
}
