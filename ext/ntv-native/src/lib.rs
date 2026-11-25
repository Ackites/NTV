//!

mod application;
mod domain;
mod infrastructure;

use nsh_core::prelude::*;

pub use domain::{Category, Episode, PlayLine, VodDetail, VodPage, VodSummary};

use application::{catalog, extension};

#[native_module("ntv-native")]
fn native(registry: &mut Registry) {
    registry.module::<Catalog>();
    registry.module::<Extension>();
}

#[module]
pub struct Extension;

#[module]
impl Extension {
    pub async fn call(
        source: String,
        allowed_hosts: Vec<String>,
        name: String,
        args_json: String,
    ) -> Result<String, String> {
        extension::call(&source, &allowed_hosts, &name, &args_json)
            .await
            .map_err(|e| e.to_string())
    }
}

#[module]
pub struct Catalog;

#[module]
impl Catalog {
    pub fn normalize_api(input: String) -> Result<String, String> {
        catalog::normalize_api(&input).map_err(|e| e.to_string())
    }

    pub async fn categories(api: String) -> Result<Vec<Category>, String> {
        catalog::categories(&api).await.map_err(|e| e.to_string())
    }

    pub async fn videos(
        api: String,
        page: u32,
        category: Option<String>,
    ) -> Result<VodPage, String> {
        catalog::videos(&api, page, category.as_deref())
            .await
            .map_err(|e| e.to_string())
    }

    /// Page `page` of a keyword search (starting at 1).
    pub async fn search(api: String, keyword: String, page: u32) -> Result<VodPage, String> {
        catalog::search(&api, &keyword, page)
            .await
            .map_err(|e| e.to_string())
    }

    pub async fn detail(api: String, id: String) -> Result<Option<VodDetail>, String> {
        catalog::detail(&api, &id).await.map_err(|e| e.to_string())
    }
}
