//! HLS playlist and DASH manifest request handlers (fetching, ad stripping, rewriting, redirects).

use std::sync::Arc;

use tokio::{
    io::{AsyncWrite, AsyncWriteExt, BufReader},
    net::tcp::OwnedReadHalf,
    sync::watch,
};
use url::Url;

use crate::cast::rewrite::{Route as RewriteRoute, rewrite as rewrite_hls_playlist};

use super::{
    dash::{
        authority_of, canonical_dash_upstream_url, dash_proxy_url, parse_dash_route,
        rewrite_dash_base_urls,
    },
    error::UpstreamError,
    http_proto::{HttpRequest, build_302_response, build_manifest_headers, build_status_response},
    relay::serve_http_bytes,
    server::{ConnCtx, ServerCore, sleep_or_cancel, wait_client_eof, write_all_flush},
    session::{MAX_CACHED_PLAYLISTS, RouteKind, SessionState},
    upstream::{MAX_MANIFEST_BYTES, maybe_decompress_manifest},
};

/// Serves a rewritten (and, for VOD media playlists, ad-stripped) HLS playlist.
pub(crate) async fn serve_hls_playlist<W: AsyncWrite + Unpin>(
    session: &Arc<SessionState>,
    url: &str,
    base: &str,
    is_head: bool,
    keep_alive: bool,
    ctx: &mut ConnCtx<'_, W>,
) -> bool {
    let cached = session
        .cached_playlists
        .read()
        .ok()
        .and_then(|map| map.get(url).cloned());

    let body = match cached {
        Some(bytes) => bytes,
        None => {
            let mut cancel_rx = session.subscribe_cancel();
            let fetched = fetch_manifest_with_retry(
                session,
                url,
                ctx.core,
                ctx.reader,
                &mut cancel_rx,
                ctx.shutdown,
            )
            .await;

            let (effective_url, raw_bytes) = match fetched {
                Ok(v) => v,
                Err(UpstreamError::Cancelled) => return false,
                Err(err) => {
                    session.record_error(&err);
                    log::warn!("ntv-player gateway: fetching HLS playlist failed ({url}): {err}");
                    let _ = write_all_flush(
                        ctx.writer,
                        &build_status_response(502, "Bad Gateway", &[]),
                    )
                    .await;
                    return false;
                }
            };

            let decoded = String::from_utf8_lossy(&raw_bytes);
            // Strip an optional UTF-8 BOM so `#EXTM3U` is never mistaken for a segment URI.
            let text = decoded.strip_prefix('\u{FEFF}').unwrap_or(&decoded);
            let rewritten = rewrite_hls_playlist(&effective_url, text, base, true);

            for (route, target) in rewritten.targets {
                let kind = match route {
                    RewriteRoute::List => RouteKind::List,
                    RewriteRoute::Relay => RouteKind::Relay,
                };
                session.allow_hls(kind, target);
            }

            let out_bytes = rewritten.playlist.into_bytes();
            if !session.media.is_live() && has_endlist(&out_bytes) {
                if let Ok(mut cache) = session.cached_playlists.write()
                    && cache.len() < MAX_CACHED_PLAYLISTS
                {
                    cache.insert(url.to_owned(), out_bytes.clone());
                }
                if let Some(prefetcher) = &session.prefetcher
                    && let Ok(text) = std::str::from_utf8(&out_bytes)
                    && let Ok(allowed) = session.allowed_hls.read()
                {
                    prefetcher.register_playlist(text, &allowed);
                }
            }
            out_bytes
        }
    };

    let headers = build_manifest_headers(
        "application/vnd.apple.mpegurl",
        body.len(),
        keep_alive,
        session.media.response_headers.as_ref(),
    );
    if ctx.writer.write_all(&headers).await.is_err() {
        return false;
    }
    if !is_head && ctx.writer.write_all(&body).await.is_err() {
        return false;
    }
    if ctx.writer.flush().await.is_err() {
        return false;
    }
    keep_alive
}

/// Dispatches a DASH loopback route (`/{token}/d/{scheme}/{authority}/{path}?{query}`) to either
/// manifest rewriting or segment proxying.
pub(crate) async fn serve_dash<W: AsyncWrite + Unpin>(
    session: &Arc<SessionState>,
    req: &HttpRequest,
    base: &str,
    is_head: bool,
    ctx: &mut ConnCtx<'_, W>,
) -> bool {
    let parsed = match parse_dash_route(&req.target, &session.id) {
        Ok(route) => route,
        Err(403) => {
            let _ =
                write_all_flush(ctx.writer, &build_status_response(403, "Forbidden", &[])).await;
            return false;
        }
        Err(_) => {
            let _ =
                write_all_flush(ctx.writer, &build_status_response(404, "Not Found", &[])).await;
            return false;
        }
    };

    if !session.is_dash_host_allowed(&parsed.authority) {
        let _ = write_all_flush(ctx.writer, &build_status_response(403, "Forbidden", &[])).await;
        return false;
    }

    if parsed.is_mpd_ext || session.is_dash_manifest(&parsed.upstream_url, &parsed.canonical_url) {
        return serve_dash_manifest(
            session,
            &parsed.upstream_url,
            &parsed.canonical_url,
            base,
            is_head,
            req.keep_alive,
            ctx,
        )
        .await;
    }

    serve_http_bytes(
        session,
        &parsed.upstream_url,
        req.range.as_deref(),
        is_head,
        req.keep_alive,
        "application/octet-stream",
        false,
        ctx,
    )
    .await
}

