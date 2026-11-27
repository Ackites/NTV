//! The real network and timers on the engine thread: nsh's `fetch` (unified UA and timeout, no automatic redirects; at most
//! [`host_limit::PER_HOST`] requests per site at once) and `timer`.
//! Calls on plugin threads come here through [`super::worker`].

use std::time::Duration;

use super::{
    host_limit,
    http::{self, Request},
    script::{FetchFuture, Fetcher, SleepFuture, Timer},
    worker::Engine,
};

/// Sends a request with nsh's network stack.
struct NshFetcher;

impl Fetcher for NshFetcher {
    fn send(&self, request: Request) -> FetchFuture {
        Box::pin(async move {
            // Concurrent requests to one site are capped and the rest queue (host_limit)
            let _permit = host_limit::acquire(&request.url).await;
            http::send_once(&request).await.map_err(|e| e.to_string())
        })
    }
}

/// Waits with nsh's timer.
struct NshTimer;

impl Timer for NshTimer {
    fn sleep(&self, duration: Duration) -> SleepFuture {
        Box::pin(nsh_core::prelude::timer(duration))
    }
}

/// The network and timers on the engine thread.
pub fn engine() -> Engine {
    Engine {
        fetcher: std::rc::Rc::new(NshFetcher),
        timer: std::rc::Rc::new(NshTimer),
    }
}
