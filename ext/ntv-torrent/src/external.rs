//! External Stremio Streaming Server adapter (`http://<host>:<port>` / `https://...`).
//!
//! Probes `GET {baseUrl}/settings` with a 4s timeout, builds playback stream URLs
//! (`{baseUrl}/{infoHash}/{fileIdx}` with optional `/{infoHash}/create` when tracker sources or
//! automatic file selection are needed), and polls `{baseUrl}/{infoHash}/{fileIdx}/stats.json`
//! mapped into the identical [`TorrentStats`] shape used by the embedded engine.

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};

use reqwest::Client;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    config::{
        ExternalServerStatus, StartStreamRequest, StreamHandle, TorrentConfig, TorrentMode,
        TorrentState, TorrentStats, ensure_rustls_crypto_provider, normalize_http_base_url,
    },
    i18n::tr,
    magnet::{self, TorrentFileEntry},
    metainfo::{self, ResolvedStreamTarget},
};

/// Timeout for `/settings` probes and `/stats.json` polls.
const PROBE_TIMEOUT: Duration = Duration::from_secs(4);
/// Timeout for `/create` torrent metadata negotiation on the external server.
const CREATE_TIMEOUT: Duration = Duration::from_secs(10);

static NEXT_EXT_HANDLE_ID: AtomicU64 = AtomicU64::new(1);

/// Tracked external stream handle.
#[derive(Debug, Clone)]
pub struct ExternalHandle {
    pub handle_id: String,
    pub base_url: String,
    pub info_hash: String,
    pub file_idx: u32,
    pub file_name: String,
    pub file_size: u64,
    pub paused: bool,
}

/// Manages active external Stremio Streaming Server handles and a shared HTTP(S) client.
pub struct ExternalManager {
    client: Option<Client>,
    handles: HashMap<String, ExternalHandle>,
}

impl ExternalManager {
    pub fn new() -> Self {
        Self {
            client: None,
            handles: HashMap::new(),
        }
    }

    /// Probes `GET {base_url}/settings` with a 4s timeout and strict HTTP(S) URL validation.
    pub async fn check_server(&mut self, base_url: &str) -> ExternalServerStatus {
        let normalized = match normalize_http_base_url(base_url) {
            Ok(url) => url.as_str().trim_end_matches('/').to_owned(),
            Err(err) => {
                return ExternalServerStatus {
                    ok: false,
                    version: None,
                    error: Some(err),
                };
            }
        };

        let client = match self.ensure_client() {
            Ok(client) => client,
            Err(err) => {
                return ExternalServerStatus {
                    ok: false,
                    version: None,
                    error: Some(err),
                };
            }
        };

        probe_settings(&client, &normalized).await
    }

    /// Starts an external stream, extracting `infoHash` and `announce` trackers from `.torrent`
    /// bytes, LRU-cached metadata, or `magnet:` URIs and invoking `/{infoHash}/create` as needed.
    pub async fn start_stream(
        &mut self,
        req: &StartStreamRequest,
        config: &TorrentConfig,
    ) -> Result<StreamHandle, String> {
        let target = metainfo::resolve_stream_target(req)?;
        self.start_stream_resolved(req, target, config).await
    }

    /// Starts an external stream using a pre-validated [`ResolvedStreamTarget`].
    pub(crate) async fn start_stream_resolved(
        &mut self,
        req: &StartStreamRequest,
        target: ResolvedStreamTarget,
        config: &TorrentConfig,
    ) -> Result<StreamHandle, String> {
        let raw_base = req
            .external_server_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                config
                    .external_server_url
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .ok_or_else(|| tr!("torrent.external_url_missing"))?;

        let base_url = normalize_http_base_url(raw_base)?
            .as_str()
            .trim_end_matches('/')
            .to_owned();
        let info_hash = target.info_hash;
        let merged_sources = target.sources;
        let trackers = magnet::extract_source_trackers(&merged_sources);

        let client = self.ensure_client()?;

        let mut file_idx = req.file_idx;
        let mut file_name = req
            .filename
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("{info_hash}.bin"));
        let mut file_size = 0u64;

