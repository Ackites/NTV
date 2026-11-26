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
    let items = request(api, &[("ac", "detail"), ("ids", id)]).await?.items;
    Ok(pick(items, id))
}

///
fn pick(mut items: Vec<VodDetail>, id: &str) -> Option<VodDetail> {
    match items.iter().position(|v| v.summary.id == id) {
        Some(index) => Some(items.swap_remove(index)),
        None if items.len() == 1 => items.pop(),
        None => None,
    }
}

async fn request(api: &str, query: &[(&str, &str)]) -> Result<maccms::Response, CatalogError> {
    let base = endpoint::normalize(api)?;
    let text = http::get_text(&endpoint::url(&base, query)).await?;
    Ok(maccms::parse(&text)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::VodSummary;

    fn vod(id: &str) -> VodDetail {
        VodDetail {
            summary: VodSummary {
                id: id.to_owned(),
                ..VodSummary::default()
            },
            ..VodDetail::default()
        }
    }

    #[test]
    fn 详情只取请求的那一部() {
        let id = |v: Option<VodDetail>| v.map(|v| v.summary.id);
        assert_eq!(id(pick(vec![vod("7")], "7")), Some("7".to_owned()));
        // A single returned work is taken (a few sites write ids differently, with a leading zero)
        assert_eq!(id(pick(vec![vod("07")], "7")), Some("07".to_owned()));
        assert_eq!(
            id(pick(vec![vod("1"), vod("7"), vod("9")], "7")),
            Some("7".to_owned())
        );
        assert_eq!(id(pick(vec![vod("1"), vod("9")], "7")), None);
        assert_eq!(id(pick(Vec::new(), "7")), None);
    }
}
