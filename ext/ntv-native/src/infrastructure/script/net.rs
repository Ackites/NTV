
use super::{FetchFuture, Fetcher};
use crate::infrastructure::http::{self, Request};

/// Sends a request with nsh's network stack.
pub struct NshFetcher;

impl Fetcher for NshFetcher {
    fn send(&self, request: Request) -> FetchFuture {
        Box::pin(async move { http::send_once(&request).await.map_err(|e| e.to_string()) })
    }
}