        // Pre-resolve file bounds and metadata from inline or cached `.torrent` bytes when present.
        if let Some(parsed) = &target.parsed_torrent {
            let entries = &parsed.file_entries;
            let chosen_idx = match file_idx {
                Some(explicit) => {
                    let idx = explicit as usize;
                    if idx >= entries.len() {
                        return Err(tr!("torrent.file_index_out_of_range", index = explicit));
                    }
                    Some(idx)
                }
                None => {
                    if req
                        .filename
                        .as_deref()
                        .is_some_and(|h| !h.trim().is_empty())
                    {
                        magnet::select_video_file(entries, req.filename.as_deref())
                    } else if let Some(so) = target.select_only.as_deref() {
                        magnet::pick_default_video_file(entries, Some(so))
                            .or_else(|| magnet::select_video_file(entries, None))
                    } else {
                        magnet::select_video_file(entries, None)
                    }
                }
            };
            if let Some(idx) = chosen_idx {
                file_idx = Some(u32::try_from(idx).unwrap_or(0));
                if let Some(entry) = entries.get(idx) {
                    file_name = entry.file_name();
                    file_size = entry.size;
                }
            }
        }

        // Invoke `/create` whenever tracker/peer sources are present OR fileIdx must be discovered.
        if !trackers.is_empty() || !merged_sources.is_empty() || file_idx.is_none() {
            match create_torrent_on_server(
                &client,
                &base_url,
                &info_hash,
                &trackers,
                &merged_sources,
            )
            .await
            {
                Ok(created) if !created.files.is_empty() => {
                    let entries: Vec<TorrentFileEntry> = created
                        .files
                        .iter()
                        .enumerate()
                        .map(|(index, f)| TorrentFileEntry {
                            index,
                            path: PathBuf::from(&f.name),
                            size: f.length,
                            is_padding: false,
                        })
                        .collect();

                    let chosen_idx = match file_idx {
                        Some(explicit) => {
                            let idx = explicit as usize;
                            if idx >= entries.len() {
                                return Err(tr!(
                                    "torrent.file_index_out_of_range",
                                    index = explicit
                                ));
                            }
                            idx
                        }
                        None => {
                            if req
                                .filename
                                .as_deref()
                                .is_some_and(|h| !h.trim().is_empty())
                            {
                                magnet::select_video_file(&entries, req.filename.as_deref())
                                    .unwrap_or(0)
                            } else if let Some(so) = target.select_only.as_deref() {
                                magnet::pick_default_video_file(&entries, Some(so))
                                    .or_else(|| magnet::select_video_file(&entries, None))
                                    .unwrap_or(0)
                            } else {
                                magnet::select_video_file(&entries, None).unwrap_or(0)
                            }
                        }
                    };

                    file_idx = Some(u32::try_from(chosen_idx).unwrap_or(0));
                    if let Some(entry) = entries.get(chosen_idx) {
                        file_name = entry.file_name();
                        file_size = entry.size;
                    }
                }
                Ok(_) => {}
                Err(err) => {
                    log::debug!(
                        "ntv-torrent: external /create skipped or failed ({err}); using direct stream URL"
                    );
                }
            }
        }

        let resolved_idx = file_idx.unwrap_or(0);
        let url = build_external_stream_url(&base_url, &info_hash, resolved_idx)?;

        let seq = NEXT_EXT_HANDLE_ID.fetch_add(1, Ordering::Relaxed);
        let handle_id = format!("ext-{seq}-{}", &info_hash[..8]);

        let handle = ExternalHandle {
            handle_id: handle_id.clone(),
            base_url,
            info_hash,
            file_idx: resolved_idx,
            file_name: file_name.clone(),
            file_size,
            paused: false,
        };
        self.handles.insert(handle_id.clone(), handle);

