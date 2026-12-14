//! Backup encryption (`.ntvbak` PBKDF2-HMAC-SHA256 + AES-256-GCM), WebDAV cross-device sync
//! (`PROPFIND`/`MKCOL`/`GET`/`PUT` + `If-Match`), and atomic desktop local file export, exported
//! to TSX as `Backup`.

pub mod crypto;
pub mod webdav;

use std::{
    cell::RefCell,
    collections::{HashMap, VecDeque},
    future::Future,
};

use nsh_core::prelude::*;

pub use webdav::{
    ExportFileResult, WebdavConfig, WebdavFileRequest, WebdavPullResult, WebdavPushRequest,
    WebdavPushResult, WebdavTestResult,
};

use self::webdav::{WebdavClient, WebdavError};
use crate::infrastructure::{
    http,
    script::{Services, cancel::CancelToken},
    worker,
};

/// Maximum early cancellations remembered before their matching `Backup.*` WebDAV call starts.
const MAX_EARLY_CANCELS: usize = 256;

#[derive(Default)]
struct CancelRegistry {
    running: HashMap<String, CancelToken>,
    early: VecDeque<String>,
}

thread_local! {
    static CANCEL_REGISTRY: RefCell<CancelRegistry> = RefCell::default();
}

struct CancelGuard {
    key: Option<String>,
    token: CancelToken,
}

impl Drop for CancelGuard {
    fn drop(&mut self) {
        if let Some(key) = self.key.take() {
            CANCEL_REGISTRY.with_borrow_mut(|r| {
                r.running.remove(&key);
            });
        }
    }
}

fn register_cancel(token_id: Option<String>) -> CancelGuard {
    let key = token_id
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let token = CancelToken::default();
    if let Some(k) = &key {
        CANCEL_REGISTRY.with_borrow_mut(|r| {
            if let Some(pos) = r.early.iter().position(|e| e == k) {
                r.early.remove(pos);
                token.cancel();
            }
            r.running.insert(k.clone(), token.clone());
        });
    }
    CancelGuard { key, token }
}

fn cancel_by_id(token_id: &str) {
    let key = token_id.trim();
    if key.is_empty() {
        return;
    }
    CANCEL_REGISTRY.with_borrow_mut(|r| match r.running.get(key) {
        Some(token) => token.cancel(),
        None => {
            if r.early.len() >= MAX_EARLY_CANCELS {
                r.early.pop_front();
            }
            r.early.push_back(key.to_owned());
        }
    });
}

/// Runs a WebDAV operation off the UI thread on the shared worker pool while proxying HTTP
/// requests back through the engine thread's `nsh_core::fetch`.
async fn invoke_webdav<T, F, Fut>(label: &str, token: Option<String>, call: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(WebdavClient, CancelToken) -> Fut + Send + 'static,
    Fut: Future<Output = Result<T, WebdavError>> + 'static,
{
    let guard = register_cancel(token);
    let cancel_token = guard.token.clone();
    let work =
        move |services: Services| -> futures::future::LocalBoxFuture<'static, Result<T, String>> {
            let client = WebdavClient::new(services.fetcher);
            let cancel = services.cancel;
            Box::pin(async move { call(client, cancel).await.map_err(|e| e.to_string()) })
        };
    worker::start(nsh_core::data_dir());
    worker::run(label.to_owned(), http::engine(), cancel_token, work).await?
}

/// Runs CPU- or filesystem-bound backup work off the UI thread on the shared worker pool.
async fn invoke_blocking<T, F>(label: &str, job: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    let work =
        move |_services: Services| -> futures::future::LocalBoxFuture<'static, Result<T, String>> {
            Box::pin(async move { job() })
        };
    worker::start(nsh_core::data_dir());
    worker::run(
        label.to_owned(),
        http::engine(),
        CancelToken::default(),
        work,
    )
    .await?
}

/// Backup encryption, WebDAV sync transport, and desktop local file export.
#[module]
pub struct Backup;

#[module]
impl Backup {
    /// Encrypts `plaintext_json` with `passphrase` into a v1 `.ntvbak` JSON envelope
    /// (PBKDF2-HMAC-SHA256 200k iterations + AES-256-GCM with AAD `ntv-backup:v1`).
    pub async fn encrypt_envelope(
        plaintext_json: String,
        passphrase: String,
    ) -> Result<String, String> {
        invoke_blocking("backup.encrypt", move || {
            crypto::encrypt_envelope(&plaintext_json, &passphrase).map_err(|e| e.to_string())
        })
        .await
    }

