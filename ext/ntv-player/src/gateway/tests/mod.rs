//! Shared loopback HTTP/1.1 test harness and deterministic mock upstreams for `gateway`.

mod dash_smb;
mod hls;
mod http_e2e;
mod prefetch;
mod unit;

use std::{
    collections::{BTreeMap, HashMap},
    future::Future,
    net::SocketAddr,
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use ntv_smb::{Credentials, SmbAddress, SmbError};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpStream,
};
use url::Url;

use crate::{
    gateway::{
        error::UpstreamError,
        range::ByteRange,
        server::ServerConfig,
        upstream::{
            HttpUpstream, MockBodyStream, PositionalFile, SmbOpener, UpstreamBody, UpstreamFuture,
            UpstreamResponse,
        },
    },
    media::{PlayMedia, StreamHint},
};

pub(super) fn run_async<F: Future>(fut: F) -> F::Output {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap()
        .block_on(fut)
}

pub(super) fn fast_config() -> ServerConfig {
    ServerConfig {
        retry_backoffs: vec![Duration::from_millis(10), Duration::from_millis(20)],
        header_read_timeout: Duration::from_secs(5),
    }
}

pub(super) fn media_with(url: &str, hint: Option<StreamHint>, live: bool) -> PlayMedia {
    PlayMedia {
        url: url.to_owned(),
        stream_hint: hint,
        live: live.then_some(true),
        ..Default::default()
    }
}

pub(super) fn pattern_bytes(len: usize, seed: u8) -> Vec<u8> {
    (0..len)
        .map(|i| {
            ((i.wrapping_mul(31)
                .wrapping_add((seed as usize).wrapping_mul(17)))
                & 0xFF) as u8
        })
        .collect()
}

pub(super) fn path_and_query(raw_url: &str) -> String {
    let parsed = Url::parse(raw_url).unwrap();
    match parsed.query() {
        Some(q) if !q.is_empty() => format!("{}?{q}", parsed.path()),
        _ => parsed.path().to_owned(),
    }
}

pub(super) fn extract_proxy_paths(playlist: &str) -> Vec<String> {
    playlist
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .map(path_and_query)
        .collect()
}

pub(super) async fn wait_until(cond: impl Fn() -> bool, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if cond() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    cond()
}

// ---------------------------------------------------------------- Raw HTTP/1.1 loopback client

pub(super) struct RawResp {
    pub(super) status: u16,
    pub(super) headers: HashMap<String, String>,
    pub(super) body: Vec<u8>,
}

impl RawResp {
    pub(super) fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .get(&name.to_ascii_lowercase())
            .map(String::as_str)
    }
}

pub(super) struct LoopbackClient {
    stream: BufReader<TcpStream>,
}

impl LoopbackClient {
    pub(super) async fn connect(addr: SocketAddr) -> Self {
        let sock = TcpStream::connect(addr).await.unwrap();
        let _ = sock.set_nodelay(true);
        Self {
            stream: BufReader::new(sock),
        }
    }

    pub(super) async fn write_request(
        &mut self,
        method: &str,
        path: &str,
        range: Option<&str>,
        keep_alive: bool,
    ) {
        let mut req = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n");
        if let Some(r) = range {
            req.push_str(&format!("Range: {r}\r\n"));
        }
        req.push_str(&format!(
            "Connection: {}\r\n\r\n",
            if keep_alive { "keep-alive" } else { "close" }
        ));
        self.stream
            .get_mut()
            .write_all(req.as_bytes())
            .await
            .unwrap();
        self.stream.get_mut().flush().await.unwrap();
    }

    pub(super) async fn send_raw_request(&mut self, raw: &str) -> RawResp {
        self.stream
            .get_mut()
            .write_all(raw.as_bytes())
            .await
            .unwrap();
        self.stream.get_mut().flush().await.unwrap();
        let (status, headers) = self.read_head().await;
        let body = self.read_body("GET", &headers).await;
        RawResp {
            status,
            headers,
            body,
        }
    }