        Ok(StreamHandle {
            handle_id,
            url,
            file_idx: resolved_idx,
            file_name,
            file_size,
            mode: TorrentMode::External,
        })
    }

    /// Polls `{baseUrl}/{infoHash}/{fileIdx}/stats.json` for `handle_id`.
    pub async fn stats(&mut self, handle_id: &str) -> Result<Option<TorrentStats>, String> {
        let Some(handle) = self.handles.get(handle_id).cloned() else {
            return Ok(None);
        };
        let client = self.ensure_client()?;
        let stats_url =
            build_external_stats_url(&handle.base_url, &handle.info_hash, handle.file_idx)?;

        let response = match client.get(&stats_url).timeout(PROBE_TIMEOUT).send().await {
            Ok(resp) => resp,
            Err(err) => {
                return Ok(Some(TorrentStats {
                    state: if handle.paused {
                        TorrentState::Paused
                    } else {
                        TorrentState::Error
                    },
                    file_idx: handle.file_idx,
                    file_name: handle.file_name,
                    total_bytes: handle.file_size,
                    error: Some(tr!("torrent.external_unreachable", reason = err)),
                    ..TorrentStats::default()
                }));
            }
        };

        if !response.status().is_success() {
            return Ok(Some(TorrentStats {
                state: if handle.paused {
                    TorrentState::Paused
                } else {
                    TorrentState::Resolving
                },
                file_idx: handle.file_idx,
                file_name: handle.file_name,
                total_bytes: handle.file_size,
                error: Some(tr!(
                    "torrent.external_http_status",
                    status = response.status().as_u16()
                )),
                ..TorrentStats::default()
            }));
        }

        let body = response
            .text()
            .await
            .map_err(|e| tr!("torrent.external_invalid_response", reason = e))?;
        let mut parsed =
            parse_external_stats_json(&body, handle.file_idx, &handle.file_name, handle.file_size)?;
        if handle.paused {
            parsed.state = TorrentState::Paused;
        }
        Ok(Some(parsed))
    }

    pub fn has_handle(&self, handle_id: &str) -> bool {
        self.handles.contains_key(handle_id)
    }

    pub fn pause(&mut self, handle_id: &str) -> Result<(), String> {
        let handle = self
            .handles
            .get_mut(handle_id)
            .ok_or_else(|| tr!("torrent.handle_not_found"))?;
        handle.paused = true;
        Ok(())
    }

    pub fn resume(&mut self, handle_id: &str) -> Result<(), String> {
        let handle = self
            .handles
            .get_mut(handle_id)
            .ok_or_else(|| tr!("torrent.handle_not_found"))?;
        handle.paused = false;
        Ok(())
    }

    /// Removes `handle_id` and optionally notifies `/{infoHash}/destroy` when `delete_files` is set.
    pub async fn stop(&mut self, handle_id: &str, delete_files: bool) {
        let Some(handle) = self.handles.remove(handle_id) else {
            return;
        };
        if delete_files && let Ok(client) = self.ensure_client() {
            let destroy_url = format!("{}/{}/destroy", handle.base_url, handle.info_hash);
            let _ = client.get(destroy_url).timeout(PROBE_TIMEOUT).send().await;
        }
    }

    fn ensure_client(&mut self) -> Result<Client, String> {
        if let Some(client) = &self.client {
            return Ok(client.clone());
        }
        ensure_rustls_crypto_provider();
        let client = Client::builder()
            .connect_timeout(PROBE_TIMEOUT)
            .user_agent("NTV/1.1")
            .build()
            .map_err(|e| tr!("torrent.operation_failed", reason = e))?;
        self.client = Some(client.clone());
        Ok(client)
    }
}

impl Default for ExternalManager {
    fn default() -> Self {
        Self::new()
    }
}

/// Builds `{baseUrl}/{infoHash}/{fileIdx}` after strictly validating the base URL and infoHash.
pub fn build_external_stream_url(
    base_url: &str,
    info_hash: &str,
    file_idx: u32,
) -> Result<String, String> {
    let base = normalize_http_base_url(base_url)?
        .as_str()
        .trim_end_matches('/')
        .to_owned();
    let hash = magnet::normalize_info_hash(info_hash)?;
    Ok(format!("{base}/{hash}/{file_idx}"))
}

