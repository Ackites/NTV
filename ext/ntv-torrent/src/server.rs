//! Loopback HTTP/1.1 byte-range server for streaming embedded torrents to the media player.
//!
//! Binds strictly to `127.0.0.1:0` (ephemeral port) and gates every stream behind a random
//! 128-bit URL token (`/{token}/{file_idx}/{safe_name}`). Supports `GET` and `HEAD`,
//! `Accept-Ranges: bytes`, single-range `206 Partial Content`, full `200 OK`, `416 Range Not
//! Satisfiable`, `403 Forbidden`, `404 Not Found`, extension-based `Content-Type`, 64 KiB
//! chunked streaming from `AsyncRead + AsyncSeek`, and immediate cleanup on client disconnect.

use std::{
    collections::HashMap,
    future::Future,
    io::SeekFrom,
    net::{Ipv4Addr, SocketAddr},
    path::Path,
    pin::Pin,
    sync::{Arc, RwLock},
    time::Duration,
};

use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncSeek, AsyncSeekExt, AsyncWrite, AsyncWriteExt},
    net::{TcpListener, TcpStream, tcp::ReadHalf},
    sync::watch,
    time::timeout,
};

use crate::i18n::tr;

/// Chunk size used when streaming bytes to the loopback HTTP client (64 KiB).
const STREAM_CHUNK_BYTES: usize = 64 * 1024;
/// Maximum HTTP request header block size accepted on loopback (16 KiB).
const MAX_HEADER_BYTES: usize = 16 * 1024;
/// Timeout waiting for a client to finish sending HTTP request headers.
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);

/// Seekable, async-readable media stream served by [`LoopbackServer`].
pub trait MediaStream: AsyncRead + AsyncSeek + Unpin + Send + 'static {}
impl<T: AsyncRead + AsyncSeek + Unpin + Send + 'static> MediaStream for T {}

/// Opened file stream with its total byte length and display filename.
pub struct OpenedStream {
    pub stream: Box<dyn MediaStream>,
    pub size: u64,
    pub name: String,
}

/// Errors returned when opening a requested `file_idx` from a [`StreamSource`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StreamOpenError {
    /// The requested file index does not exist in this torrent.
    NotFound,
    /// Temporary or internal storage/torrent error.
    Unavailable(String),
}

/// Async future yielding an [`OpenedStream`].
pub type StreamOpenFuture =
    Pin<Box<dyn Future<Output = Result<OpenedStream, StreamOpenError>> + Send>>;

/// Abstraction over a torrent (or test mock) capable of opening `file_idx` for Range streaming.
pub trait StreamSource: Send + Sync + 'static {
    fn open(&self, file_idx: usize) -> StreamOpenFuture;
}

/// Running loopback HTTP/1.1 Range server bound to `127.0.0.1:0`.
pub struct LoopbackServer {
    addr: SocketAddr,
    routes: Arc<RwLock<HashMap<String, Arc<dyn StreamSource>>>>,
    shutdown: watch::Sender<bool>,
}

impl LoopbackServer {
    /// Binds to `127.0.0.1:0` and spawns the accept loop on the current Tokio runtime.
    pub async fn start() -> Result<Self, String> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(|e| tr!("torrent.server_bind_failed", reason = e))?;
        let addr = listener
            .local_addr()
            .map_err(|e| tr!("torrent.server_bind_failed", reason = e))?;

        let routes: Arc<RwLock<HashMap<String, Arc<dyn StreamSource>>>> =
            Arc::new(RwLock::new(HashMap::new()));
        let (shutdown, mut shutdown_rx) = watch::channel(false);

        let routes_loop = Arc::clone(&routes);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    changed = shutdown_rx.changed() => {
                        if changed.is_err() || *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        match accepted {
                            Ok((socket, _peer)) => {
                                let _ = socket.set_nodelay(true);
                                let routes_conn = Arc::clone(&routes_loop);
                                let conn_shutdown = shutdown_rx.clone();
                                tokio::spawn(async move {
                                    handle_connection(socket, routes_conn, conn_shutdown).await;
                                });
                            }
                            Err(err) => {
                                log::warn!("ntv-torrent: loopback accept failed: {err}");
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
            routes,
            shutdown,
        })
    }