    pub(super) async fn request(
        &mut self,
        method: &str,
        path: &str,
        range: Option<&str>,
        keep_alive: bool,
    ) -> RawResp {
        self.write_request(method, path, range, keep_alive).await;
        let (status, headers) = self.read_head().await;
        let body = self.read_body(method, &headers).await;
        RawResp {
            status,
            headers,
            body,
        }
    }

    pub(super) async fn read_head(&mut self) -> (u16, HashMap<String, String>) {
        let mut status_line = String::new();
        let n = tokio::time::timeout(
            Duration::from_secs(5),
            self.stream.read_line(&mut status_line),
        )
        .await
        .expect("timeout reading status line")
        .unwrap();
        assert!(n > 0, "unexpected EOF reading status line");
        let status: u16 = status_line
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();

        let mut headers = HashMap::new();
        loop {
            let mut line = String::new();
            let n = tokio::time::timeout(Duration::from_secs(5), self.stream.read_line(&mut line))
                .await
                .expect("timeout reading header line")
                .unwrap();
            assert!(n > 0, "unexpected EOF reading headers");
            let trimmed = line.trim_end_matches(['\r', '\n']);
            if trimmed.is_empty() {
                break;
            }
            if let Some((k, v)) = trimmed.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
            }
        }
        (status, headers)
    }

    async fn read_body(&mut self, method: &str, headers: &HashMap<String, String>) -> Vec<u8> {
        if method == "HEAD" {
            return Vec::new();
        }
        if let Some(cl) = headers.get("content-length") {
            let len: usize = cl.parse().unwrap();
            let mut body = vec![0u8; len];
            tokio::time::timeout(Duration::from_secs(5), self.stream.read_exact(&mut body))
                .await
                .expect("timeout reading body")
                .unwrap();
            body
        } else {
            self.drain_to_eof().await
        }
    }

    pub(super) async fn drain_to_eof(&mut self) -> Vec<u8> {
        let mut out = Vec::new();
        let _ = tokio::time::timeout(Duration::from_secs(5), self.stream.read_to_end(&mut out))
            .await
            .expect("timeout draining body to EOF");
        out
    }

    pub(super) async fn is_closed(&mut self) -> bool {
        let mut byte = [0u8; 1];
        matches!(
            tokio::time::timeout(Duration::from_secs(2), self.stream.read(&mut byte)).await,
            Ok(Ok(0)) | Ok(Err(_))
        )
    }
}

// ---------------------------------------------------------------- Mock HTTP upstream

type HttpHandler = Arc<
    dyn Fn(
            &BTreeMap<String, String>,
            Option<ByteRange>,
        ) -> Pin<Box<dyn Future<Output = Result<UpstreamResponse, UpstreamError>> + Send>>
        + Send
        + Sync,
>;

pub(super) struct MockHttpUpstream {
    handlers: Mutex<HashMap<String, HttpHandler>>,
    opens: Mutex<HashMap<String, usize>>,
    active_opens: Arc<AtomicUsize>,
}

impl MockHttpUpstream {
    pub(super) fn new() -> Self {
        Self {
            handlers: Mutex::new(HashMap::new()),
            opens: Mutex::new(HashMap::new()),
            active_opens: Arc::new(AtomicUsize::new(0)),
        }
    }

    pub(super) fn put_text(&self, url: &str, text: &str) {
        self.put_bytes(url, text.as_bytes().to_vec());
    }

