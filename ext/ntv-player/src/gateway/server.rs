//! Loopback-only (`127.0.0.1:0`) HTTP/1.1 accept loop, connection lifecycle, and route dispatch.

use std::{
    collections::HashMap,
    net::{Ipv4Addr, SocketAddr},
    sync::{Arc, RwLock},
    time::Duration,
};

use tokio::{
    io::{AsyncWrite, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream, tcp::OwnedReadHalf},
    sync::watch,
};

use super::{
    error::GatewayError,
    http_proto::{
        HEADER_READ_TIMEOUT, HttpMethod, HttpRequest, RequestReadError, build_status_response,
        content_type_for_name, extract_query_param, read_http_request,
    },
    manifest::{serve_dash, serve_hls_playlist},
    relay::serve_http_bytes,
    session::{RouteKind, SessionKind, SessionState},
    smb_handler::serve_smb,
    upstream::{HttpUpstream, SmbOpener},
};

/// Default transient-error retry backoffs before response headers are sent (matches `LocalMediaProxy`).
pub(crate) const DEFAULT_RETRY_BACKOFFS: [Duration; 2] =
    [Duration::from_millis(250), Duration::from_millis(750)];

/// Configuration knobs for the loopback server (customizable in tests for fast retry timing).
#[derive(Debug, Clone)]
pub(crate) struct ServerConfig {
    pub(crate) retry_backoffs: Vec<Duration>,
    pub(crate) header_read_timeout: Duration,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            retry_backoffs: DEFAULT_RETRY_BACKOFFS.to_vec(),
            header_read_timeout: HEADER_READ_TIMEOUT,
        }
    }
}

/// Shared state owned by a running loopback server and cloned into each connection task.
pub(crate) struct ServerCore {
    pub(crate) sessions: RwLock<HashMap<String, Arc<SessionState>>>,
    pub(crate) http: Arc<dyn HttpUpstream>,
    pub(crate) smb: Arc<dyn SmbOpener>,
    pub(crate) config: ServerConfig,
}

/// Per-connection I/O handles and cancellation state passed to route handlers.
pub(crate) struct ConnCtx<'a, W> {
    pub(crate) core: &'a Arc<ServerCore>,
    pub(crate) reader: &'a mut BufReader<OwnedReadHalf>,
    pub(crate) writer: &'a mut W,
    pub(crate) shutdown: &'a mut watch::Receiver<bool>,
}

/// Running loopback HTTP/1.1 gateway server bound strictly to `127.0.0.1:0`.
pub(crate) struct RunningServer {
    addr: SocketAddr,
    core: Arc<ServerCore>,
    shutdown: watch::Sender<bool>,
}

impl RunningServer {
    /// Binds `127.0.0.1:0` and spawns the connection accept loop on the current Tokio runtime.
    pub(crate) async fn start(
        http: Arc<dyn HttpUpstream>,
        smb: Arc<dyn SmbOpener>,
        config: ServerConfig,
    ) -> Result<Self, GatewayError> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(|e| GatewayError::BindFailed(e.to_string()))?;
        let addr = listener
            .local_addr()
            .map_err(|e| GatewayError::BindFailed(e.to_string()))?;

        let core = Arc::new(ServerCore {
            sessions: RwLock::new(HashMap::new()),
            http,
            smb,
            config,
        });
        let (shutdown, mut shutdown_rx) = watch::channel(false);