async fn serve_dash_manifest<W: AsyncWrite + Unpin>(
    session: &Arc<SessionState>,
    url: &str,
    canonical_requested: &str,
    base: &str,
    is_head: bool,
    keep_alive: bool,
    ctx: &mut ConnCtx<'_, W>,
) -> bool {
    let mut cancel_rx = session.subscribe_cancel();
    let fetched = fetch_manifest_with_retry(
        session,
        url,
        ctx.core,
        ctx.reader,
        &mut cancel_rx,
        ctx.shutdown,
    )
    .await;

    let (effective_url, raw_bytes) = match fetched {
        Ok(v) => v,
        Err(UpstreamError::Cancelled) => return false,
        Err(err) => {
            session.record_error(&err);
            log::warn!("ntv-player gateway: fetching DASH manifest failed ({url}): {err}");
            let _ =
                write_all_flush(ctx.writer, &build_status_response(502, "Bad Gateway", &[])).await;
            return false;
        }
    };

    // If upstream redirected the manifest, bounce FFmpeg with 302 so relative SegmentTemplate paths
    // resolve against the redirected upstream path and host.
    if let Ok(eff_parsed) = Url::parse(&effective_url)
        && let Some(canonical_eff) = canonical_dash_upstream_url(&eff_parsed)
        && canonical_eff != canonical_requested
        && let Some(auth) = authority_of(&eff_parsed)
        && let Some(location) = dash_proxy_url(base, &eff_parsed)
    {
        session.allow_dash_host(auth);
        session.register_dash_manifest(effective_url);
        session.register_dash_manifest(canonical_eff);
        let _ = write_all_flush(ctx.writer, &build_302_response(&location)).await;
        return false;
    }

    let xml = String::from_utf8_lossy(&raw_bytes);
    let (rewritten, hosts) = rewrite_dash_base_urls(&xml, base);
    for host in hosts {
        session.allow_dash_host(host);
    }
    let body = rewritten.into_bytes();

    let headers = build_manifest_headers(
        "application/dash+xml",
        body.len(),
        keep_alive,
        session.media.response_headers.as_ref(),
    );
    if ctx.writer.write_all(&headers).await.is_err() {
        return false;
    }
    if !is_head && ctx.writer.write_all(&body).await.is_err() {
        return false;
    }
    if ctx.writer.flush().await.is_err() {
        return false;
    }
    keep_alive
}

fn has_endlist(bytes: &[u8]) -> bool {
    const NEEDLE: &[u8] = b"#EXT-X-ENDLIST";
    bytes.windows(NEEDLE.len()).any(|w| w == NEEDLE)
}

async fn fetch_manifest_with_retry(
    session: &SessionState,
    url: &str,
    core: &ServerCore,
    reader: &mut BufReader<OwnedReadHalf>,
    cancel_rx: &mut watch::Receiver<bool>,
    shutdown: &mut watch::Receiver<bool>,
) -> Result<(String, Vec<u8>), UpstreamError> {
    let delays = &core.config.retry_backoffs;
    let mut attempt = 0usize;
    loop {
        if session.is_closed() || *shutdown.borrow() {
            return Err(UpstreamError::Cancelled);
        }
        let step = async {
            let mut resp = core.http.get(url, &session.headers, None).await?;
            let raw = resp
                .body
                .read_all_bounded(resp.content_length, MAX_MANIFEST_BYTES)
                .await?;
            let decoded = maybe_decompress_manifest(
                raw,
                resp.content_encoding.as_deref(),
                MAX_MANIFEST_BYTES,
            )?;
            Ok::<(String, Vec<u8>), UpstreamError>((resp.effective_url, decoded))
        };

        let result = tokio::select! {
            biased;
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    return Err(UpstreamError::Cancelled);
                }
                continue;
            }
            changed = cancel_rx.changed() => {
                if changed.is_err() || *cancel_rx.borrow() {
                    return Err(UpstreamError::Cancelled);
                }
                continue;
            }
            () = wait_client_eof(reader) => return Err(UpstreamError::Cancelled),
            res = step => res,
        };

        match result {
            Ok(ok) => return Ok(ok),
            Err(err) if attempt < delays.len() && !session.is_closed() && err.is_transient() => {
                let delay = delays[attempt];
                attempt += 1;
                log::warn!(
                    "ntv-player gateway: transient manifest error (attempt {attempt}), retrying in {}ms ({url}): {err}",
                    delay.as_millis()
                );
                if !sleep_or_cancel(delay, reader, cancel_rx, shutdown).await {
                    return Err(UpstreamError::Cancelled);
                }
            }
            Err(err) => return Err(err),
        }
    }
}