    /// The bound loopback address (`127.0.0.1:<ephemeral_port>`).
    pub fn local_addr(&self) -> SocketAddr {
        self.addr
    }

    /// Registers `source` under a freshly generated random 128-bit hex token and returns the token.
    pub fn register(&self, source: Arc<dyn StreamSource>) -> Result<String, String> {
        let token = generate_token()?;
        let mut guard = self
            .routes
            .write()
            .map_err(|_| tr!("torrent.operation_failed", reason = "route lock poisoned"))?;
        guard.insert(token.clone(), source);
        Ok(token)
    }

    /// Revokes `token` so subsequent requests using it receive `403 Forbidden`.
    pub fn revoke(&self, token: &str) {
        if let Ok(mut guard) = self.routes.write() {
            guard.remove(token);
        }
    }

    /// Builds the playback URL `http://127.0.0.1:<port>/<token>/<file_idx>/<safe_name>`.
    pub fn url_for(&self, token: &str, file_idx: usize, file_name: &str) -> String {
        let safe = sanitize_url_filename(file_name);
        format!(
            "http://127.0.0.1:{}/{}/{}/{}",
            self.addr.port(),
            token,
            file_idx,
            safe
        )
    }
}

impl Drop for LoopbackServer {
    fn drop(&mut self) {
        let _ = self.shutdown.send(true);
    }
}

/// Generates a random 128-bit lowercase hexadecimal token (32 ASCII hex chars).
pub fn generate_token() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| tr!("torrent.operation_failed", reason = e))?;
    let mut out = String::with_capacity(32);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    Ok(out)
}

/// Produces a URL-safe single path segment from a filename (stripping directories and encoding
/// non-unreserved bytes).
pub fn sanitize_url_filename(file_name: &str) -> String {
    let base = file_name
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim();
    let source = if base.is_empty() || base == "." || base == ".." {
        "stream.bin"
    } else {
        base
    };
    let mut encoded = String::with_capacity(source.len());
    for byte in source.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(char::from(byte));
        } else {
            use std::fmt::Write as _;
            let _ = write!(encoded, "%{byte:02X}");
        }
    }
    if encoded.is_empty() {
        "stream.bin".to_owned()
    } else {
        encoded
    }
}