    pub(super) fn put_bytes(&self, url: &str, data: Vec<u8>) {
        let u = url.to_owned();
        self.put_handler(url, move |_, range| {
            let data = data.clone();
            let eff = u.clone();
            Box::pin(async move {
                if let Some(r) = range {
                    let Some(resolved) = r.resolve(data.len() as u64) else {
                        return Err(UpstreamError::RangeNotSatisfiable {
                            total: Some(data.len() as u64),
                        });
                    };
                    let slice = data[resolved.start as usize..=resolved.end as usize].to_vec();
                    return Ok(UpstreamResponse {
                        status: 206,
                        effective_url: eff,
                        content_length: Some(slice.len() as u64),
                        content_range: Some(resolved.content_range_value(Some(data.len() as u64))),
                        content_type: None,
                        content_encoding: None,
                        body: slice_body(slice, 4096),
                    });
                }
                Ok(UpstreamResponse {
                    status: 200,
                    effective_url: eff,
                    content_length: Some(data.len() as u64),
                    content_range: None,
                    content_type: None,
                    content_encoding: None,
                    body: slice_body(data, 4096),
                })
            })
        });
    }

    pub(super) fn put_handler<F>(&self, url: &str, handler: F)
    where
        F: Fn(
                &BTreeMap<String, String>,
                Option<ByteRange>,
            )
                -> Pin<Box<dyn Future<Output = Result<UpstreamResponse, UpstreamError>> + Send>>
            + Send
            + Sync
            + 'static,
    {
        self.handlers
            .lock()
            .unwrap()
            .insert(url.to_owned(), Arc::new(handler));
    }

    pub(super) fn opens_of(&self, url: &str) -> usize {
        self.opens.lock().unwrap().get(url).copied().unwrap_or(0)
    }

    pub(super) fn active_opens(&self) -> usize {
        self.active_opens.load(Ordering::SeqCst)
    }
}

impl HttpUpstream for MockHttpUpstream {
    fn get<'a>(
        &'a self,
        url: &'a str,
        headers: &'a BTreeMap<String, String>,
        range: Option<ByteRange>,
    ) -> UpstreamFuture<'a> {
        let handler = self.handlers.lock().unwrap().get(url).cloned();
        *self
            .opens
            .lock()
            .unwrap()
            .entry(url.to_owned())
            .or_insert(0) += 1;
        let active = Arc::clone(&self.active_opens);
        let fut = handler.map(|h| h(headers, range));
        Box::pin(async move {
            let Some(fut) = fut else {
                return Err(UpstreamError::HttpStatus(404));
            };
            active.fetch_add(1, Ordering::SeqCst);
            let res = fut.await;
            match res {
                Ok(mut resp) => {
                    resp.body = wrap_tracked_body(resp.body, active);
                    Ok(resp)
                }
                Err(err) => {
                    active.fetch_sub(1, Ordering::SeqCst);
                    Err(err)
                }
            }
        })
    }
}

struct TrackedBody {
    inner: Box<dyn MockBodyStream>,
    active: Arc<AtomicUsize>,
}

impl Drop for TrackedBody {
    fn drop(&mut self) {
        self.active.fetch_sub(1, Ordering::SeqCst);
    }
}

impl MockBodyStream for TrackedBody {
    fn next_chunk<'a>(
        &'a mut self,
    ) -> Pin<Box<dyn Future<Output = Result<Option<Vec<u8>>, UpstreamError>> + Send + 'a>> {
        self.inner.next_chunk()
    }
}

fn wrap_tracked_body(body: UpstreamBody, active: Arc<AtomicUsize>) -> UpstreamBody {
    match body {
        UpstreamBody::Mock(inner) => UpstreamBody::Mock(Box::new(TrackedBody { inner, active })),
        UpstreamBody::Reqwest(r) => {
            active.fetch_sub(1, Ordering::SeqCst);
            UpstreamBody::Reqwest(r)
        }
    }
}

struct SliceStream {
    data: Vec<u8>,
    pos: usize,
    chunk_size: usize,
}

impl MockBodyStream for SliceStream {
    fn next_chunk<'a>(
        &'a mut self,
    ) -> Pin<Box<dyn Future<Output = Result<Option<Vec<u8>>, UpstreamError>> + Send + 'a>> {
        Box::pin(async move {
            if self.pos >= self.data.len() {
                return Ok(None);
            }
            let end = (self.pos + self.chunk_size.max(1)).min(self.data.len());
            let chunk = self.data[self.pos..end].to_vec();
            self.pos = end;
            Ok(Some(chunk))
        })
    }
}

