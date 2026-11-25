//!

mod application;
mod domain;
mod infrastructure;

use nsh_core::prelude::*;

pub use domain::{
    Category, Episode, ExtensionManifest, Media, MediaDetail, MediaList, MediaPage, Person,
    PlayLine, VodDetail, VodPage, VodSummary,
};

use application::{catalog, library};

#[native_module("ntv-native")]
fn native(registry: &mut Registry) {
    registry.module::<Catalog>();
    registry.module::<Library>();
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

#[module]
pub struct Library;

#[module]
impl Library {
    pub fn builtins() -> Vec<String> {
        library::BUILTINS.iter().map(|s| (*s).to_owned()).collect()
    }

    pub fn manifest(source: String) -> Result<ExtensionManifest, String> {
        ExtensionManifest::parse(&source).map_err(|e| e.to_string())
    }

    pub async fn lists(source: String) -> Result<Vec<MediaList>, String> {
        library::lists(&source, fetcher())
            .await
            .map_err(|e| e.to_string())
    }

    /// Page `page` of a ranking (starting at 1).
    pub async fn list(source: String, list_id: String, page: u32) -> Result<MediaPage, String> {
        library::list(&source, fetcher(), &list_id, page)
            .await
            .map_err(|e| e.to_string())
    }

    pub async fn detail(source: String, id: String) -> Result<Option<MediaDetail>, String> {
        library::detail(&source, fetcher(), &id)
            .await
            .map_err(|e| e.to_string())
    }

    /// Page `page` of a keyword search (starting at 1).
    pub async fn search(source: String, keyword: String, page: u32) -> Result<MediaPage, String> {
        library::search(&source, fetcher(), &keyword, page)
            .await
            .map_err(|e| e.to_string())
    }
}

fn fetcher() -> std::rc::Rc<dyn infrastructure::script::Fetcher> {
    std::rc::Rc::new(infrastructure::script::NshFetcher)
}