        let loop_core = Arc::clone(&core);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    changed = shutdown_rx.changed() => {
                        if changed.is_err() || *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        match accepted {
                            Ok((socket, _peer)) => {
                                let _ = socket.set_nodelay(true);
                                let conn_core = Arc::clone(&loop_core);
                                let conn_shutdown = shutdown_rx.clone();
                                tokio::spawn(async move {
                                    handle_connection(socket, addr.port(), conn_core, conn_shutdown).await;
                                });
                            }
                            Err(err) => {
                                log::warn!("ntv-player gateway: loopback accept failed: {err}");
                                if *shutdown_rx.borrow() {
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        });

        Ok(Self {
            addr,
            core,
            shutdown,
        })
    }

    pub(crate) fn port(&self) -> u16 {
        self.addr.port()
    }

    #[cfg(test)]
    pub(crate) fn local_addr(&self) -> SocketAddr {
        self.addr
    }

    pub(crate) fn insert_session(&self, session: Arc<SessionState>) {
        if let Ok(mut guard) = self.core.sessions.write() {
            guard.insert(session.id.clone(), session);
        }
    }

    /// Removes `session_id`, closes it, and returns the remaining active session count.
    pub(crate) fn remove_session(&self, session_id: &str) -> usize {
        let (removed, remaining) = match self.core.sessions.write() {
            Ok(mut guard) => {
                let removed = guard.remove(session_id);
                (removed, guard.len())
            }
            Err(_) => (None, 0),
        };
        if let Some(session) = removed {
            session.close();
        }
        remaining
    }

    /// Stops accepting new connections and cancels every active session.
    pub(crate) fn shutdown(&self) {
        let _ = self.shutdown.send(true);
        if let Ok(mut guard) = self.core.sessions.write() {
            for (_, session) in guard.drain() {
                session.close();
            }
        }
    }
}

impl Drop for RunningServer {
    fn drop(&mut self) {
        self.shutdown();
    }
}

async fn handle_connection(
    socket: TcpStream,
    port: u16,
    core: Arc<ServerCore>,
    mut shutdown: watch::Receiver<bool>,
) {
    let (read_half, mut writer) = socket.into_split();
    let mut reader = BufReader::with_capacity(8 * 1024, read_half);

    loop {
        if *shutdown.borrow() {
            return;
        }
        let req_res = tokio::select! {
            biased;
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    return;
                }
                continue;
            }
            res = read_http_request(&mut reader, core.config.header_read_timeout) => res,
        };

        let request = match req_res {
            Ok(Some(req)) => req,
            Ok(None) => return,
            Err(RequestReadError::BadRequest) => {
                let _ =
                    write_all_flush(&mut writer, &build_status_response(400, "Bad Request", &[]))
                        .await;
                return;
            }
            Err(RequestReadError::MethodNotAllowed) => {
                let _ = write_all_flush(
                    &mut writer,
                    &build_status_response(405, "Method Not Allowed", &[("Allow", "GET, HEAD")]),
                )
                .await;
                return;
            }
            Err(RequestReadError::Io) => return,
        };

        let mut ctx = ConnCtx {
            core: &core,
            reader: &mut reader,
            writer: &mut writer,
            shutdown: &mut shutdown,
        };
        let keep_alive = dispatch_request(&request, port, &mut ctx).await;
        if !keep_alive {
            return;
        }
    }
}