pub(super) fn slice_body(data: Vec<u8>, chunk_size: usize) -> UpstreamBody {
    UpstreamBody::Mock(Box::new(SliceStream {
        data,
        pos: 0,
        chunk_size,
    }))
}

struct PrefixThenErrorStream {
    prefix: Option<Vec<u8>>,
    err: Option<UpstreamError>,
}

impl MockBodyStream for PrefixThenErrorStream {
    fn next_chunk<'a>(
        &'a mut self,
    ) -> Pin<Box<dyn Future<Output = Result<Option<Vec<u8>>, UpstreamError>> + Send + 'a>> {
        Box::pin(async move {
            if let Some(p) = self.prefix.take() {
                return Ok(Some(p));
            }
            match self.err.take() {
                Some(e) => Err(e),
                None => Ok(None),
            }
        })
    }
}

pub(super) fn chunked_error_body(prefix: Vec<u8>, err: UpstreamError) -> UpstreamBody {
    UpstreamBody::Mock(Box::new(PrefixThenErrorStream {
        prefix: Some(prefix),
        err: Some(err),
    }))
}

// ---------------------------------------------------------------- Mock SMB opener

pub(super) struct MockSmbFile {
    data: Arc<Vec<u8>>,
    pub(super) live_handles: Arc<AtomicUsize>,
}

impl MockSmbFile {
    pub(super) fn new(data: Vec<u8>) -> Self {
        Self {
            data: Arc::new(data),
            live_handles: Arc::new(AtomicUsize::new(0)),
        }
    }

    pub(super) fn clone_handle(&self) -> Arc<dyn PositionalFile> {
        self.live_handles.fetch_add(1, Ordering::SeqCst);
        Arc::new(MockSmbHandle {
            data: Arc::clone(&self.data),
            live_handles: Arc::clone(&self.live_handles),
        })
    }
}

struct MockSmbHandle {
    data: Arc<Vec<u8>>,
    live_handles: Arc<AtomicUsize>,
}

impl Drop for MockSmbHandle {
    fn drop(&mut self) {
        self.live_handles.fetch_sub(1, Ordering::SeqCst);
    }
}

impl PositionalFile for MockSmbHandle {
    fn len(&self) -> u64 {
        self.data.len() as u64
    }

    fn read_at(&self, buf: &mut [u8], position: u64) -> Result<usize, SmbError> {
        let pos = position as usize;
        if pos >= self.data.len() || buf.is_empty() {
            return Ok(0);
        }
        let n = buf.len().min(self.data.len() - pos);
        buf[..n].copy_from_slice(&self.data[pos..pos + n]);
        Ok(n)
    }
}

type SmbHandler =
    Arc<dyn Fn(&Credentials) -> Result<Arc<dyn PositionalFile>, SmbError> + Send + Sync>;

pub(super) struct MockSmbOpener {
    handlers: Mutex<HashMap<String, SmbHandler>>,
}

impl MockSmbOpener {
    pub(super) fn new() -> Self {
        Self {
            handlers: Mutex::new(HashMap::new()),
        }
    }

    pub(super) fn put_handler<F>(&self, key: &str, handler: F)
    where
        F: Fn(&Credentials) -> Result<Arc<dyn PositionalFile>, SmbError> + Send + Sync + 'static,
    {
        self.handlers
            .lock()
            .unwrap()
            .insert(key.to_owned(), Arc::new(handler));
    }
}

impl SmbOpener for MockSmbOpener {
    fn open(
        &self,
        address: &SmbAddress,
        credentials: &Credentials,
    ) -> Result<Arc<dyn PositionalFile>, SmbError> {
        let key = format!("{}/{}/{}", address.host(), address.share(), address.path());
        let handler = self.handlers.lock().unwrap().get(&key).cloned();
        match handler {
            Some(h) => h(credentials),
            None => Err(SmbError::NotFound),
        }
    }
}
