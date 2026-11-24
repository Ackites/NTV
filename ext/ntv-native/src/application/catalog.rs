//!

use std::fmt;

use crate::{
    domain::{Category, VodDetail, VodPage},
    infrastructure::{
        http::{self, HttpError},
        maccms::{
            self, ParseError,
            endpoint::{self, EndpointError},
        },
    },
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CatalogError {
    Endpoint(EndpointError),
    Http(HttpError),
    Parse(ParseError),
}

impl fmt::Display for CatalogError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Endpoint(e) => e.fmt(f),
            Self::Http(e) => e.fmt(f),
            Self::Parse(e) => e.fmt(f),
        }
    }
}

impl From<EndpointError> for CatalogError {
    fn from(e: EndpointError) -> Self {
        Self::Endpoint(e)
    }
}

impl From<HttpError> for CatalogError {
    fn from(e: HttpError) -> Self {
        Self::Http(e)
    }
}

impl From<ParseError> for CatalogError {
    fn from(e: ParseError) -> Self {
        Self::Parse(e)
    }
}

pub fn normalize_api(input: &str) -> Result<String, CatalogError> {
    Ok(endpoint::normalize(input)?)
}

pub async fn categories(api: &str) -> Result<Vec<Category>, CatalogError> {
    Ok(request(api, &[("ac", "list")]).await?.categories)
}

pub async fn videos(api: &str, page: u32, category: Option<&str>) -> Result<VodPage, CatalogError> {
    let page = page.max(1).to_string();
    let mut query = vec![("ac", "detail"), ("pg", page.as_str())];
    if let Some(category) = category.map(str::trim).filter(|c| !c.is_empty()) {
        query.push(("t", category));
    }
    Ok(request(api, &query).await?.into_page())
}

pub async fn search(api: &str, keyword: &str, page: u32) -> Result<VodPage, CatalogError> {
    let keyword = keyword.trim();
    if keyword.is_empty() {
        return Ok(VodPage {
            page: 1,
            page_count: 1,
            ..VodPage::default()
        });
    }
    let page = page.max(1).to_string();
    let query = [("ac", "detail"), ("wd", keyword), ("pg", page.as_str())];
    Ok(request(api, &query).await?.into_page())
}

pub async fn detail(api: &str, id: &str) -> Result<Option<VodDetail>, CatalogError> {
    let mut items = request(api, &[("ac", "detail"), ("ids", id)]).await?.items;
    let index = items.iter().position(|v| v.summary.id == id).unwrap_or(0);
    Ok((index < items.len()).then(|| items.swap_remove(index)))
}

async fn request(api: &str, query: &[(&str, &str)]) -> Result<maccms::Response, CatalogError> {
    let base = endpoint::normalize(api)?;
    let text = http::get_text(&endpoint::url(&base, query)).await?;
    Ok(maccms::parse(&text)?)
}