/// Builds `{baseUrl}/{infoHash}/{fileIdx}/stats.json`.
pub fn build_external_stats_url(
    base_url: &str,
    info_hash: &str,
    file_idx: u32,
) -> Result<String, String> {
    let stream_url = build_external_stream_url(base_url, info_hash, file_idx)?;
    Ok(format!("{stream_url}/stats.json"))
}

async fn probe_settings(client: &Client, normalized_base: &str) -> ExternalServerStatus {
    let settings_url = format!("{normalized_base}/settings");
    let response = match client
        .get(&settings_url)
        .timeout(PROBE_TIMEOUT)
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(err) => {
            return ExternalServerStatus {
                ok: false,
                version: None,
                error: Some(tr!("torrent.external_unreachable", reason = err)),
            };
        }
    };

    let status = response.status();
    let header_version = response
        .headers()
        .get("x-stremio-server-version")
        .or_else(|| response.headers().get("server"))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    if !status.is_success() {
        return ExternalServerStatus {
            ok: false,
            version: None,
            error: Some(tr!(
                "torrent.external_http_status",
                status = status.as_u16()
            )),
        };
    }

    let body = match response.text().await {
        Ok(text) => text,
        Err(err) => {
            return ExternalServerStatus {
                ok: false,
                version: None,
                error: Some(tr!("torrent.external_invalid_response", reason = err)),
            };
        }
    };

    match parse_settings_version(&body) {
        Ok(body_version) => ExternalServerStatus {
            ok: true,
            version: body_version.or(header_version),
            error: None,
        },
        Err(err) => ExternalServerStatus {
            ok: false,
            version: None,
            error: Some(err),
        },
    }
}