/// Maps a filename's extension to its HTTP `Content-Type`.
pub fn content_type_for_name(name: &str) -> &'static str {
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    match ext.as_deref() {
        Some("mkv") => "video/x-matroska",
        Some("mp4" | "m4v" | "m4s") => "video/mp4",
        Some("webm") => "video/webm",
        Some("avi") => "video/x-msvideo",
        Some("mov") => "video/quicktime",
        Some("ts" | "m2ts" | "mts") => "video/mp2t",
        Some("flv" | "f4v") => "video/x-flv",
        Some("wmv") => "video/x-ms-wmv",
        Some("mpg" | "mpeg" | "vob") => "video/mpeg",
        Some("3gp") => "video/3gpp",
        Some("iso") => "application/octet-stream",
        Some("srt") => "application/x-subrip",
        Some("vtt") => "text/vtt; charset=utf-8",
        Some("ass" | "ssa") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HttpMethod {
    Get,
    Head,
}

#[derive(Debug)]
struct ParsedRequest {
    method: HttpMethod,
    target: String,
    range: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ByteRangeResult {
    Full,
    Partial { start: u64, end: u64 },
    Unsatisfiable,
}

/// Parses a single HTTP `Range` header against `total_size` per RFC 9110 §14.1.2.
fn parse_byte_range(header: Option<&str>, total_size: u64) -> ByteRangeResult {
    let Some(raw) = header.map(str::trim).filter(|s| !s.is_empty()) else {
        return ByteRangeResult::Full;
    };
    if total_size == 0 {
        return ByteRangeResult::Unsatisfiable;
    }
    let Some(spec) = raw
        .get(..6)
        .filter(|prefix| prefix.eq_ignore_ascii_case("bytes="))
        .map(|_| raw[6..].trim())
    else {
        return ByteRangeResult::Unsatisfiable;
    };
    // Multi-range requests are rejected cleanly with 416; media players issue single ranges.
    if spec.is_empty() || spec.contains(',') {
        return ByteRangeResult::Unsatisfiable;
    }
    let Some((start_str, end_str)) = spec.split_once('-') else {
        return ByteRangeResult::Unsatisfiable;
    };
    let start_str = start_str.trim();
    let end_str = end_str.trim();

    if start_str.is_empty() {
        // Suffix byte range: `bytes=-N` (last N bytes).
        let Ok(suffix) = end_str.parse::<u64>() else {
            return ByteRangeResult::Unsatisfiable;
        };
        if suffix == 0 {
            return ByteRangeResult::Unsatisfiable;
        }
        let start = total_size.saturating_sub(suffix);
        return ByteRangeResult::Partial {
            start,
            end: total_size - 1,
        };
    }

    let Ok(start) = start_str.parse::<u64>() else {
        return ByteRangeResult::Unsatisfiable;
    };
    if start >= total_size {
        return ByteRangeResult::Unsatisfiable;
    }

    let end = if end_str.is_empty() {
        total_size - 1
    } else {
        let Ok(parsed_end) = end_str.parse::<u64>() else {
            return ByteRangeResult::Unsatisfiable;
        };
        if parsed_end < start {
            return ByteRangeResult::Unsatisfiable;
        }
        parsed_end.min(total_size - 1)
    };

    ByteRangeResult::Partial { start, end }
}

async fn handle_connection(
    mut socket: TcpStream,
    routes: Arc<RwLock<HashMap<String, Arc<dyn StreamSource>>>>,
    mut shutdown: watch::Receiver<bool>,
) {
    let request = match read_http_request(&mut socket).await {
        Ok(Some(req)) => req,
        Ok(None) => return,
        Err(RequestParseError::BadRequest) => {
            let _ = write_simple_response(&mut socket, 400, "Bad Request", &[]).await;
            return;
        }
        Err(RequestParseError::MethodNotAllowed) => {
            let _ = write_simple_response(
                &mut socket,
                405,
                "Method Not Allowed",
                &[("Allow", "GET, HEAD")],
            )
            .await;
            return;
        }
        Err(RequestParseError::Io) => return,
    };

    let path = request
        .target
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .trim_start_matches('/');
    let mut parts = path.split('/');
    let req_token = parts.next().unwrap_or("");
    let file_idx_str = parts.next();

    let source = lookup_source(&routes, req_token);
    let Some(source) = source else {
        let _ = write_simple_response(&mut socket, 403, "Forbidden", &[]).await;
        return;
    };

    let Some(file_idx) = file_idx_str.and_then(|s| s.parse::<usize>().ok()) else {
        let _ = write_simple_response(&mut socket, 404, "Not Found", &[]).await;
        return;
    };

    let (mut reader, mut writer) = socket.split();

    let opened = tokio::select! {
        biased;
        changed = shutdown.changed() => {
            if changed.is_err() || *shutdown.borrow() {
                return;
            }
            match source.open(file_idx).await {
                Ok(opened) => opened,
                Err(StreamOpenError::NotFound) => {
                    let _ = write_simple_response(&mut writer, 404, "Not Found", &[]).await;
                    return;
                }
                Err(StreamOpenError::Unavailable(reason)) => {
                    log::warn!("ntv-torrent: open stream failed for file {file_idx}: {reason}");
                    let _ = write_simple_response(&mut writer, 503, "Service Unavailable", &[]).await;
                    return;
                }
            }
        }
        () = wait_client_closed(&mut reader) => return,
        res = source.open(file_idx) => match res {
            Ok(opened) => opened,
            Err(StreamOpenError::NotFound) => {
                let _ = write_simple_response(&mut writer, 404, "Not Found", &[]).await;
                return;
            }
            Err(StreamOpenError::Unavailable(reason)) => {
                log::warn!("ntv-torrent: open stream failed for file {file_idx}: {reason}");
                let _ = write_simple_response(&mut writer, 503, "Service Unavailable", &[]).await;
                return;
            }
        },
    };

    let content_type = content_type_for_name(&opened.name);
    let total_size = opened.size;

    let (status_line, start, length, content_range) =
        match parse_byte_range(request.range.as_deref(), total_size) {
            ByteRangeResult::Full => ("HTTP/1.1 200 OK", 0u64, total_size, None),
            ByteRangeResult::Partial { start, end } => (
                "HTTP/1.1 206 Partial Content",
                start,
                end - start + 1,
                Some(format!("bytes {start}-{end}/{total_size}")),
            ),
            ByteRangeResult::Unsatisfiable => {
                let cr = format!("bytes */{total_size}");
                let _ = write_simple_response(
                    &mut writer,
                    416,
                    "Range Not Satisfiable",
                    &[("Content-Range", cr.as_str()), ("Accept-Ranges", "bytes")],
                )
                .await;
                return;
            }
        };

    let mut stream = opened.stream;
    // Seek before writing response headers so a seek failure returns a clean 503 instead of
    // truncating a 206 Partial Content response mid-stream.
    if request.method == HttpMethod::Get && start > 0 && length > 0 {
        let seek_res = tokio::select! {
            biased;
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    return;
                }
                stream.seek(SeekFrom::Start(start)).await
            }
            () = wait_client_closed(&mut reader) => return,
            res = stream.seek(SeekFrom::Start(start)) => res,
        };
        if let Err(err) = seek_res {
            log::warn!("ntv-torrent: seek to {start} failed for file {file_idx}: {err}");
            let _ = write_simple_response(&mut writer, 503, "Service Unavailable", &[]).await;
            return;
        }
    }

    let mut header = format!(
        "{status_line}\r\n\
         Content-Type: {content_type}\r\n\
         Accept-Ranges: bytes\r\n\
         Content-Length: {length}\r\n\
         Cache-Control: no-store\r\n\
         Connection: close\r\n"
    );
    if let Some(cr) = content_range {
        header.push_str(&format!("Content-Range: {cr}\r\n"));
    }
    header.push_str("\r\n");

    if writer.write_all(header.as_bytes()).await.is_err() || writer.flush().await.is_err() {
        return;
    }

    if request.method == HttpMethod::Head || length == 0 {
        return;
    }

    let mut remaining = length;
    let mut buf = vec![0u8; STREAM_CHUNK_BYTES];

    while remaining > 0 {
        let to_read =
            usize::try_from(remaining.min(STREAM_CHUNK_BYTES as u64)).unwrap_or(STREAM_CHUNK_BYTES);
        let read_res = tokio::select! {
            biased;
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    break;
                }
                continue;
            }
            () = wait_client_closed(&mut reader) => {
                // Client closed TCP connection while `stream.read` was pending on P2P pieces;
                // exit immediately so `FileStream::drop` releases sequential priority.
                break;
            }
            res = stream.read(&mut buf[..to_read]) => res,
        };

        let n = match read_res {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => break,
        };

        let write_res = tokio::select! {
            biased;
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    break;
                }
                continue;
            }
            res = writer.write_all(&buf[..n]) => res,
        };

        if write_res.is_err() {
            // Client disconnected (e.g. player seeked or closed); drop `stream` immediately.
            break;
        }
        remaining = remaining.saturating_sub(n as u64);
    }

    let _ = writer.flush().await;
}