    /// Decrypts a v1 `.ntvbak` JSON envelope with `passphrase`, returning the plaintext JSON.
    pub async fn decrypt_envelope(
        envelope_json: String,
        passphrase: String,
    ) -> Result<String, String> {
        invoke_blocking("backup.decrypt", move || {
            crypto::decrypt_envelope(&envelope_json, &passphrase).map_err(|e| e.to_string())
        })
        .await
    }

    /// Tests WebDAV connectivity and credentials via `PROPFIND` (`Depth: 0`).
    pub async fn webdav_test(
        req: WebdavConfig,
        token: Option<String>,
    ) -> Result<WebdavTestResult, String> {
        invoke_webdav(
            "backup.webdav_test",
            token,
            move |client, cancel| async move { client.test_connection(&req, &cancel).await },
        )
        .await
    }

    /// Downloads the remote backup file via `GET` (`exists: false` on HTTP 404).
    pub async fn webdav_pull(
        req: WebdavFileRequest,
        token: Option<String>,
    ) -> Result<WebdavPullResult, String> {
        invoke_webdav(
            "backup.webdav_pull",
            token,
            move |client, cancel| async move { client.pull(&req, &cancel).await },
        )
        .await
    }

    /// Ensures parent collection(s) via `MKCOL` and uploads via conditional `PUT` (`If-Match`).
    pub async fn webdav_push(
        req: WebdavPushRequest,
        token: Option<String>,
    ) -> Result<WebdavPushResult, String> {
        invoke_webdav(
            "backup.webdav_push",
            token,
            move |client, cancel| async move { client.push(&req, &cancel).await },
        )
        .await
    }

    /// Atomically writes `content` to `Downloads/NTV/<filename>` on desktop hosts.
    pub async fn export_local_file(
        filename: String,
        content: String,
    ) -> Result<ExportFileResult, String> {
        // Capture thread-local `nsh_core::data_dir()` on the engine thread before offloading
        // filesystem work onto the background worker pool.
        let data_dir = nsh_core::data_dir();
        invoke_blocking("backup.export_local", move || {
            webdav::export_local_file(&filename, &content, data_dir).map_err(|e| e.to_string())
        })
        .await
    }

    /// Cancels an in-flight `Backup.webdav*` call carrying `token`, aborting pending network I/O.
    pub fn cancel(token: String) {
        cancel_by_id(&token);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::script::block_on;

    #[test]
    fn string_cancel_registry_handles_running_and_early_tokens() {
        let running = register_cancel(Some("sync-1".to_owned()));
        assert!(!running.token.is_cancelled());
        Backup::cancel("sync-1".to_owned());
        assert!(running.token.is_cancelled());
        block_on(running.token.cancelled());
        drop(running);

        // Early cancellation marks the token cancelled immediately on registration.
        Backup::cancel("sync-early".to_owned());
        let early = register_cancel(Some("sync-early".to_owned()));
        assert!(early.token.is_cancelled());
        drop(early);

        // Blank/absent token is non-cancellable.
        assert!(!register_cancel(None).token.is_cancelled());
        assert!(!register_cancel(Some("   ".to_owned())).token.is_cancelled());
    }

    #[test]
    fn module_exports_all_expected_functions_in_native_registry() {
        let reg = crate::registry();
        let backup = reg
            .module_specs()
            .into_iter()
            .find(|m| m.name == "Backup")
            .expect("Backup module must be registered in ntv-native");

        let expected: &[(&str, bool, bool)] = &[
            ("encryptEnvelope", true, false),
            ("decryptEnvelope", true, false),
            ("webdavTest", true, true),
            ("webdavPull", true, true),
            ("webdavPush", true, true),
            ("exportLocalFile", true, false),
            ("cancel", false, false),
        ];
        assert_eq!(backup.functions.len(), expected.len());
        for &(name, is_async, has_optional_token) in expected {
            let func = backup
                .functions
                .iter()
                .find(|f| f.name == name)
                .unwrap_or_else(|| panic!("missing Backup.{name}"));
            assert_eq!(func.promises(), is_async, "Backup.{name} async mismatch");
            if has_optional_token {
                let last_param = func.params.last().expect("webdav method must take token");
                assert_eq!(last_param.0, "token");
                assert!(last_param.2, "Backup.{name} token param must be optional");
            }
        }
    }
}