/// Extracts the server version from a Stremio Streaming Server `/settings` JSON document.
pub fn parse_settings_version(json_text: &str) -> Result<Option<String>, String> {
    let value: Value = serde_json::from_str(json_text)
        .map_err(|e| tr!("torrent.external_invalid_response", reason = e))?;
    if !value.is_object() {
        return Err(tr!(
            "torrent.external_invalid_response",
            reason = "expected JSON object"
        ));
    }
    let version = value
        .get("serverVersion")
        .and_then(Value::as_str)
        .or_else(|| value.get("version").and_then(Value::as_str))
        .or_else(|| {
            value
                .get("values")
                .and_then(|v| v.get("serverVersion").or_else(|| v.get("version")))
                .and_then(Value::as_str)
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    Ok(version)
}

#[derive(Debug, Default, Deserialize)]
struct CreateResponse {
    #[serde(default)]
    files: Vec<ExternalFileInfo>,
}

#[derive(Debug, Clone, Deserialize)]
struct ExternalFileInfo {
    #[serde(default)]
    name: String,
    #[serde(default)]
    length: u64,
}

async fn create_torrent_on_server(
    client: &Client,
    normalized_base: &str,
    info_hash: &str,
    trackers: &[String],
    raw_sources: &[String],
) -> Result<CreateResponse, String> {
    let create_url = format!("{normalized_base}/{info_hash}/create");
    let mut payload = json!({
        "torrent": {
            "infoHash": info_hash,
            "announce": trackers,
        }
    });
    if !raw_sources.is_empty() {
        payload["peerSearch"] = json!({
            "sources": raw_sources,
            "min": 40,
            "max": 200,
        });
    }

    let response = client
        .post(&create_url)
        .timeout(CREATE_TIMEOUT)
        .json(&payload)
        .send()
        .await
        .map_err(|e| tr!("torrent.external_unreachable", reason = e))?;

    if !response.status().is_success() {
        return Err(tr!(
            "torrent.external_http_status",
            status = response.status().as_u16()
        ));
    }

    response
        .json::<CreateResponse>()
        .await
        .map_err(|e| tr!("torrent.external_invalid_response", reason = e))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawExternalStats {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    stream_name: Option<String>,
    #[serde(default)]
    stream_len: Option<u64>,
    #[serde(default)]
    stream_progress: Option<f64>,
    #[serde(default)]
    downloaded: Option<u64>,
    #[serde(default)]
    download_speed: Option<f64>,
    #[serde(default)]
    upload_speed: Option<f64>,
    #[serde(default)]
    peers: Option<u32>,
    #[serde(default)]
    unchoked: Option<u32>,
    #[serde(default)]
    queued: Option<u32>,
    #[serde(default)]
    swarm_peers: Option<u32>,
    #[serde(default)]
    swarm_paused: Option<bool>,
    #[serde(default)]
    files: Vec<ExternalFileInfo>,
}

/// Parses a Stremio Streaming Server `stats.json` payload into [`TorrentStats`].
pub fn parse_external_stats_json(
    json_text: &str,
    file_idx: u32,
    default_file_name: &str,
    default_file_size: u64,
) -> Result<TorrentStats, String> {
    let raw: RawExternalStats = serde_json::from_str(json_text)
        .map_err(|e| tr!("torrent.external_invalid_response", reason = e))?;

    let file_entry = raw.files.get(file_idx as usize);
    let total_bytes = raw
        .stream_len
        .filter(|&v| v > 0)
        .or_else(|| file_entry.map(|f| f.length).filter(|&v| v > 0))
        .unwrap_or(default_file_size);

    let raw_downloaded = raw.downloaded.unwrap_or(0);
    let progress = match raw.stream_progress {
        Some(p) if p.is_finite() => p.clamp(0.0, 1.0),
        _ if total_bytes > 0 => (raw_downloaded as f64 / total_bytes as f64).clamp(0.0, 1.0),
        _ => 0.0,
    };
    let downloaded_bytes = if raw_downloaded > 0 {
        if total_bytes > 0 {
            raw_downloaded.min(total_bytes)
        } else {
            raw_downloaded
        }
    } else if total_bytes > 0 && progress > 0.0 {
        ((total_bytes as f64) * progress).round() as u64
    } else {
        0
    };

    let download_bps = raw
        .download_speed
        .filter(|v| v.is_finite() && *v >= 0.0)
        .map(|v| v.round() as u64)
        .unwrap_or(0);
    let upload_bps = raw
        .upload_speed
        .filter(|v| v.is_finite() && *v >= 0.0)
        .map(|v| v.round() as u64)
        .unwrap_or(0);

    let peers = raw.peers.unwrap_or(0);
    let unchoked = raw.unchoked.unwrap_or(0);
    let queued = raw.queued.unwrap_or(0);
    let peers_live = if peers > 0 { peers } else { unchoked };
    let peers_total = raw
        .swarm_peers
        .unwrap_or_else(|| peers.saturating_add(queued))
        .max(peers_live);

    let file_name = raw
        .stream_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| file_entry.map(|f| f.name.trim()).filter(|s| !s.is_empty()))
        .or_else(|| raw.name.as_deref().map(str::trim).filter(|s| !s.is_empty()))
        .unwrap_or(default_file_name)
        .to_owned();

    let state = if raw.swarm_paused == Some(true) {
        TorrentState::Paused
    } else if progress >= 0.01 || (downloaded_bytes > 0 && download_bps > 0) || progress >= 1.0 {
        TorrentState::Streaming
    } else if peers_live > 0 || peers_total > 0 {
        TorrentState::Buffering
    } else {
        TorrentState::Resolving
    };

    Ok(TorrentStats {
        state,
        progress,
        download_bytes_per_sec: download_bps,
        upload_bytes_per_sec: upload_bps,
        peers_live,
        peers_total,
        total_bytes,
        downloaded_bytes,
        file_idx,
        file_name,
        error: None,
    })
}

#[cfg(test)]
mod tests {
    use std::net::Ipv4Addr;

    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    use super::*;

    const HASH: &str = "08ada5a7a6183aae1e09d831df6748d566095a10";

    #[test]
    fn builds_external_stream_and_stats_urls_strictly() {
        assert_eq!(
            build_external_stream_url("http://127.0.0.1:11470/", HASH, 2).unwrap(),
            format!("http://127.0.0.1:11470/{HASH}/2")
        );
        assert_eq!(
            build_external_stats_url("https://stream.example.com/stremio/", HASH, 0).unwrap(),
            format!("https://stream.example.com/stremio/{HASH}/0/stats.json")
        );
        assert!(build_external_stream_url("ftp://127.0.0.1:11470", HASH, 0).is_err());
        assert!(build_external_stream_url("http://127.0.0.1:11470", "badhash", 0).is_err());
    }

    async fn spawn_mock_stremio_server() -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            for _ in 0..8 {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");
                    let mut parts = first_line.split_whitespace();
                    let method = parts.next().unwrap_or("");
                    let path = parts.next().unwrap_or("");

                    let (status, body) = match (method, path) {
                        ("GET", "/settings") => (
                            "200 OK",
                            r#"{"baseUrl":"http://127.0.0.1:11470","serverVersion":"4.20.8","values":{"cacheSize":2147483648}}"#,
                        ),
                        ("POST", p) if p.ends_with("/create") => (
                            "200 OK",
                            r#"{"files":[{"name":"Extras/trailer.mp4","length":15000000},{"name":"Movie.2025.2160p.mkv","length":4200000000}]}"#,
                        ),
                        ("GET", p) if p.ends_with("/1/stats.json") => (
                            "200 OK",
                            r#"{"name":"Movie Pack","streamName":"Movie.2025.2160p.mkv","streamLen":4200000000,"streamProgress":0.25,"downloaded":1050000000,"downloadSpeed":8388608,"uploadSpeed":524288,"peers":14,"unchoked":6,"queued":9}"#,
                        ),
                        _ => ("404 Not Found", r#"{"error":"not found"}"#),
                    };

                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                    let _ = socket.flush().await;
                });
            }
        });
        (format!("http://127.0.0.1:{}", addr.port()), handle)
    }

    #[tokio::test]
    async fn external_server_settings_create_and_stats_roundtrip() {
        let (base_url, _server_task) = spawn_mock_stremio_server().await;
        let mut manager = ExternalManager::new();

        // 1. Check /settings probe.
        let status = manager.check_server(&base_url).await;
        assert!(status.ok, "unexpected error: {:?}", status.error);
        assert_eq!(status.version.as_deref(), Some("4.20.8"));
        assert_eq!(status.error, None);

        // 2. Reject invalid scheme without network call.
        let bad = manager.check_server("file:///etc/hosts").await;
        assert!(!bad.ok);
        assert!(bad.error.is_some());

        // 3. Start external stream with omitted fileIdx -> auto-picks index 1 (4.2 GB MKV) via /create.
        let req = StartStreamRequest {
            mode: TorrentMode::External,
            info_hash: HASH.into(),
            file_idx: None,
            sources: vec!["tracker:udp://tracker.opentrackr.org:1337/announce".into()],
            filename: None,
            external_server_url: Some(base_url.clone()),
            torrent_bytes_base64: None,
        };
        let handle = manager
            .start_stream(&req, &TorrentConfig::default())
            .await
            .unwrap();
        assert_eq!(handle.mode, TorrentMode::External);
        assert_eq!(handle.file_idx, 1);
        assert_eq!(handle.file_name, "Movie.2025.2160p.mkv");
        assert_eq!(handle.file_size, 4_200_000_000);
        assert_eq!(handle.url, format!("{base_url}/{HASH}/1"));

        // 4. Poll /stats.json -> mapped into identical TorrentStats shape.
        let stats = manager.stats(&handle.handle_id).await.unwrap().unwrap();
        assert_eq!(stats.state, TorrentState::Streaming);
        assert!((stats.progress - 0.25).abs() < 1e-9);
        assert_eq!(stats.download_bytes_per_sec, 8_388_608);
        assert_eq!(stats.upload_bytes_per_sec, 524_288);
        assert_eq!(stats.peers_live, 14);
        assert_eq!(stats.peers_total, 23);
        assert_eq!(stats.total_bytes, 4_200_000_000);
        assert_eq!(stats.downloaded_bytes, 1_050_000_000);
        assert_eq!(stats.file_idx, 1);
        assert_eq!(stats.file_name, "Movie.2025.2160p.mkv");
        assert_eq!(stats.error, None);

        // 5. Pause & resume update external handle state cleanly.
        manager.pause(&handle.handle_id).unwrap();
        let paused = manager.stats(&handle.handle_id).await.unwrap().unwrap();
        assert_eq!(paused.state, TorrentState::Paused);
        manager.resume(&handle.handle_id).unwrap();
        let resumed = manager.stats(&handle.handle_id).await.unwrap().unwrap();
        assert_eq!(resumed.state, TorrentState::Streaming);

        // 6. Stop removes handle.
        manager.stop(&handle.handle_id, false).await;
        assert!(manager.stats(&handle.handle_id).await.unwrap().is_none());
    }

    #[test]
    fn parses_external_stats_paused_buffering_and_resolving_states() {
        let paused = parse_external_stats_json(
            r#"{"streamLen":1000,"streamProgress":0.5,"swarmPaused":true,"peers":5}"#,
            0,
            "fallback.mkv",
            0,
        )
        .unwrap();
        assert_eq!(paused.state, TorrentState::Paused);
        assert_eq!(paused.file_name, "fallback.mkv");

        let buffering = parse_external_stats_json(
            r#"{"streamLen":1000,"streamProgress":0.0,"peers":3,"queued":7}"#,
            0,
            "fallback.mkv",
            0,
        )
        .unwrap();
        assert_eq!(buffering.state, TorrentState::Buffering);
        assert_eq!(buffering.peers_live, 3);
        assert_eq!(buffering.peers_total, 10);

        let resolving = parse_external_stats_json(
            r#"{"streamLen":0,"streamProgress":0.0,"peers":0,"queued":0}"#,
            0,
            "fallback.mkv",
            2048,
        )
        .unwrap();
        assert_eq!(resolving.state, TorrentState::Resolving);
        assert_eq!(resolving.total_bytes, 2048);
    }

    #[tokio::test]
    async fn external_server_handles_http_errors_and_create_fallback() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let _task = tokio::spawn(async move {
            for _ in 0..4 {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|l| l.split_whitespace().nth(1))
                        .unwrap_or("");
                    let (status, body) = if path == "/settings" {
                        ("503 Service Unavailable", r#"{"error":"booting"}"#)
                    } else {
                        ("404 Not Found", r#"{"error":"unsupported"}"#)
                    };
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                    let _ = socket.flush().await;
                });
            }
        });

        let base = format!("http://127.0.0.1:{}", addr.port());
        let mut manager = ExternalManager::new();

        // /settings returning 503 reports ok: false with error message.
        let status = manager.check_server(&base).await;
        assert!(!status.ok);
        assert!(status.error.as_deref().is_some_and(|e| e.contains("503")));

        // /create returning 404 still yields direct stream URL when fileIdx is explicitly provided.
        let req = StartStreamRequest {
            mode: TorrentMode::External,
            info_hash: HASH.into(),
            file_idx: Some(3),
            sources: vec!["tracker:udp://tracker.opentrackr.org:1337/announce".into()],
            filename: Some("ep04.mkv".into()),
            external_server_url: Some(base.clone()),
            torrent_bytes_base64: None,
        };
        let handle = manager
            .start_stream(&req, &TorrentConfig::default())
            .await
            .unwrap();
        assert_eq!(handle.url, format!("{base}/{HASH}/3"));
        assert_eq!(handle.file_idx, 3);
        assert_eq!(handle.file_name, "ep04.mkv");
    }

    #[tokio::test]
    async fn external_server_extracts_info_hash_and_announce_from_torrent_and_magnet() {
        use std::sync::{Arc, Mutex};

        let captured = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
        let captured_srv = Arc::clone(&captured);

        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let _task = tokio::spawn(async move {
            for _ in 0..4 {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let cap = Arc::clone(&captured_srv);
                tokio::spawn(async move {
                    let mut buf = [0u8; 8192];
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    let raw = String::from_utf8_lossy(&buf[..n]);
                    let path = raw
                        .lines()
                        .next()
                        .and_then(|l| l.split_whitespace().nth(1))
                        .unwrap_or("")
                        .to_owned();
                    if let Some((_, body_str)) = raw.split_once("\r\n\r\n")
                        && let Ok(val) = serde_json::from_str::<Value>(body_str)
                    {
                        cap.lock().unwrap().push((path.clone(), val));
                    }
                    let body = if path.contains("cfe1119f124881ca70f7306f32e292194c88c195") {
                        r#"{"files":[{"name":"Ep01.mkv","length":500000000},{"name":"Ep02.mkv","length":900000000}]}"#
                    } else {
                        r#"{}"#
                    };
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                    let _ = socket.flush().await;
                });
            }
        });

        let base = format!("http://127.0.0.1:{}", addr.port());
        let mut manager = ExternalManager::new();

        // 1. `.torrent` bytes passed inline -> extracts infoHash, announce trackers, and largest video.
        let torrent_bytes = crate::metainfo::test_helpers::build_multi_file_torrent(
            "ExternalPack",
            &[
                crate::metainfo::test_helpers::SyntheticFile {
                    path: &["readme.txt"],
                    length: 512,
                    attr: None,
                },
                crate::metainfo::test_helpers::SyntheticFile {
                    path: &["Main.Feature.mkv"],
                    length: 3_000_000_000,
                    attr: None,
                },
            ],
            Some("udp://tracker.one.example:1337/announce"),
            &[&["https://tracker.two.example/announce"]],
            false,
        );
        let parsed = crate::metainfo::parse_torrent_bytes(&torrent_bytes).unwrap();
        let b64 = crate::metainfo::test_helpers::encode_base64(&torrent_bytes);

        let h1 = manager
            .start_stream(
                &StartStreamRequest {
                    mode: TorrentMode::External,
                    info_hash: String::new(),
                    file_idx: None,
                    sources: vec![],
                    filename: None,
                    external_server_url: Some(base.clone()),
                    torrent_bytes_base64: Some(b64),
                },
                &TorrentConfig::default(),
            )
            .await
            .unwrap();
        assert_eq!(h1.url, format!("{base}/{}/1", parsed.info_hash));
        assert_eq!(h1.file_idx, 1);
        assert_eq!(h1.file_name, "Main.Feature.mkv");
        assert_eq!(h1.file_size, 3_000_000_000);

        // 2. Base32 magnet URI with trackers and BEP 53 `so=0` -> normalized 40-hex + announces + idx 0.
        let magnet = "magnet:?xt=urn:btih:Z7QRDHYSJCA4U4HXGBXTFYUSDFGIRQMV\
                      &tr=udp%3A%2F%2Fmagnet.tracker.example%3A6969%2Fannounce\
                      &so=0";
        let h2 = manager
            .start_stream(
                &StartStreamRequest {
                    mode: TorrentMode::External,
                    info_hash: magnet.into(),
                    file_idx: None,
                    sources: vec![],
                    filename: None,
                    external_server_url: Some(base.clone()),
                    torrent_bytes_base64: None,
                },
                &TorrentConfig::default(),
            )
            .await
            .unwrap();
        assert_eq!(
            h2.url,
            format!("{base}/cfe1119f124881ca70f7306f32e292194c88c195/0")
        );
        assert_eq!(h2.file_idx, 0);
        assert_eq!(h2.file_name, "Ep01.mkv");

        // Verify `/create` received exact `infoHash` and `announce` trackers for both calls.
        let reqs = captured.lock().unwrap();
        assert_eq!(reqs.len(), 2);
        assert_eq!(reqs[0].0, format!("/{}/create", parsed.info_hash));
        assert_eq!(reqs[0].1["torrent"]["infoHash"], parsed.info_hash);
        assert_eq!(
            reqs[0].1["torrent"]["announce"],
            json!([
                "https://tracker.two.example/announce",
                "udp://tracker.one.example:1337/announce",
            ])
        );
        assert_eq!(
            reqs[1].0,
            "/cfe1119f124881ca70f7306f32e292194c88c195/create"
        );
        assert_eq!(
            reqs[1].1["torrent"]["announce"],
            json!(["udp://magnet.tracker.example:6969/announce"])
        );
    }
}