/// Resolves as soon as the TCP peer closes the connection (`Connection: close` requests carry
/// no further request body, so EOF or read error unambiguously signals client disconnect).
async fn wait_client_closed(reader: &mut ReadHalf<'_>) {
    let mut probe = [0u8; 64];
    loop {
        match reader.read(&mut probe).await {
            Ok(0) | Err(_) => return,
            Ok(_) => continue,
        }
    }
}

/// Looks up `candidate` token using constant-time byte equality across registered routes.
fn lookup_source(
    routes: &RwLock<HashMap<String, Arc<dyn StreamSource>>>,
    candidate: &str,
) -> Option<Arc<dyn StreamSource>> {
    if candidate.is_empty() {
        return None;
    }
    let guard = routes.read().ok()?;
    let mut matched = None;
    for (token, source) in guard.iter() {
        if constant_time_eq(token.as_bytes(), candidate.as_bytes()) {
            matched = Some(Arc::clone(source));
        }
    }
    matched
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

enum RequestParseError {
    BadRequest,
    MethodNotAllowed,
    Io,
}

async fn read_http_request(
    socket: &mut TcpStream,
) -> Result<Option<ParsedRequest>, RequestParseError> {
    let mut raw = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];

    let header_end = loop {
        let n = match timeout(HEADER_READ_TIMEOUT, socket.read(&mut chunk)).await {
            Ok(Ok(0)) => {
                return if raw.is_empty() {
                    Ok(None)
                } else {
                    Err(RequestParseError::BadRequest)
                };
            }
            Ok(Ok(n)) => n,
            Ok(Err(_)) | Err(_) => return Err(RequestParseError::Io),
        };
        raw.extend_from_slice(&chunk[..n]);
        if let Some(pos) = find_header_terminator(&raw) {
            break pos;
        }
        if raw.len() > MAX_HEADER_BYTES {
            return Err(RequestParseError::BadRequest);
        }
    };

    let head =
        std::str::from_utf8(&raw[..header_end]).map_err(|_| RequestParseError::BadRequest)?;
    let mut lines = head.split("\r\n");
    let request_line = lines.next().ok_or(RequestParseError::BadRequest)?;
    let mut parts = request_line.split_whitespace();
    let method_str = parts.next().ok_or(RequestParseError::BadRequest)?;
    let target = parts.next().ok_or(RequestParseError::BadRequest)?;
    let version = parts.next().ok_or(RequestParseError::BadRequest)?;
    if !version.starts_with("HTTP/1.") {
        return Err(RequestParseError::BadRequest);
    }

    let method = match method_str {
        "GET" => HttpMethod::Get,
        "HEAD" => HttpMethod::Head,
        _ => return Err(RequestParseError::MethodNotAllowed),
    };

    let mut range = None;
    for line in lines {
        if let Some((name, value)) = line.split_once(':')
            && name.trim().eq_ignore_ascii_case("range")
        {
            range = Some(value.trim().to_owned());
        }
    }

    Ok(Some(ParsedRequest {
        method,
        target: target.to_owned(),
        range,
    }))
}

