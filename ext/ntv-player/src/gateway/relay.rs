//! HTTP(S) byte-range segment and progressive stream relaying with retries, keep-alive safety,
//! and VOD HLS ahead-prefetch integration.

use std::sync::Arc;

use tokio::{
    io::{AsyncWrite, AsyncWriteExt, BufReader},
    net::tcp::OwnedReadHalf,
    sync::watch,
};

use super::{
    error::UpstreamError,
    http_proto::{build_416_response, build_media_headers, build_status_response},
    range::{ByteRange, parse_content_range},
    server::{ConnCtx, ServerCore, sleep_or_cancel, wait_client_eof, write_all_flush},
    session::SessionState,
    upstream::{UpstreamBody, UpstreamResponse},
};

/// Maximum prefix bytes discarded when emulating a non-zero Range over a non-range HTTP upstream.
const MAX_RANGE_SKIP_BYTES: u64 = 2 * 1024 * 1024;

/// Proxies an HTTP(S) segment, key, init map, or progressive file honoring RFC 9110 Range,
/// keep-alive safety, bounded VOD prefetching, and pre-header transient retries.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn serve_http_bytes<W: AsyncWrite + Unpin>(
    session: &Arc<SessionState>,
    url: &str,
    range_header: Option<&str>,
    is_head: bool,
    allow_keep_alive: bool,
    fallback_mime: &str,
    allow_prefetch: bool,
    ctx: &mut ConnCtx<'_, W>,
) -> bool {
    if session.is_closed() {
        return false;
    }
    let parsed_range = range_header.and_then(ByteRange::parse);
    let mut cancel_rx = session.subscribe_cancel();

    // Serve from the bounded VOD HLS ahead-prefetch buffer when hit while scheduling next segments.
    if allow_prefetch && let Some(prefetcher) = &session.prefetcher {
        let prefetched = tokio::select! {
            biased;
            changed = ctx.shutdown.changed() => {
                if changed.is_err() || *ctx.shutdown.borrow() {
                    return false;
                }
                None
            }
            data = prefetcher.take_and_schedule(
                url,
                is_head,
                &session.headers,
                &ctx.core.http,
                &mut cancel_rx,
            ) => data,
        };
        if let Some(data) = prefetched {
            return serve_buffered_bytes(
                session,
                &data,
                parsed_range,
                is_head,
                allow_keep_alive,
                fallback_mime,
                ctx.writer,
            )
            .await;
        }
        if session.is_closed() || *ctx.shutdown.borrow() {
            return false;
        }
    }

    // Retry transient upstream errors strictly before sending response headers.
    let mut resp = match open_http_with_retry(
        session,
        url,
        parsed_range,
        ctx.core,
        ctx.reader,
        &mut cancel_rx,
        ctx.shutdown,
    )
    .await
    {
        Ok(resp) => resp,
        Err(UpstreamError::RangeNotSatisfiable { total }) => {
            let _ = write_all_flush(ctx.writer, &build_416_response(total)).await;
            return false;
        }
        Err(UpstreamError::Cancelled) => return false,
        Err(err) => {
            session.record_error(&err);
            log::warn!("ntv-player gateway: upstream open failed ({url}): {err}");
            let _ =
                write_all_flush(ctx.writer, &build_status_response(502, "Bad Gateway", &[])).await;
            return false;
        }
    };

    let plan = match plan_http_response(parsed_range, &resp) {
        ResponsePlan::Send(plan) => plan,
        ResponsePlan::Unsatisfiable(total) => {
            let _ = write_all_flush(ctx.writer, &build_416_response(total)).await;
            return false;
        }
        ResponsePlan::InvalidUpstream(reason) => {
            let err = UpstreamError::Network(reason.to_owned());
            session.record_error(&err);
            log::warn!("ntv-player gateway: invalid upstream response ({url}): {reason}");
            let _ =
                write_all_flush(ctx.writer, &build_status_response(502, "Bad Gateway", &[])).await;
            return false;
        }
    };

    // If upstream ignored a non-zero Range with 200 OK and we chose to emulate it, skip prefix
    // bytes BEFORE writing headers so an upstream read error still produces a clean 502.
    let leftover = if !is_head && plan.skip_bytes > 0 {
        match discard_prefix(
            &mut resp.body,
            plan.skip_bytes,
            ctx.reader,
            &mut cancel_rx,
            ctx.shutdown,
        )
        .await
        {
            Ok(extra) => extra,
            Err(err) => {
                if !matches!(err, UpstreamError::Cancelled) {
                    session.record_error(&err);
                    let _ = write_all_flush(
                        ctx.writer,
                        &build_status_response(502, "Bad Gateway", &[]),
                    )
                    .await;
                }
                return false;
            }
        }
    } else {
        Vec::new()
    };

    // Never pair `Content-Range: .../*` (unknown entity total) with HTTP/1.1 keep-alive.
    let mut keep_alive =
        allow_keep_alive && plan.size.is_some() && (!plan.partial || plan.total.is_some());

    let header_bytes = build_media_headers(
        plan.partial,
        plan.range_start,
        plan.size,
        plan.total,
        keep_alive,
        session.media.response_headers.as_ref(),
        fallback_mime,
    );
    if ctx.writer.write_all(&header_bytes).await.is_err() {
        return false;
    }

    // Headers are now committed on the wire: any upstream error from here MUST close the socket
    // cleanly without ever injecting `HTTP/1.1 502` into the response body.
    if !is_head {
        let mut already_sent = 0u64;
        if !leftover.is_empty() {
            let take = match plan.size {
                Some(limit) => (leftover.len() as u64).min(limit) as usize,
                None => leftover.len(),
            };
            if take > 0 {
                if ctx.writer.write_all(&leftover[..take]).await.is_err() {
                    return false;
                }
                already_sent = take as u64;
            }
        }
        let remaining_limit = plan.size.map(|limit| limit.saturating_sub(already_sent));
        match stream_upstream_body(
            &mut resp.body,
            remaining_limit,
            ctx.reader,
            ctx.writer,
            &mut cancel_rx,
            ctx.shutdown,
        )
        .await
        {
            Ok(sent_more) => {
                let total_sent = already_sent + sent_more;
                if let Some(expected) = plan.size
                    && total_sent != expected
                {
                    keep_alive = false;
                }
            }
            Err(UpstreamError::Cancelled) => return false,
            Err(err) => {
                session.record_error(&err);
                log::warn!("ntv-player gateway: mid-body upstream read failed ({url}): {err}");
                return false;
            }
        }
    }

    if ctx.writer.flush().await.is_err() {
        return false;
    }
    keep_alive
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PlannedHttpResponse {
    pub(crate) partial: bool,
    pub(crate) range_start: u64,
    pub(crate) size: Option<u64>,
    pub(crate) total: Option<u64>,
    pub(crate) skip_bytes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ResponsePlan {
    Send(PlannedHttpResponse),
    Unsatisfiable(Option<u64>),
    /// Upstream sent an invalid `206 Partial Content` (e.g. non-zero offset with neither
    /// `Content-Range` span nor `Content-Length`), which cannot be represented validly in HTTP/1.1.
    InvalidUpstream(&'static str),
}

pub(crate) fn plan_http_response(
    requested: Option<ByteRange>,
    resp: &UpstreamResponse,
) -> ResponsePlan {
    let Some(range) = requested else {
        return ResponsePlan::Send(PlannedHttpResponse {
            partial: false,
            range_start: 0,
            size: resp.content_length,
            total: resp.content_length,
            skip_bytes: 0,
        });
    };

    let parsed_cr = resp.content_range.as_deref().and_then(parse_content_range);

    if resp.status == 206 {
        let cr_total = parsed_cr.and_then(|c| c.total);
        let cr_span = parsed_cr.and_then(|c| c.span);

        let range_start = match (cr_span, range) {
            (Some((s, _)), _) => s,
            (None, ByteRange::From { first, .. }) => first,
            (None, ByteRange::Suffix(n)) => cr_total.map_or(0, |t| t.saturating_sub(n)),
        };

        // Resolve complete entity length from upstream Content-Range (ignoring `/*`), or from
        // `range_start + opened` for open-ended ranges (`Range: bytes=0-`) so we never emit `/*`
        // when the total is already known.
        let total = cr_total.or_else(|| match range {
            ByteRange::From { last: None, .. } => resp
                .content_length
                .and_then(|len| range_start.checked_add(len)),
            _ => None,
        });

        let cr_len = cr_span.and_then(|(s, e)| e.checked_sub(s)?.checked_add(1));
        let opened = resp.content_length.or(cr_len);

        if let Some(t) = total {
            if t == 0 || range_start >= t {
                return ResponsePlan::Unsatisfiable(Some(t));
            }
            // Reject out-of-bounds `bytes=first-...` even when a misbehaving upstream sends a
            // smaller `Content-Range` span such as `bytes 0-99/100` for `Range: bytes=200-300`.
            if let ByteRange::From { first, .. } = range
                && first >= t
            {
                return ResponsePlan::Unsatisfiable(Some(t));
            }
            let max_end = match (cr_span, range) {
                (Some((up_start, up_end)), ByteRange::From { first, last }) => {
                    if up_start == first {
                        last.map_or(t - 1, |l| l.min(t - 1))
                    } else {
                        // Upstream served a different starting offset; stay consistent with it.
                        up_end.min(t - 1)
                    }
                }
                (Some((_, up_end)), ByteRange::Suffix(_)) => up_end.min(t - 1),
                (None, ByteRange::From { last, .. }) => last.map_or(t - 1, |l| l.min(t - 1)),
                (None, ByteRange::Suffix(_)) => t - 1,
            };
            let Some(want_len) = max_end
                .checked_sub(range_start)
                .and_then(|diff| diff.checked_add(1))
            else {
                return ResponsePlan::Unsatisfiable(Some(t));
            };
            let size = opened.map_or(want_len, |o| o.min(want_len));
            if size == 0 {
                return ResponsePlan::Unsatisfiable(Some(t));
            }
            return ResponsePlan::Send(PlannedHttpResponse {
                partial: true,
                range_start,
                size: Some(size),
                total: Some(t),
                skip_bytes: 0,
            });
        }

        let fallback_req_len = match range {
            ByteRange::From {
                first,
                last: Some(last),
            } => last.checked_sub(first).and_then(|d| d.checked_add(1)),
            _ => None,
        };
        let size = opened.or(fallback_req_len);
        if size == Some(0) {
            return ResponsePlan::Unsatisfiable(None);
        }
        // RFC 9110 §15.3.7: never emit `206 Partial Content` without a valid `Content-Range`
        // (which requires a known byte length).
        let Some(known_size) = size else {
            return if range_start == 0 {
                ResponsePlan::Send(PlannedHttpResponse {
                    partial: false,
                    range_start: 0,
                    size: None,
                    total: None,
                    skip_bytes: 0,
                })
            } else {
                ResponsePlan::InvalidUpstream(
                    "upstream 206 missing both Content-Range and Content-Length",
                )
            };
        };
        return ResponsePlan::Send(PlannedHttpResponse {
            partial: true,
            range_start,
            size: Some(known_size),
            total: None,
            skip_bytes: 0,
        });
    }

    // Upstream returned 200 OK (ignoring Range header, common on CDNs serving HLS segments).
    let up_len = resp.content_length;
    if let Some(t) = up_len {
        let Some(resolved) = range.resolve(t) else {
            return ResponsePlan::Unsatisfiable(Some(t));
        };
        if resolved.start == 0 {
            return ResponsePlan::Send(PlannedHttpResponse {
                partial: true,
                range_start: 0,
                size: Some(resolved.len()),
                total: Some(t),
                skip_bytes: 0,
            });
        }
        if resolved.start <= MAX_RANGE_SKIP_BYTES {
            return ResponsePlan::Send(PlannedHttpResponse {
                partial: true,
                range_start: resolved.start,
                size: Some(resolved.len()),
                total: Some(t),
                skip_bytes: resolved.start,
            });
        }
        // RFC 9110 §14.2: fall back cleanly to 200 OK when upstream refuses Range at large offset.
        return ResponsePlan::Send(PlannedHttpResponse {
            partial: false,
            range_start: 0,
            size: Some(t),
            total: Some(t),
            skip_bytes: 0,
        });
    }

    // Unknown-length chunked 200 OK when client sent Range: serve as 200 OK with Connection: close.
    ResponsePlan::Send(PlannedHttpResponse {
        partial: false,
        range_start: 0,
        size: None,
        total: None,
        skip_bytes: 0,
    })
}

async fn serve_buffered_bytes<W: AsyncWrite + Unpin>(
    session: &SessionState,
    data: &[u8],
    parsed_range: Option<ByteRange>,
    is_head: bool,
    allow_keep_alive: bool,
    fallback_mime: &str,
    writer: &mut W,
) -> bool {
    let total = data.len() as u64;
    let (partial, offset, size) = match parsed_range {
        None => (false, 0u64, total),
        Some(r) => match r.resolve(total) {
            Some(resolved) => (true, resolved.start, resolved.len()),
            None => {
                let _ = write_all_flush(writer, &build_416_response(Some(total))).await;
                return false;
            }
        },
    };

    let headers = build_media_headers(
        partial,
        offset,
        Some(size),
        Some(total),
        allow_keep_alive,
        session.media.response_headers.as_ref(),
        fallback_mime,
    );
    if writer.write_all(&headers).await.is_err() {
        return false;
    }
    if !is_head && size > 0 {
        let start = offset as usize;
        let end = start + size as usize;
        if writer.write_all(&data[start..end]).await.is_err() {
            return false;
        }
    }
    if writer.flush().await.is_err() {
        return false;
    }
    allow_keep_alive
}

async fn open_http_with_retry(
    session: &SessionState,
    url: &str,
    range: Option<ByteRange>,
    core: &ServerCore,
    reader: &mut BufReader<OwnedReadHalf>,
    cancel_rx: &mut watch::Receiver<bool>,
    shutdown: &mut watch::Receiver<bool>,
) -> Result<UpstreamResponse, UpstreamError> {
    let delays = &core.config.retry_backoffs;
    let mut attempt = 0usize;
    loop {
        if session.is_closed() || *shutdown.borrow() {
            return Err(UpstreamError::Cancelled);
        }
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
            res = core.http.get(url, &session.headers, range) => res,
        };

        match result {
            Ok(resp) => return Ok(resp),
            Err(err) if attempt < delays.len() && !session.is_closed() && err.is_transient() => {
                let delay = delays[attempt];
                attempt += 1;
                log::warn!(
                    "ntv-player gateway: transient upstream error (attempt {attempt}), retrying in {}ms ({url}): {err}",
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

/// Discards exactly `to_skip` leading bytes from `body`, returning any trailing bytes from the
/// straddling chunk so the caller writes them right after the response headers.
async fn discard_prefix(
    body: &mut UpstreamBody,
    mut to_skip: u64,
    reader: &mut BufReader<OwnedReadHalf>,
    cancel_rx: &mut watch::Receiver<bool>,
    shutdown: &mut watch::Receiver<bool>,
) -> Result<Vec<u8>, UpstreamError> {
    while to_skip > 0 {
        let step = tokio::select! {
            biased;
            changed = shutdown.changed() => {
                let _ = changed;
                return Err(UpstreamError::Cancelled);
            }
            changed = cancel_rx.changed() => {
                let _ = changed;
                return Err(UpstreamError::Cancelled);
            }
            () = wait_client_eof(reader) => return Err(UpstreamError::Cancelled),
            res = body.next_chunk_with(|slice| {
                let len = slice.len() as u64;
                let res = if len > to_skip {
                    (to_skip, Some(slice[to_skip as usize..].to_vec()))
                } else {
                    (len, None)
                };
                async move { Ok(res) }
            }) => res?,
        };
        let Some((consumed, leftover)) = step else {
            return Err(UpstreamError::Network(
                "unexpected EOF while skipping range prefix".to_owned(),
            ));
        };
        to_skip = to_skip.saturating_sub(consumed);
        if let Some(extra) = leftover {
            return Ok(extra);
        }
    }
    Ok(Vec::new())
}

async fn stream_upstream_body<W: AsyncWrite + Unpin>(
    body: &mut UpstreamBody,
    limit: Option<u64>,
    reader: &mut BufReader<OwnedReadHalf>,
    writer: &mut W,
    cancel_rx: &mut watch::Receiver<bool>,
    shutdown: &mut watch::Receiver<bool>,
) -> Result<u64, UpstreamError> {
    let mut sent = 0u64;
    loop {
        if let Some(max) = limit
            && sent >= max
        {
            break;
        }
        let remaining = limit.map(|max| max - sent);
        let step = tokio::select! {
            biased;
            changed = shutdown.changed() => {
                let _ = changed;
                return Err(UpstreamError::Cancelled);
            }
            changed = cancel_rx.changed() => {
                let _ = changed;
                return Err(UpstreamError::Cancelled);
            }
            () = wait_client_eof(reader) => return Err(UpstreamError::Cancelled),
            res = body.write_next_chunk(writer, remaining) => res?,
        };
        match step {
            Some(n) => sent += n,
            None => break,
        }
    }
    Ok(sent)
}
