
use super::{FetchFuture, Fetcher};
use crate::infrastructure::http;

/// Sends a request with nsh's network stack.
pub struct NshFetcher;

impl Fetcher for NshFetcher {
    fn get(&self, url: &str, headers: Vec<(String, String)>) -> FetchFuture {
        let url = url.to_owned();
        Box::pin(async move {
            http::get_text_with(&url, &headers)
                .await
                .map_err(|e| e.to_string())
        })
    }
}
