//! SMB2/3 loopback HTTP Range handler backed by `ntv-smb`'s shared connection pool.

use std::sync::Arc;

use tokio::{
    io::{AsyncWrite, AsyncWriteExt, BufReader},
    net::tcp::OwnedReadHalf,
    sync::watch,
};

use super::{
    error::UpstreamError,
    http_proto::{build_416_response, build_media_headers, build_status_response},
    range::ByteRange,
    server::{ConnCtx, wait_client_eof, write_all_flush},
    session::SessionState,
    upstream::PositionalFile,
};

/// Chunk size for streaming SMB files over loopback (256 KiB).
const SMB_STREAM_CHUNK: usize = 256 * 1024;

/// Serves an SMB file with RFC 9110 Range, `HEAD`, HTTP/1.1 keep-alive, and one pre-header
/// reconnect retry on transient network drops.
pub(crate) async fn serve_smb<W: AsyncWrite + Unpin>(
    session: &Arc<SessionState>,
    range_header: Option<&str>,
    is_head: bool,
    allow_keep_alive: bool,
    ctx: &mut ConnCtx<'_, W>,
) -> bool {
    let Some(smb) = &session.smb else {
        let _ = write_all_flush(ctx.writer, &build_status_response(404, "Not Found", &[])).await;
        return false;
    };

    let parsed_range = range_header.and_then(ByteRange::parse);
    let mut cancel_rx = session.subscribe_cancel();

    // Open (and, for GET, pre-read the first chunk) before sending headers so a stale SMB session
    // can reconnect once cleanly without corrupting an already-started HTTP response.
    let mut attempt = 0u8;
    let (file, total, partial, start, length, first_chunk) = loop {
        if session.is_closed() || *ctx.shutdown.borrow() {
            return false;
        }
        let open_res = tokio::select! {
            biased;
            changed = ctx.shutdown.changed() => {
                if changed.is_err() || *ctx.shutdown.borrow() {
                    return false;
                }
                continue;
            }
            changed = cancel_rx.changed() => {
                if changed.is_err() || *cancel_rx.borrow() {
                    return false;
                }
                continue;
            }
            () = wait_client_eof(ctx.reader) => return false,
            res = smb.get_or_open(&ctx.core.smb) => res,
        };
        let file = match open_res {
            Ok(f) => f,
            Err(err) => {
                if attempt == 0 && err.is_transient() {
                    attempt += 1;
                    smb.clear().await;
                    continue;
                }
                session.record_error(&err);
                log::warn!("ntv-player gateway: SMB open failed: {err}");
                let (code, reason) = err.loopback_http_status();
                let _ =
                    write_all_flush(ctx.writer, &build_status_response(code, reason, &[])).await;
                return false;
            }
        };

        let total = file.len();
        let (partial, start, length) = match parsed_range {
            None => (false, 0u64, total),
            Some(r) => match r.resolve(total) {
                Some(resolved) => (true, resolved.start, resolved.len()),
                None => {
                    let _ = write_all_flush(ctx.writer, &build_416_response(Some(total))).await;
                    return false;
                }
            },
        };

        if is_head || length == 0 {
            break (file, total, partial, start, length, Vec::new());
        }

        let first_len = (length as usize).min(SMB_STREAM_CHUNK);
        let read_res = read_smb_chunk(
            Arc::clone(&file),
            start,
            first_len,
            ctx.reader,
            &mut cancel_rx,
            ctx.shutdown,
        )
        .await;

        match read_res {
            Ok(chunk) => break (file, total, partial, start, length, chunk),
            Err(UpstreamError::Cancelled) => return false,
            Err(err) => {
                if attempt == 0 && err.is_transient() {
                    attempt += 1;
                    smb.clear().await;
                    continue;
                }
                session.record_error(&err);
                log::warn!("ntv-player gateway: SMB initial read failed: {err}");
                let (code, reason) = err.loopback_http_status();
                let _ =
                    write_all_flush(ctx.writer, &build_status_response(code, reason, &[])).await;
                return false;
            }
        }
    };

    let mut keep_alive = allow_keep_alive;
    let headers = build_media_headers(
        partial,
        start,
        Some(length),
        Some(total),
        keep_alive,
        session.media.response_headers.as_ref(),
        smb.fallback_mime,
    );
    if ctx.writer.write_all(&headers).await.is_err() {
        return false;
    }

    if !is_head && length > 0 {
        let mut sent = first_chunk.len() as u64;
        if !first_chunk.is_empty() && ctx.writer.write_all(&first_chunk).await.is_err() {
            return false;
        }
        if first_chunk.is_empty() {
            keep_alive = false;
        } else {
            while sent < length {
                if session.is_closed() || *ctx.shutdown.borrow() {
                    return false;
                }
                let want = ((length - sent) as usize).min(SMB_STREAM_CHUNK);
                let chunk = match read_smb_chunk(
                    Arc::clone(&file),
                    start + sent,
                    want,
                    ctx.reader,
                    &mut cancel_rx,
                    ctx.shutdown,
                )
                .await
                {
                    Ok(c) => c,
                    Err(UpstreamError::Cancelled) => return false,
                    Err(err) => {
                        session.record_error(&err);
                        log::warn!("ntv-player gateway: mid-body SMB read failed: {err}");
                        return false;
                    }
                };
                if chunk.is_empty() {
                    keep_alive = false;
                    break;
                }
                if ctx.writer.write_all(&chunk).await.is_err() {
                    return false;
                }
                sent += chunk.len() as u64;
            }
        }
    }

    if ctx.writer.flush().await.is_err() {
        return false;
    }
    keep_alive
}

async fn read_smb_chunk(
    file: Arc<dyn PositionalFile>,
    position: u64,
    len: usize,
    reader: &mut BufReader<OwnedReadHalf>,
    cancel_rx: &mut watch::Receiver<bool>,
    shutdown: &mut watch::Receiver<bool>,
) -> Result<Vec<u8>, UpstreamError> {
    let task = tokio::task::spawn_blocking(move || {
        let mut buf = vec![0u8; len];
        let n = file.read_at(&mut buf, position)?;
        buf.truncate(n);
        Ok::<Vec<u8>, ntv_smb::SmbError>(buf)
    });

    tokio::select! {
        biased;
        changed = shutdown.changed() => {
            if changed.is_err() || *shutdown.borrow() {
                return Err(UpstreamError::Cancelled);
            }
            Err(UpstreamError::Cancelled)
        }
        changed = cancel_rx.changed() => {
            if changed.is_err() || *cancel_rx.borrow() {
                return Err(UpstreamError::Cancelled);
            }
            Err(UpstreamError::Cancelled)
        }
        () = wait_client_eof(reader) => Err(UpstreamError::Cancelled),
        joined = task => {
            joined
                .map_err(|e| UpstreamError::Network(format!("SMB read task failed: {e}")))?
                .map_err(UpstreamError::Smb)
        }
    }
}