async fn dispatch_request<W: AsyncWrite + Unpin>(
    req: &HttpRequest,
    port: u16,
    ctx: &mut ConnCtx<'_, W>,
) -> bool {
    let path_only = req
        .target
        .split_once('?')
        .map_or(req.target.as_str(), |(p, _)| p);
    let mut segs = path_only.trim_start_matches('/').split('/');
    let Some(token) = segs.next().filter(|s| !s.is_empty()) else {
        let _ = write_all_flush(ctx.writer, &build_status_response(404, "Not Found", &[])).await;
        return false;
    };
    let Some(route) = segs.next().filter(|s| !s.is_empty()) else {
        let _ = write_all_flush(ctx.writer, &build_status_response(404, "Not Found", &[])).await;
        return false;
    };

    let session = ctx
        .core
        .sessions
        .read()
        .ok()
        .and_then(|map| map.get(token).cloned());
    let Some(session) = session.filter(|s| !s.is_closed()) else {
        let _ = write_all_flush(ctx.writer, &build_status_response(404, "Not Found", &[])).await;
        return false;
    };

    let base = format!("http://127.0.0.1:{port}/{}", session.id);
    let is_head = req.method == HttpMethod::Head;

    match session.kind {
        SessionKind::Hls => {
            let canon = if route == "m" || route.starts_with("m.") {
                Some(RouteKind::List)
            } else if route == "s" || route.starts_with("s.") {
                Some(RouteKind::Relay)
            } else {
                None
            };
            let target = extract_query_param(&req.target, "u");
            let (Some(route_kind), Some(target_url)) = (canon, target) else {
                let _ = write_all_flush(ctx.writer, &build_status_response(404, "Not Found", &[]))
                    .await;
                return false;
            };
            if !session.is_hls_allowed(route_kind, &target_url) {
                let _ = write_all_flush(ctx.writer, &build_status_response(403, "Forbidden", &[]))
                    .await;
                return false;
            }
            match route_kind {
                RouteKind::List => {
                    serve_hls_playlist(&session, &target_url, &base, is_head, req.keep_alive, ctx)
                        .await
                }
                RouteKind::Relay => {
                    let fallback_mime = hls_relay_mime(route);
                    serve_http_bytes(
                        &session,
                        &target_url,
                        req.range.as_deref(),
                        is_head,
                        req.keep_alive,
                        fallback_mime,
                        true,
                        ctx,
                    )
                    .await
                }
            }
        }
        SessionKind::Dash => {
            if route != "d" {
                let _ = write_all_flush(ctx.writer, &build_status_response(404, "Not Found", &[]))
                    .await;
                return false;
            }
            serve_dash(&session, req, &base, is_head, ctx).await
        }
        SessionKind::Smb => {
            if route != "smb" {
                let _ = write_all_flush(ctx.writer, &build_status_response(404, "Not Found", &[]))
                    .await;
                return false;
            }
            serve_smb(&session, req.range.as_deref(), is_head, req.keep_alive, ctx).await
        }
        SessionKind::Http => {
            if route != "f" {
                let _ = write_all_flush(ctx.writer, &build_status_response(404, "Not Found", &[]))
                    .await;
                return false;
            }
            let fallback_mime = content_type_for_name(&session.media.url);
            serve_http_bytes(
                &session,
                &session.media.url,
                req.range.as_deref(),
                is_head,
                req.keep_alive,
                fallback_mime,
                false,
                ctx,
            )
            .await
        }
    }
}

/// Sleeps for `delay` between retry attempts, waking immediately on session close, shutdown, or client EOF.
pub(crate) async fn sleep_or_cancel(
    delay: Duration,
    reader: &mut BufReader<OwnedReadHalf>,
    cancel_rx: &mut watch::Receiver<bool>,
    shutdown: &mut watch::Receiver<bool>,
) -> bool {
    if delay.is_zero() {
        return !*cancel_rx.borrow() && !*shutdown.borrow();
    }
    tokio::select! {
        biased;
        changed = shutdown.changed() => {
            let _ = changed;
            false
        }
        changed = cancel_rx.changed() => {
            let _ = changed;
            false
        }
        () = wait_client_eof(reader) => false,
        () = tokio::time::sleep(delay) => !*cancel_rx.borrow() && !*shutdown.borrow(),
    }
}

/// Resolves when the loopback client closes the TCP connection without consuming any pipelined bytes.
pub(crate) async fn wait_client_eof(reader: &mut BufReader<OwnedReadHalf>) {
    if !reader.buffer().is_empty() {
        std::future::pending::<()>().await;
    }
    let mut probe = [0u8; 1];
    match reader.get_mut().peek(&mut probe).await {
        Ok(0) | Err(_) => {}
        Ok(_) => std::future::pending::<()>().await,
    }
}

pub(crate) async fn write_all_flush<W: AsyncWrite + Unpin>(
    writer: &mut W,
    bytes: &[u8],
) -> std::io::Result<()> {
    writer.write_all(bytes).await?;
    writer.flush().await
}

fn hls_relay_mime(route: &str) -> &'static str {
    let Some((_, ext)) = route.rsplit_once('.') else {
        return "video/mp2t";
    };
    if ext.eq_ignore_ascii_case("key") {
        "application/octet-stream"
    } else if ext.eq_ignore_ascii_case("mp4") || ext.eq_ignore_ascii_case("m4s") {
        "video/mp4"
    } else if ext.eq_ignore_ascii_case("aac") {
        "audio/aac"
    } else if ext.eq_ignore_ascii_case("m4a") {
        "audio/mp4"
    } else if ext.eq_ignore_ascii_case("vtt") {
        "text/vtt; charset=utf-8"
    } else {
        "video/mp2t"
    }
}