fn find_header_terminator(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

async fn write_simple_response<W: AsyncWrite + Unpin>(
    writer: &mut W,
    status: u16,
    reason: &str,
    extra_headers: &[(&str, &str)],
) -> std::io::Result<()> {
    let mut resp =
        format!("HTTP/1.1 {status} {reason}\r\nContent-Length: 0\r\nConnection: close\r\n");
    for (k, v) in extra_headers {
        resp.push_str(&format!("{k}: {v}\r\n"));
    }
    resp.push_str("\r\n");
    writer.write_all(resp.as_bytes()).await?;
    writer.flush().await
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;

    struct MockSource {
        files: Vec<(String, Vec<u8>)>,
    }

    impl StreamSource for MockSource {
        fn open(&self, file_idx: usize) -> StreamOpenFuture {
            let entry = self.files.get(file_idx).cloned();
            Box::pin(async move {
                match entry {
                    Some((name, data)) => Ok(OpenedStream {
                        size: data.len() as u64,
                        stream: Box::new(Cursor::new(data)),
                        name,
                    }),
                    None => Err(StreamOpenError::NotFound),
                }
            })
        }
    }

    async fn send_raw(addr: SocketAddr, request: &str) -> (u16, HashMap<String, String>, Vec<u8>) {
        let mut conn = TcpStream::connect(addr).await.unwrap();
        conn.write_all(request.as_bytes()).await.unwrap();
        let mut buf = Vec::new();
        conn.read_to_end(&mut buf).await.unwrap();
        let sep = find_header_terminator(&buf).expect("valid HTTP response");
        let head = std::str::from_utf8(&buf[..sep]).unwrap();
        let body = buf[sep + 4..].to_vec();
        let mut lines = head.split("\r\n");
        let status_line = lines.next().unwrap();
        let status: u16 = status_line
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        let mut headers = HashMap::new();
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
            }
        }
        (status, headers, body)
    }

    #[tokio::test]
    async fn loopback_range_server_handles_200_206_head_416_403_404() {
        let server = LoopbackServer::start().await.unwrap();
        assert_eq!(server.local_addr().ip(), Ipv4Addr::LOCALHOST);

        // 200 KiB deterministic payload spanning multiple 64 KiB read chunks.
        let payload: Vec<u8> = (0u32..200_000)
            .map(|i| (i.wrapping_mul(31) & 0xFF) as u8)
            .collect();
        let source = Arc::new(MockSource {
            files: vec![("movie.mkv".into(), payload.clone())],
        });
        let token = server.register(source).unwrap();
        assert_eq!(token.len(), 32);

        let url = server.url_for(&token, 0, "movie.mkv");
        assert!(url.starts_with(&format!(
            "http://127.0.0.1:{}/{token}/0/movie.mkv",
            server.local_addr().port()
        )));

        // 1. Full GET -> 200 OK with full payload + Content-Type + Accept-Ranges.
        let (status, headers, body) = send_raw(
            server.local_addr(),
            &format!("GET /{token}/0/movie.mkv HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(
            headers.get("accept-ranges").map(String::as_str),
            Some("bytes")
        );
        assert_eq!(
            headers.get("content-type").map(String::as_str),
            Some("video/x-matroska")
        );
        assert_eq!(
            headers.get("content-length").map(String::as_str),
            Some("200000")
        );
        assert_eq!(body, payload);

        // 2. HEAD -> 200 OK with exact Content-Length and empty body.
        let (status, headers, body) = send_raw(
            server.local_addr(),
            &format!("HEAD /{token}/0/movie.mkv HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(
            headers.get("content-length").map(String::as_str),
            Some("200000")
        );
        assert!(body.is_empty());

        // 3. 206 head range (first 64 KiB).
        let (status, headers, body) = send_raw(
            server.local_addr(),
            &format!(
                "GET /{token}/0/movie.mkv HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=0-65535\r\n\r\n"
            ),
        )
        .await;
        assert_eq!(status, 206);
        assert_eq!(
            headers.get("content-range").map(String::as_str),
            Some("bytes 0-65535/200000")
        );
        assert_eq!(body, payload[0..65536]);

        // 4. 206 middle range crossing chunk boundaries.
        let (status, headers, body) = send_raw(
            server.local_addr(),
            &format!(
                "GET /{token}/0/movie.mkv HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=65500-140000\r\n\r\n"
            ),
        )
        .await;
        assert_eq!(status, 206);
        assert_eq!(
            headers.get("content-range").map(String::as_str),
            Some("bytes 65500-140000/200000")
        );
        assert_eq!(body, payload[65500..=140000]);

        // 5. 206 tail range (suffix bytes=-65536, OpenSubtitles hash pattern).
        let (status, headers, body) = send_raw(
            server.local_addr(),
            &format!(
                "GET /{token}/0/movie.mkv HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=-65536\r\n\r\n"
            ),
        )
        .await;
        assert_eq!(status, 206);
        assert_eq!(
            headers.get("content-range").map(String::as_str),
            Some("bytes 134464-199999/200000")
        );
        assert_eq!(body, payload[200_000 - 65_536..]);

        // 6. 206 open-ended tail range.
        let (status, headers, body) = send_raw(
            server.local_addr(),
            &format!(
                "GET /{token}/0/movie.mkv HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=199990-\r\n\r\n"
            ),
        )
        .await;
        assert_eq!(status, 206);
        assert_eq!(
            headers.get("content-range").map(String::as_str),
            Some("bytes 199990-199999/200000")
        );
        assert_eq!(body, payload[199_990..]);

        // 7. 416 Range Not Satisfiable (start >= size and inverted range).
        for bad_range in [
            "bytes=200000-",
            "bytes=250000-260000",
            "bytes=50-10",
            "bytes=-0",
        ] {
            let (status, headers, body) = send_raw(
                server.local_addr(),
                &format!(
                    "GET /{token}/0/movie.mkv HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: {bad_range}\r\n\r\n"
                ),
            )
            .await;
            assert_eq!(status, 416, "range {bad_range} should return 416");
            assert_eq!(
                headers.get("content-range").map(String::as_str),
                Some("bytes */200000")
            );
            assert!(body.is_empty());
        }

        // 8. Wrong / missing token -> 403 Forbidden.
        let (status, _, _) = send_raw(
            server.local_addr(),
            "GET /00000000000000000000000000000000/0/movie.mkv HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        )
        .await;
        assert_eq!(status, 403);

        // 9. Out-of-range fileIdx -> 404 Not Found.
        let (status, _, _) = send_raw(
            server.local_addr(),
            &format!("GET /{token}/9/movie.mkv HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"),
        )
        .await;
        assert_eq!(status, 404);

        // 10. HEAD with Range returns 206 + Content-Range + empty body.
        let (status, headers, body) = send_raw(
            server.local_addr(),
            &format!(
                "HEAD /{token}/0/movie.mkv HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=0-1023\r\n\r\n"
            ),
        )
        .await;
        assert_eq!(status, 206);
        assert_eq!(
            headers.get("content-range").map(String::as_str),
            Some("bytes 0-1023/200000")
        );
        assert_eq!(
            headers.get("content-length").map(String::as_str),
            Some("1024")
        );
        assert!(body.is_empty());

        // 11. Unsupported method returns 405 Method Not Allowed.
        let (status, headers, _) = send_raw(
            server.local_addr(),
            &format!("POST /{token}/0/movie.mkv HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"),
        )
        .await;
        assert_eq!(status, 405);
        assert_eq!(headers.get("allow").map(String::as_str), Some("GET, HEAD"));

        // 12. Revoking token immediately blocks further reads with 403.
        server.revoke(&token);
        let (status, _, _) = send_raw(
            server.local_addr(),
            &format!("GET /{token}/0/movie.mkv HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"),
        )
        .await;
        assert_eq!(status, 403);
    }

    #[tokio::test]
    async fn client_disconnect_during_pending_read_drops_active_media_stream() {
        use std::{
            sync::atomic::{AtomicBool, Ordering},
            task::{Context, Poll},
        };

        /// Simulates a `librqbit::FileStream` parked indefinitely waiting for P2P pieces.
        struct PendingDropStream {
            dropped: Arc<AtomicBool>,
        }

        impl AsyncRead for PendingDropStream {
            fn poll_read(
                self: Pin<&mut Self>,
                _cx: &mut Context<'_>,
                _buf: &mut tokio::io::ReadBuf<'_>,
            ) -> Poll<std::io::Result<()>> {
                Poll::Pending
            }
        }

        impl AsyncSeek for PendingDropStream {
            fn start_seek(self: Pin<&mut Self>, _position: SeekFrom) -> std::io::Result<()> {
                Ok(())
            }
            fn poll_complete(
                self: Pin<&mut Self>,
                _cx: &mut Context<'_>,
            ) -> Poll<std::io::Result<u64>> {
                Poll::Ready(Ok(0))
            }
        }

        impl Drop for PendingDropStream {
            fn drop(&mut self) {
                self.dropped.store(true, Ordering::SeqCst);
            }
        }

        struct PendingSource(Arc<AtomicBool>);
        impl StreamSource for PendingSource {
            fn open(&self, _file_idx: usize) -> StreamOpenFuture {
                let dropped = Arc::clone(&self.0);
                Box::pin(async move {
                    Ok(OpenedStream {
                        stream: Box::new(PendingDropStream { dropped }),
                        size: 512 * 1024 * 1024,
                        name: "buffering.mkv".into(),
                    })
                })
            }
        }

        let dropped = Arc::new(AtomicBool::new(false));
        let server = LoopbackServer::start().await.unwrap();
        let token = server
            .register(Arc::new(PendingSource(Arc::clone(&dropped))))
            .unwrap();

        {
            let mut conn = TcpStream::connect(server.local_addr()).await.unwrap();
            let req = format!("GET /{token}/0/buffering.mkv HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
            conn.write_all(req.as_bytes()).await.unwrap();
            // Receive the 200 OK headers while the server is parked in `Poll::Pending` on read.
            let mut head = [0u8; 512];
            let n = conn.read(&mut head).await.unwrap();
            assert!(
                std::str::from_utf8(&head[..n])
                    .unwrap()
                    .starts_with("HTTP/1.1 200 OK")
            );
            assert!(!dropped.load(Ordering::SeqCst));
            // Drop socket abruptly while `stream.read` is still `Poll::Pending`.
        }

        for _ in 0..40 {
            if dropped.load(Ordering::SeqCst) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(
            dropped.load(Ordering::SeqCst),
            "MediaStream should be dropped immediately when client disconnects during Poll::Pending"
        );
    }

    #[tokio::test]
    async fn seek_failure_returns_503_before_sending_206_headers() {
        use std::task::{Context, Poll};

        struct FailingSeekStream;

        impl AsyncRead for FailingSeekStream {
            fn poll_read(
                self: Pin<&mut Self>,
                _cx: &mut Context<'_>,
                _buf: &mut tokio::io::ReadBuf<'_>,
            ) -> Poll<std::io::Result<()>> {
                Poll::Ready(Ok(()))
            }
        }

        impl AsyncSeek for FailingSeekStream {
            fn start_seek(self: Pin<&mut Self>, _position: SeekFrom) -> std::io::Result<()> {
                Err(std::io::Error::other("simulated seek failure"))
            }
            fn poll_complete(
                self: Pin<&mut Self>,
                _cx: &mut Context<'_>,
            ) -> Poll<std::io::Result<u64>> {
                Poll::Ready(Err(std::io::Error::other("simulated seek failure")))
            }
        }

        struct FailingSeekSource;
        impl StreamSource for FailingSeekSource {
            fn open(&self, _file_idx: usize) -> StreamOpenFuture {
                Box::pin(async move {
                    Ok(OpenedStream {
                        stream: Box::new(FailingSeekStream),
                        size: 100_000,
                        name: "broken.mkv".into(),
                    })
                })
            }
        }

        let server = LoopbackServer::start().await.unwrap();
        let token = server.register(Arc::new(FailingSeekSource)).unwrap();
        let (status, headers, body) = send_raw(
            server.local_addr(),
            &format!(
                "GET /{token}/0/broken.mkv HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=4096-8191\r\n\r\n"
            ),
        )
        .await;
        assert_eq!(status, 503);
        assert_eq!(headers.get("content-length").map(String::as_str), Some("0"));
        assert!(body.is_empty());
    }
}
